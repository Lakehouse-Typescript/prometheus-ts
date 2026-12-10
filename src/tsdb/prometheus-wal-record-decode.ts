import { HeadSampleStore } from './head-sample-store.js';
import { getLabel, labelsFingerprint, type Label } from '../model/labels.js';
import {
  CUSTOM_BUCKET_SCHEMA,
  createNativeHistogramSample,
  MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA,
  reduceNativeHistogramResolution,
  type HistogramCounterResetHint,
  type HistogramSpan,
  type NativeHistogram,
} from '../model/histogram.js';
import { createMetricMetadata, createStoredMetricMetadata, metricTypeFromNumber, type StoredMetricMetadata } from '../model/metadata.js';
import { createExemplar } from '../model/exemplar.js';
import { createSample, type Sample } from '../model/sample.js';
import { type MemorySnapshot } from './memory-snapshot.js';
import { BufferDecoder, floatFromBits, staleNaNBits, toSafeTimestamp, type DeletionInterval, type RefExemplar, type RefSample } from './prometheus-wal-primitives.js';

function histogramResetHint(value: number): HistogramCounterResetHint {
  switch (value) {
    case 0: return 'unknown';
    case 1: return 'reset';
    case 2: return 'no-reset';
    case 3: return 'gauge';
    default: throw new RangeError('Unsupported Prometheus histogram reset hint ' + value);
  }
}

function decodeSpans(decoder: BufferDecoder): readonly HistogramSpan[] {
  const count = decoder.safeUvarint('WAL span count');
  if (count > 1_000_000) {throw new RangeError('WAL span count is too large');}
  const spans: HistogramSpan[] = [];
  for (let index = 0; index < count; index += 1) {
    spans.push({ offset: decoder.safeVarint('WAL span offset'), length: decoder.safeUvarint('WAL span length') });
  }
  return spans;
}

type DecodedHistogram = Readonly<{ histogram: NativeHistogram; stale: boolean }>;

function decodeHistogram(decoder: BufferDecoder, integer: boolean): DecodedHistogram {
  const counterResetHint = histogramResetHint(decoder.byte());
  const schema = decoder.safeVarint('WAL histogram schema');
  const zeroThreshold = decoder.float();
  const zeroCount = integer ? decoder.uvarint() : decoder.float();
  const count = integer ? decoder.uvarint() : decoder.float();
  const sumBits = decoder.floatBits();
  const sum = floatFromBits(sumBits);
  const positiveSpans = decodeSpans(decoder);
  const negativeSpans = decodeSpans(decoder);
  const positiveCount = decoder.safeUvarint('WAL positive bucket count');
  if (positiveCount > 1_000_000) {throw new RangeError('WAL positive bucket count is too large');}
  const positiveBuckets: (bigint | number)[] = [];
  for (let index = 0; index < positiveCount; index += 1) {positiveBuckets.push(integer ? decoder.varint() : decoder.float());}
  const negativeCount = decoder.safeUvarint('WAL negative bucket count');
  if (negativeCount > 1_000_000) {throw new RangeError('WAL negative bucket count is too large');}
  const negativeBuckets: (bigint | number)[] = [];
  for (let index = 0; index < negativeCount; index += 1) {negativeBuckets.push(integer ? decoder.varint() : decoder.float());}
  const customValues: number[] = [];
  if (schema === CUSTOM_BUCKET_SCHEMA) {
    const customValueCount = decoder.safeUvarint('WAL custom value count');
    if (customValueCount > 1_000_000) {throw new RangeError('WAL custom value count is too large');}
    for (let index = 0; index < customValueCount; index += 1) {customValues.push(decoder.float());}
  }
  if (integer) {
    const histogram: NativeHistogram = {
      representation: 'integer',
      schema,
      zeroThreshold,
      zeroCount: zeroCount as bigint,
      count: count as bigint,
      sum,
      positiveSpans,
      negativeSpans,
      positiveDeltas: positiveBuckets as bigint[],
      negativeDeltas: negativeBuckets as bigint[],
      customValues,
      counterResetHint,
    };
    return {
      histogram: schema !== CUSTOM_BUCKET_SCHEMA && schema > MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA
        ? reduceNativeHistogramResolution(histogram, MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA)
        : histogram,
      stale: sumBits === staleNaNBits,
    };
  }
  const histogram: NativeHistogram = {
    representation: 'float',
    schema,
    zeroThreshold,
    zeroCount: zeroCount as number,
    count: count as number,
    sum,
    positiveSpans,
    negativeSpans,
    positiveCounts: positiveBuckets as number[],
    negativeCounts: negativeBuckets as number[],
    customValues,
    counterResetHint,
  };
  return {
    histogram: schema !== CUSTOM_BUCKET_SCHEMA && schema > MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA
      ? reduceNativeHistogramResolution(histogram, MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA)
      : histogram,
    stale: sumBits === staleNaNBits,
  };
}

export function appendDecodedSample(state: DecodedState, ref: bigint, sample: Sample): void {
  if (!state.sampleStore) {
    state.sampleRefs.push({ ref, sample });
    return;
  }
  const fingerprint = state.seriesFingerprints?.get(ref) ?? labelsFingerprint(sample.labels);
  state.sampleStore.append(sample, fingerprint);
  state.sampleRefs.push(ref);
}

export function addNativeSample(state: DecodedState, ref: bigint, timestamp: bigint, startTimestamp: bigint, value: number, stale: boolean): void {
  const labels = state.seriesLabels.get(ref);
  if (!labels) {return;}
  appendDecodedSample(state, ref, createSample({
    labels,
    timestamp: toSafeTimestamp(timestamp, 'WAL sample timestamp'),
    ...(startTimestamp === 0n ? {} : { startTimestamp: toSafeTimestamp(startTimestamp, 'WAL sample start timestamp') }),
    value,
    ...(stale ? { stale: true as const } : {}),
  }));
}

export function readSTMarker(decoder: BufferDecoder, previous: bigint, first: bigint): bigint {
  const marker = decoder.byte();
  if (marker === 0) {return 0n;}
  if (marker === 1) {return previous;}
  if (marker === 2) {return first + decoder.varint();}
  throw new TypeError('Invalid WAL start timestamp marker ' + marker);
}

export type DecodedState = {
  seriesLabels: Map<bigint, readonly Label[]>;
  seriesRefs: Map<string, bigint>;
  seriesFingerprints?: Map<bigint, string>;
  sampleRefs: (bigint | RefSample | undefined)[];
  sampleStore?: HeadSampleStore;
  exemplarRefs: RefExemplar[];
  metadataByRef: Map<bigint, StoredMetricMetadata>;
  tombstones: Map<bigint, DeletionInterval[]>;
  nextSeriesRef: bigint;
};

export function emptyDecodedState(compactSamples = false): DecodedState {
  return {
    seriesLabels: new Map(),
    seriesRefs: new Map(),
    sampleRefs: [],
    ...(compactSamples ? { seriesFingerprints: new Map<bigint, string>() } : {}),
    ...(compactSamples ? { sampleStore: new HeadSampleStore() } : {}),
    exemplarRefs: [],
    metadataByRef: new Map(),
    tombstones: new Map(),
    nextSeriesRef: 1n,
  };
}

export function decodedStateFromSnapshot(snapshot: MemorySnapshot, compactSamples = false): DecodedState {
  const state = emptyDecodedState(compactSamples);
  state.nextSeriesRef = BigInt(snapshot.nextSeriesRef);
  for (const item of snapshot.series) {
    const ref = BigInt(item.ref);
    const fingerprint = labelsFingerprint(item.labels);
    state.seriesLabels.set(ref, item.labels);
    state.seriesRefs.set(fingerprint, ref);
    state.seriesFingerprints?.set(ref, fingerprint);
  }
  for (const sample of snapshot.samples) {
    const ref = state.seriesRefs.get(labelsFingerprint(sample.labels));
    if (ref === undefined) {throw new TypeError('Memory snapshot sample has no series reference');}
    appendDecodedSample(state, ref, sample);
  }
  for (const exemplar of snapshot.exemplars) {
    const ref = state.seriesRefs.get(labelsFingerprint(exemplar.seriesLabels));
    if (ref === undefined) {throw new TypeError('Memory snapshot exemplar has no series reference');}
    state.exemplarRefs.push({ ref, exemplar });
  }
  return state;
}

function decodeSeriesRecord(record: Buffer, state: DecodedState): void {
  const decoder = new BufferDecoder(record.subarray(1));
  while (decoder.remaining > 0) {
    const ref = decoder.be64();
    const labels = decoder.labelSet();
    const fingerprint = labelsFingerprint(labels);
    state.seriesLabels.set(ref, labels);
    state.seriesFingerprints?.set(ref, fingerprint);
    if (!state.seriesRefs.has(fingerprint)) {state.seriesRefs.set(fingerprint, ref);}
    if (ref >= state.nextSeriesRef) {state.nextSeriesRef = ref + 1n;}
  }
}

function decodeFloatSamplesV1(record: Buffer, state: DecodedState): void {
  const decoder = new BufferDecoder(record.subarray(1));
  if (decoder.remaining === 0) {return;}
  const baseRef = decoder.be64();
  const baseTimestamp = decoder.be64Signed();
  while (decoder.remaining > 0) {
    const ref = baseRef + decoder.varint();
    const timestamp = baseTimestamp + decoder.varint();
    const bits = decoder.floatBits();
    addNativeSample(state, ref, timestamp, 0n, floatFromBits(bits), bits === staleNaNBits);
  }
}

function decodeFloatSamplesV2(record: Buffer, state: DecodedState): void {
  const decoder = new BufferDecoder(record.subarray(1));
  if (decoder.remaining === 0) {return;}
  let previousRef = decoder.varint();
  const firstTimestamp = decoder.varint();
  const firstStartTimestamp = decoder.varint();
  let previousStartTimestamp = firstStartTimestamp;
  const firstBits = decoder.floatBits();
  addNativeSample(state, previousRef, firstTimestamp, firstStartTimestamp, floatFromBits(firstBits), firstBits === staleNaNBits);
  while (decoder.remaining > 0) {
    previousRef += decoder.varint();
    const timestamp = firstTimestamp + decoder.varint();
    const startTimestamp = readSTMarker(decoder, previousStartTimestamp, firstStartTimestamp);
    const bits = decoder.floatBits();
    addNativeSample(state, previousRef, timestamp, startTimestamp, floatFromBits(bits), bits === staleNaNBits);
    previousStartTimestamp = startTimestamp;
  }
}

function decodeHistogramSamplesV1(record: Buffer, state: DecodedState, integer: boolean): void {
  const decoder = new BufferDecoder(record.subarray(1));
  if (decoder.remaining === 0) {return;}
  const baseRef = decoder.be64();
  const baseTimestamp = decoder.be64Signed();
  while (decoder.remaining > 0) {
    const ref = baseRef + decoder.varint();
    const timestamp = baseTimestamp + decoder.varint();
    const decoded = decodeHistogram(decoder, integer);
    const labels = state.seriesLabels.get(ref);
    if (labels) {
      appendDecodedSample(state, ref, createNativeHistogramSample({
        labels,
        timestamp: toSafeTimestamp(timestamp, 'WAL histogram timestamp'),
        histogram: decoded.histogram,
        ...(decoded.stale ? { stale: true as const } : {}),
      }));
    }
  }
}

function decodeHistogramSamplesV2(record: Buffer, state: DecodedState, integer: boolean): void {
  const decoder = new BufferDecoder(record.subarray(1));
  if (decoder.remaining === 0) {return;}
  let previousRef = decoder.varint();
  const firstTimestamp = decoder.varint();
  const firstStartTimestamp = decoder.varint();
  let previousStartTimestamp = firstStartTimestamp;
  const add = (ref: bigint, timestamp: bigint, startTimestamp: bigint): void => {
    const decoded = decodeHistogram(decoder, integer);
    const labels = state.seriesLabels.get(ref);
    if (!labels) {return;}
    appendDecodedSample(state, ref, createNativeHistogramSample({
      labels,
      timestamp: toSafeTimestamp(timestamp, 'WAL histogram timestamp'),
      ...(startTimestamp === 0n ? {} : { startTimestamp: toSafeTimestamp(startTimestamp, 'WAL histogram start timestamp') }),
      histogram: decoded.histogram,
      ...(decoded.stale ? { stale: true as const } : {}),
    }));
  };
  add(previousRef, firstTimestamp, firstStartTimestamp);
  while (decoder.remaining > 0) {
    previousRef += decoder.varint();
    const timestamp = firstTimestamp + decoder.varint();
    const startTimestamp = readSTMarker(decoder, previousStartTimestamp, firstStartTimestamp);
    add(previousRef, timestamp, startTimestamp);
    previousStartTimestamp = startTimestamp;
  }
}

function decodeExemplars(record: Buffer, state: DecodedState): void {
  const decoder = new BufferDecoder(record.subarray(1));
  if (decoder.remaining === 0) {return;}
  const baseRef = decoder.be64();
  const baseTimestamp = decoder.be64Signed();
  while (decoder.remaining > 0) {
    const ref = baseRef + decoder.varint();
    const timestamp = baseTimestamp + decoder.varint();
    const value = floatFromBits(decoder.floatBits());
    const labels = decoder.labelSet();
    const seriesLabels = state.seriesLabels.get(ref);
    if (seriesLabels) {
      state.exemplarRefs.push({
        ref,
        exemplar: createExemplar({ seriesLabels, labels, timestamp: toSafeTimestamp(timestamp, 'WAL exemplar timestamp'), value }),
      });
    }
  }
}

function decodeMetadata(record: Buffer, state: DecodedState): void {
  const decoder = new BufferDecoder(record.subarray(1));
  while (decoder.remaining > 0) {
    const ref = decoder.uvarint();
    const type = decoder.byte();
    const fieldCount = decoder.safeUvarint('WAL metadata field count');
    let help = '';
    let unit = '';
    for (let index = 0; index < fieldCount; index += 1) {
      const name = decoder.string();
      const value = decoder.string();
      if (name === 'HELP') {help = value;}
      else if (name === 'UNIT') {unit = value;}
    }
    const labels = state.seriesLabels.get(ref);
    const familyName = labels && getLabel(labels, '__name__');
    if (!familyName) {continue;}
    state.metadataByRef.set(ref, createStoredMetricMetadata({
      source: 'remote_write',
      metadata: createMetricMetadata({
        metricFamilyName: familyName,
        type: metricTypeFromNumber(type),
        help,
        unit,
      }),
    }));
  }
}

function decodeTombstones(record: Buffer, state: DecodedState): void {
  const decoder = new BufferDecoder(record.subarray(1));
  while (decoder.remaining > 0) {
    const ref = decoder.be64();
    const start = toSafeTimestamp(decoder.varint(), 'WAL tombstone start');
    const end = toSafeTimestamp(decoder.varint(), 'WAL tombstone end');
    const intervals = state.tombstones.get(ref) ?? [];
    intervals.push({ start, end });
    state.tombstones.set(ref, intervals);
  }
}

export function applyRecord(record: Buffer, state: DecodedState): void {
  const type = record[0];
  switch (type) {
    case 1:
      decodeSeriesRecord(record, state);
      return;
    case 2:
      decodeFloatSamplesV1(record, state);
      return;
    case 3:
      decodeTombstones(record, state);
      return;
    case 4:
      decodeExemplars(record, state);
      return;
    case 6:
      decodeMetadata(record, state);
      return;
    case 7:
    case 9:
      decodeHistogramSamplesV1(record, state, true);
      return;
    case 8:
    case 10:
      decodeHistogramSamplesV1(record, state, false);
      return;
    case 11:
      decodeFloatSamplesV2(record, state);
      return;
    case 12:
      decodeHistogramSamplesV2(record, state, true);
      return;
    case 13:
      decodeHistogramSamplesV2(record, state, false);
      return;
    default:
      return;
  }
}

export function isTombstoned(state: DecodedState, ref: bigint, timestamp: number): boolean {
  return (state.tombstones.get(ref) ?? []).some((interval) => timestamp >= interval.start && timestamp <= interval.end);
}

