import { compareLabelSets, getLabel, labelsFingerprint, type Label } from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import { metricTypeToNumber, type MetricMetadata } from '../model/metadata.js';
import { isNativeHistogramSample, type Sample } from '../model/sample.js';
import { metadataForOutgoingSeries, metadataForSeriesName, matchingMetadataForOutgoingSeries, nativeHistogramMetadataTypes } from './write-encode-metadata.js';
import type { EncodedRemoteWriteRequest, RemoteWriteAppend } from './write-encode.js';

type OutgoingSeries = {
  labels: readonly Label[];
  samples: Sample[];
  exemplars: Exemplar[];
  metadata?: MetricMetadata;
};

function appendAll<T>(target: T[], values: readonly T[]): void {
  for (const value of values) {target.push(value);}
}

const staleNaNBits = 0x7ff0000000000002n;

function varint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  if (remaining < 0n) {remaining = BigInt.asUintN(64, remaining);}
  const bytes: number[] = [];
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function tag(field: number, wireType: number): Buffer {
  return varint((field << 3) | wireType);
}

function varintField(field: number, value: number | bigint): Buffer {
  return Buffer.concat([tag(field, 0), varint(value)]);
}

function bytesField(field: number, value: Buffer): Buffer {
  return Buffer.concat([tag(field, 2), varint(value.length), value]);
}

function stringField(field: number, value: string): Buffer {
  return bytesField(field, Buffer.from(value, 'utf8'));
}

function doubleField(field: number, value: number, stale = false): Buffer {
  const bytes = Buffer.allocUnsafe(8);
  if (stale) {bytes.writeBigUInt64LE(staleNaNBits);}
  else {bytes.writeDoubleLE(value);}
  return Buffer.concat([tag(field, 1), bytes]);
}

function labelMessage(label: Label): Buffer {
  return Buffer.concat([stringField(1, label.name), stringField(2, label.value)]);
}

function floatSampleMessage(sample: Extract<Sample, { value: number }>, v2: boolean): Buffer {
  const fields = [doubleField(1, sample.value, sample.stale === true), varintField(2, sample.timestamp)];
  if (v2 && sample.startTimestamp !== undefined) {fields.push(varintField(3, sample.startTimestamp));}
  return Buffer.concat(fields);
}

function zigZag(value: bigint): bigint {
  return (value << 1n) ^ (value >> 63n);
}

function packedVarints(field: number, values: readonly bigint[]): Buffer {
  if (values.length === 0) {return Buffer.alloc(0);}
  return bytesField(field, Buffer.concat(values.map(varint)));
}

function packedDoubles(field: number, values: readonly number[]): Buffer {
  if (values.length === 0) {return Buffer.alloc(0);}
  const bytes = Buffer.allocUnsafe(values.length * 8);
  values.forEach((value, index) => bytes.writeDoubleLE(value, index * 8));
  return bytesField(field, bytes);
}

function histogramSpan(span: Readonly<{ offset: number; length: number }>): Buffer {
  return Buffer.concat([varintField(1, zigZag(BigInt(span.offset))), varintField(2, span.length)]);
}

function histogramMessage(sample: Extract<Sample, { kind: 'histogram' }>): Buffer {
  const histogram = sample.histogram;
  const parts: Buffer[] = [];
  if (histogram.representation === 'integer') {
    parts.push(varintField(1, histogram.count), varintField(6, histogram.zeroCount));
  } else {
    parts.push(doubleField(2, histogram.count), doubleField(7, histogram.zeroCount));
  }
  parts.push(
    doubleField(3, histogram.sum, sample.stale === true),
    varintField(4, zigZag(BigInt(histogram.schema))),
    doubleField(5, histogram.zeroThreshold),
  );
  for (const span of histogram.negativeSpans) {parts.push(bytesField(8, histogramSpan(span)));}
  if (histogram.representation === 'integer') {parts.push(packedVarints(9, histogram.negativeDeltas.map(zigZag)));}
  else {parts.push(packedDoubles(10, histogram.negativeCounts));}
  for (const span of histogram.positiveSpans) {parts.push(bytesField(11, histogramSpan(span)));}
  if (histogram.representation === 'integer') {parts.push(packedVarints(12, histogram.positiveDeltas.map(zigZag)));}
  else {parts.push(packedDoubles(13, histogram.positiveCounts));}
  const resetHint = { unknown: 0, reset: 1, 'no-reset': 2, gauge: 3 } as const;
  parts.push(
    varintField(14, resetHint[histogram.counterResetHint]),
    varintField(15, sample.timestamp),
    packedDoubles(16, histogram.customValues),
  );
  if (sample.startTimestamp !== undefined) {parts.push(varintField(17, sample.startTimestamp));}
  return Buffer.concat(parts);
}

function exemplarMessage(exemplar: Exemplar, symbols?: (value: string) => number): Buffer {
  const parts: Buffer[] = [];
  if (symbols) {
    parts.push(packedVarints(1, exemplar.labels.flatMap((label) => [
      BigInt(symbols(label.name)), BigInt(symbols(label.value)),
    ])));
  } else {
    for (const label of exemplar.labels) {parts.push(bytesField(1, labelMessage(label)));}
  }
  parts.push(doubleField(2, exemplar.value), varintField(3, exemplar.timestamp));
  return Buffer.concat(parts);
}

function metricMetadataMessage(metadata: MetricMetadata): Buffer {
  return Buffer.concat([
    varintField(1, metricTypeToNumber(metadata.type)),
    stringField(2, metadata.metricFamilyName),
    stringField(4, metadata.help),
    stringField(5, metadata.unit),
  ]);
}

function snappyLiteralBlock(bytes: Buffer): Buffer {
  const output: Buffer[] = [varint(bytes.length)];
  let offset = 0;
  while (offset < bytes.length) {
    const length = Math.min(bytes.length - offset, 65_536);
    const lengthMinusOne = length - 1;
    if (lengthMinusOne < 60) {
      output.push(Buffer.from([lengthMinusOne << 2]));
    } else {
      let remaining = lengthMinusOne;
      const encoded: number[] = [];
      while (remaining > 0) {
        encoded.push(remaining & 0xff);
        remaining = Math.floor(remaining / 256);
      }
      output.push(Buffer.from([(59 + encoded.length) << 2, ...encoded]));
    }
    output.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  return Buffer.concat(output);
}

function outgoingSeries(append: RemoteWriteAppend): OutgoingSeries[] {
  const groups = new Map<string, OutgoingSeries>();
  const getGroup = (labels: readonly Label[]): OutgoingSeries => {
    const key = labelsFingerprint(labels);
    let group = groups.get(key);
    if (!group) {
      group = { labels, samples: [], exemplars: [] };
      groups.set(key, group);
    }
    return group;
  };
  for (const sample of append.samples) {getGroup(sample.labels).samples.push(sample);}
  for (const exemplar of append.exemplars) {getGroup(exemplar.seriesLabels).exemplars.push(exemplar);}
  return [...groups.values()].sort((left, right) => compareLabelSets(left.labels, right.labels));
}

export function encodeV1(append: RemoteWriteAppend): EncodedRemoteWriteRequest {
  const request: Buffer[] = [];
  const groups = outgoingSeries(append);
  let samples = 0;
  let histograms = 0;
  let exemplars = 0;
  for (const group of groups) {
    const parts = group.labels.map((label) => bytesField(1, labelMessage(label)));
    for (const sample of [...group.samples].sort((left, right) => left.timestamp - right.timestamp)) {
      if (isNativeHistogramSample(sample)) {
        parts.push(bytesField(4, histogramMessage(sample)));
        histograms += 1;
      } else {
        parts.push(bytesField(2, floatSampleMessage(sample, false)));
        samples += 1;
      }
    }
    for (const exemplar of group.exemplars) {
      parts.push(bytesField(3, exemplarMessage(exemplar)));
      exemplars += 1;
    }
    request.push(bytesField(1, Buffer.concat(parts)));
  }
  for (const metadata of append.metadata) {request.push(bytesField(3, metricMetadataMessage(metadata)));}
  return Object.freeze({
    body: snappyLiteralBlock(Buffer.concat(request)),
    samples,
    histograms,
    exemplars,
  });
}

export function encodeV2(
  append: RemoteWriteAppend,
  requireMetadata: boolean,
  enableTypeAndUnitLabels: boolean,
  metadataByName: ReadonlyMap<string, readonly MetricMetadata[]>,
  metadataBySeriesName: Map<string, readonly MetricMetadata[]>,
): EncodedRemoteWriteRequest {
  const symbolTable = [''];
  const symbolRefs = new Map([['', 0]]);
  const symbol = (value: string): number => {
    const previous = symbolRefs.get(value);
    if (previous !== undefined) {return previous;}
    const reference = symbolTable.length;
    symbolTable.push(value);
    symbolRefs.set(value, reference);
    return reference;
  };
  const groups: OutgoingSeries[] = [];
  for (const group of outgoingSeries(append)) {
    const metricName = getLabel(group.labels, '__name__');
    const floats = group.samples.filter((sample) => !isNativeHistogramSample(sample));
    const histograms = group.samples.filter(isNativeHistogramSample);
    const metadataForSamples = (samples: readonly Sample[]): MetricMetadata | undefined => {
      const histogramTypes = nativeHistogramMetadataTypes(samples);
      return metadataForOutgoingSeries(
        matchingMetadataForOutgoingSeries(
          metadataForSeriesName(metricName, metadataByName, metadataBySeriesName),
          group.labels,
          enableTypeAndUnitLabels,
          histogramTypes,
        ),
        group.labels,
        metricName,
        enableTypeAndUnitLabels,
        requireMetadata,
        histogramTypes,
      );
    };
    const floatMetadata = floats.length > 0 ? metadataForSamples(floats) : undefined;
    const histogramMetadata = histograms.length > 0 ? metadataForSamples(histograms) : undefined;
    if (floats.length > 0) {groups.push({
      ...group,
      samples: floats,
      exemplars: [],
      ...(floatMetadata === undefined ? {} : { metadata: floatMetadata }),
    });}
    if (histograms.length > 0) {groups.push({
      ...group,
      samples: histograms,
      exemplars: [],
      ...(histogramMetadata === undefined ? {} : { metadata: histogramMetadata }),
    });}
    const exemplarGroup = groups.find((candidate) => labelsFingerprint(candidate.labels) === labelsFingerprint(group.labels));
    if (group.exemplars.length > 0) {
      if (exemplarGroup) {appendAll(exemplarGroup.exemplars, group.exemplars);}
      else {
        const metadata = metadataForSamples([]);
        groups.push({
          ...group,
          samples: [],
          exemplars: [...group.exemplars],
          ...(metadata === undefined ? {} : { metadata }),
        });
      }
    }
  }
  groups.sort((left, right) => compareLabelSets(left.labels, right.labels)
    || Number(left.samples.some(isNativeHistogramSample)) - Number(right.samples.some(isNativeHistogramSample)));

  const requestSeries: Buffer[] = [];
  let samples = 0;
  let histograms = 0;
  let exemplars = 0;
  for (const group of groups) {
    const labels = [...group.labels].sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
    const labelRefs = labels.flatMap((label) => [BigInt(symbol(label.name)), BigInt(symbol(label.value))]);
    const parts: Buffer[] = [packedVarints(1, labelRefs)];
    const groupSamples = [...group.samples].sort((left, right) => left.timestamp - right.timestamp);
    for (const sample of groupSamples) {
      if (isNativeHistogramSample(sample)) {
        parts.push(bytesField(3, histogramMessage(sample)));
        histograms += 1;
      } else {
        parts.push(bytesField(2, floatSampleMessage(sample, true)));
        samples += 1;
      }
    }
    for (const exemplar of group.exemplars) {
      parts.push(bytesField(4, exemplarMessage(exemplar, symbol)));
      exemplars += 1;
    }
    if (group.metadata) {
      const metadata = Buffer.concat([
        varintField(1, metricTypeToNumber(group.metadata.type)),
        varintField(3, symbol(group.metadata.help)),
        varintField(4, symbol(group.metadata.unit)),
      ]);
      parts.push(bytesField(5, metadata));
    }
    requestSeries.push(bytesField(5, Buffer.concat(parts)));
  }

  const request = [
    ...symbolTable.map((value) => stringField(4, value)),
    ...requestSeries,
  ];
  return Object.freeze({
    body: snappyLiteralBlock(Buffer.concat(request)),
    samples,
    histograms,
    exemplars,
  });
}

