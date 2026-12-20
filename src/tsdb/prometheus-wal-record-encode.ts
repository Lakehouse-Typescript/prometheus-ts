import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { CUSTOM_BUCKET_SCHEMA, type HistogramSpan, type NativeHistogram } from '../model/histogram.js';
import { labelsFingerprint, normalizeLabels, type Label } from '../model/labels.js';
import { type Exemplar } from '../model/exemplar.js';
import { metricTypeToNumber, type StoredMetricMetadata } from '../model/metadata.js';
import { isNativeHistogramSample, type FloatSample, type Sample } from '../model/sample.js';
import {
  BufferEncoder,
  staleNaNBits,
} from './prometheus-wal-primitives.js';
import { type RefExemplar, type RefSample } from './prometheus-wal-primitives.js';

function staleValueBits(sample: Sample): bigint | undefined {
  return !isNativeHistogramSample(sample) && sample.stale ? staleNaNBits : undefined;
}

function encodeSeriesRecord(series: readonly Readonly<{ ref: bigint; labels: readonly Label[] }>[]): Buffer {
  const encoder = new BufferEncoder();
  encoder.byte(1);
  for (const entry of series) {
    encoder.be64(entry.ref);
    encoder.labelSet(entry.labels);
  }
  return encoder.finish();
}

function encodeFloatSamples(samples: readonly RefSample[], startTimestamps: boolean): Buffer {
  const encoder = new BufferEncoder();
  encoder.byte(startTimestamps ? 11 : 2);
  const first = samples[0]!;
  const firstSample = first.sample as FloatSample;
  if (!startTimestamps) {
    const firstTimestamp = BigInt(firstSample.timestamp);
    encoder.be64(first.ref);
    encoder.be64Signed(firstTimestamp);
    for (const entry of samples) {
      const sample = entry.sample as FloatSample;
      encoder.varint(entry.ref - first.ref);
      encoder.varint(BigInt(sample.timestamp) - firstTimestamp);
      encoder.floatBits(sample.value, staleValueBits(sample));
    }
    return encoder.finish();
  }

  const firstTimestamp = BigInt(firstSample.timestamp);
  const firstStartTimestamp = BigInt(firstSample.startTimestamp as number);
  encoder.varint(first.ref);
  encoder.varint(firstTimestamp);
  encoder.varint(firstStartTimestamp);
  encoder.floatBits(firstSample.value, staleValueBits(firstSample));
  let previousRef = first.ref;
  let previousStartTimestamp = firstStartTimestamp;
  for (let index = 1; index < samples.length; index += 1) {
    const entry = samples[index]!;
    const sample = entry.sample as FloatSample;
    const startTimestamp = BigInt(sample.startTimestamp as number);
    encoder.varint(entry.ref - previousRef);
    encoder.varint(BigInt(sample.timestamp) - firstTimestamp);
    if (startTimestamp === previousStartTimestamp) {encoder.byte(1);}
    else {
      encoder.byte(2);
      encoder.varint(startTimestamp - firstStartTimestamp);
    }
    encoder.floatBits(sample.value, staleValueBits(sample));
    previousRef = entry.ref;
    previousStartTimestamp = startTimestamp;
  }
  return encoder.finish();
}

function encodeHistogramHeader(encoder: BufferEncoder, histogram: NativeHistogram, stale: boolean): void {
  let resetHint = 3;
  if (histogram.counterResetHint === 'unknown') {
    resetHint = 0;
  } else if (histogram.counterResetHint === 'reset') {
    resetHint = 1;
  } else if (histogram.counterResetHint === 'no-reset') {
    resetHint = 2;
  }
  encoder.byte(resetHint);
  encoder.varint(histogram.schema);
  encoder.float(histogram.zeroThreshold);
  if (histogram.representation === 'integer') {
    encoder.uvarint(histogram.zeroCount);
    encoder.uvarint(histogram.count);
  } else {
    encoder.float(histogram.zeroCount);
    encoder.float(histogram.count);
  }
  encoder.floatBits(histogram.sum, stale ? staleNaNBits : undefined);
  const writeSpans = (spans: readonly HistogramSpan[]): void => {
    encoder.uvarint(spans.length);
    for (const span of spans) {
      encoder.varint(span.offset);
      encoder.uvarint(span.length);
    }
  };
  writeSpans(histogram.positiveSpans);
  writeSpans(histogram.negativeSpans);
  if (histogram.representation === 'integer') {
    encoder.uvarint(histogram.positiveDeltas.length);
    for (const count of histogram.positiveDeltas) {encoder.varint(count);}
    encoder.uvarint(histogram.negativeDeltas.length);
    for (const count of histogram.negativeDeltas) {encoder.varint(count);}
  } else {
    encoder.uvarint(histogram.positiveCounts.length);
    for (const count of histogram.positiveCounts) {encoder.float(count);}
    encoder.uvarint(histogram.negativeCounts.length);
    for (const count of histogram.negativeCounts) {encoder.float(count);}
  }
  if (histogram.schema === CUSTOM_BUCKET_SCHEMA) {
    encoder.uvarint(histogram.customValues.length);
    for (const value of histogram.customValues) {encoder.float(value);}
  }
}

function encodeHistogramSamples(samples: readonly RefSample[], startTimestamps: boolean): Buffer {
  const first = samples[0]!;
  const firstSample = first.sample as Extract<Sample, { kind: 'histogram' }>;
  const integer = firstSample.histogram.representation === 'integer';
  const custom = firstSample.histogram.schema === CUSTOM_BUCKET_SCHEMA;
  let type: number;
  if (startTimestamps) {
    type = integer ? 12 : 13;
  } else if (integer) {
    type = custom ? 9 : 7;
  } else {
    type = custom ? 10 : 8;
  }
  const encoder = new BufferEncoder();
  encoder.byte(type);
  if (!startTimestamps) {
    const firstTimestamp = BigInt(firstSample.timestamp);
    encoder.be64(first.ref);
    encoder.be64Signed(firstTimestamp);
    for (const entry of samples) {
      const sample = entry.sample as Extract<Sample, { kind: 'histogram' }>;
      encoder.varint(entry.ref - first.ref);
      encoder.varint(BigInt(sample.timestamp) - firstTimestamp);
      encodeHistogramHeader(encoder, sample.histogram, sample.stale === true);
    }
    return encoder.finish();
  }

  const firstTimestamp = BigInt(firstSample.timestamp);
  const firstStartTimestamp = BigInt(firstSample.startTimestamp as number);
  encoder.varint(first.ref);
  encoder.varint(firstTimestamp);
  encoder.varint(firstStartTimestamp);
  encodeHistogramHeader(encoder, firstSample.histogram, firstSample.stale === true);
  let previousRef = first.ref;
  let previousStartTimestamp = firstStartTimestamp;
  for (let index = 1; index < samples.length; index += 1) {
    const entry = samples[index]!;
    const sample = entry.sample as Extract<Sample, { kind: 'histogram' }>;
    const startTimestamp = BigInt(sample.startTimestamp as number);
    encoder.varint(entry.ref - previousRef);
    encoder.varint(BigInt(sample.timestamp) - firstTimestamp);
    if (startTimestamp === previousStartTimestamp) {encoder.byte(1);}
    else {
      encoder.byte(2);
      encoder.varint(startTimestamp - firstStartTimestamp);
    }
    encodeHistogramHeader(encoder, sample.histogram, sample.stale === true);
    previousRef = entry.ref;
    previousStartTimestamp = startTimestamp;
  }
  return encoder.finish();
}

function encodeExemplars(exemplars: readonly RefExemplar[]): Buffer {
  const encoder = new BufferEncoder();
  encoder.byte(4);
  const first = exemplars[0]!;
  const firstTimestamp = BigInt(first.exemplar.timestamp);
  encoder.be64(first.ref);
  encoder.be64Signed(firstTimestamp);
  for (const entry of exemplars) {
    encoder.varint(entry.ref - first.ref);
    encoder.varint(BigInt(entry.exemplar.timestamp) - firstTimestamp);
    encoder.float(entry.exemplar.value);
    encoder.labelSet(entry.exemplar.labels);
  }
  return encoder.finish();
}

function encodeMetadata(metadata: readonly Readonly<{ ref: bigint; entry: StoredMetricMetadata }>[]): Buffer {
  const encoder = new BufferEncoder();
  encoder.byte(6);
  for (const { ref, entry } of metadata) {
    encoder.uvarint(ref);
    encoder.byte(metricTypeToNumber(entry.metadata.type));
    encoder.uvarint(2);
    encoder.string('UNIT');
    encoder.string(entry.metadata.unit);
    encoder.string('HELP');
    encoder.string(entry.metadata.help);
  }
  return encoder.finish();
}

function labelsForMetadata(entry: StoredMetricMetadata): readonly Label[] {
  return normalizeLabels([{ name: '__name__', value: entry.metadata.metricFamilyName }]);
}

export type CreatedWalSeries = Readonly<{ key: string; ref: bigint }>;

export async function assertDenseArray(values: readonly unknown[], context: string): Promise<void> {
  for (let index = 0; index < values.length; index += 1) {
    if (!Object.hasOwn(values, index)) {throw new TypeError('Prometheus WAL ' + context + ' array has a missing entry at index ' + index);}
    if ((index + 1) % 4_096 === 0) {await yieldToEventLoop();}
  }
}

export function encodeAppendRecords(
  samples: readonly Sample[],
  exemplars: readonly Exemplar[],
  metadata: readonly StoredMetricMetadata[],
  seriesRefs: Map<string, bigint>,
  seriesLabels: Map<bigint, readonly Label[]>,
  nextRef: { value: bigint },
  createdSeries: CreatedWalSeries[],
): readonly Buffer[] {
  const newSeries: { ref: bigint; labels: readonly Label[] }[] = [];
  const refFor = (labels: readonly Label[]): bigint => {
    const key = labelsFingerprint(labels);
    const known = seriesRefs.get(key);
    if (known !== undefined) {return known;}
    const ref = nextRef.value;
    nextRef.value += 1n;
    seriesRefs.set(key, ref);
    seriesLabels.set(ref, labels);
    createdSeries.push({ key, ref });
    newSeries.push({ ref, labels });
    return ref;
  };
  const sampleRefs = samples.map((sample) => ({ ref: refFor(sample.labels), sample }));
  const exemplarRefs = exemplars.map((exemplar) => ({ ref: refFor(exemplar.seriesLabels), exemplar }));
  const metadataRefs = metadata.map((entry) => ({ ref: refFor(labelsForMetadata(entry)), entry }));
  const records: Buffer[] = [];
  for (let offset = 0; offset < newSeries.length; offset += 512) {
    records.push(encodeSeriesRecord(newSeries.slice(offset, offset + 512)));
  }
  for (let offset = 0; offset < sampleRefs.length;) {
    const sample = sampleRefs[offset]!.sample;
    const nativeHistogram = isNativeHistogramSample(sample);
    const hasStartTimestamp = sample.startTimestamp !== undefined && sample.startTimestamp !== 0;
    const representation = nativeHistogram ? sample.histogram.representation : 'float';
    const custom = nativeHistogram && sample.histogram.schema === CUSTOM_BUCKET_SCHEMA;
    let end = offset + 1;
    while (end < sampleRefs.length) {
      const next = sampleRefs[end]!.sample;
      const nextIsHistogram = isNativeHistogramSample(next);
      const nextRepresentation = nextIsHistogram ? next.histogram.representation : 'float';
      const nextCustom = nextIsHistogram && next.histogram.schema === CUSTOM_BUCKET_SCHEMA;
      const nextHasStart = next.startTimestamp !== undefined && next.startTimestamp !== 0;
      if (nextIsHistogram !== nativeHistogram || nextRepresentation !== representation || nextCustom !== custom || nextHasStart !== hasStartTimestamp) {break;}
      end += 1;
    }
    const group = sampleRefs.slice(offset, end);
    records.push(nativeHistogram
      ? encodeHistogramSamples(group, hasStartTimestamp)
      : encodeFloatSamples(group, hasStartTimestamp));
    offset = end;
  }
  if (exemplarRefs.length > 0) {records.push(encodeExemplars(exemplarRefs));}
  if (metadataRefs.length > 0) {records.push(encodeMetadata(metadataRefs));}
  return Object.freeze(records);
}

