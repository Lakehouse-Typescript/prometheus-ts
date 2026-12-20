import {
  compareLabelSets,
  getLabel,
  labelsFingerprint,
  type Label,
} from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import { metricTypeToNumber, type MetricMetadata } from '../model/metadata.js';
import { isNativeHistogramSample, type Sample } from '../model/sample.js';
import {
  metadataForOutgoingSeries,
  metadataForSeriesName,
  matchingMetadataForOutgoingSeries,
  nativeHistogramMetadataTypes,
} from './write-encode-metadata.js';
import type {
  EncodedRemoteWriteRequest,
  RemoteWriteAppend,
} from './write-encode.js';
import {
  decodeRemoteWriteV1RequestAsync,
  decompressSnappyBlockAsync,
} from './write-v1.js';
import {
  assertRemoteWriteRequestSize,
  MAX_REMOTE_WRITE_DECOMPRESSED_BYTES,
  snappyBlockDecompressedLength,
} from './write-v1-snappy.js';
import { readExemplarAsync, readRequestAsync } from './write-v2-wire-series.js';
import {
  maxSamplesPerRequest,
  maxSeriesPerRequest,
  maxSymbolsPerRequest,
  type RawMetadata,
} from './write-v2-types.js';
import { maxLabelsPerRequest } from './write-limits.js';
import { compressSnappyBlock } from './snappy-compress.js';

type EncodedRemoteWriteBatchInput = Readonly<{
  body: Buffer;
  samples: number;
  histograms: number;
  exemplars: number;
  minTimestamp?: number;
  maxTimestamp?: number;
  protobufMessage: 'prometheus.WriteRequest' | 'io.prometheus.write.v2.Request';
  mode: 'none' | 'stateless' | 'stateless-st';
}>;

type OutgoingSeries = {
  labels: readonly Label[];
  samples: Sample[];
  exemplars: Exemplar[];
  metadata?: MetricMetadata;
};

function appendAll<T>(target: T[], values: readonly T[]): void {
  for (const value of values) {
    target.push(value);
  }
}

const staleNaNBits = 0x7ff0000000000002n;

function varint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  if (remaining < 0n) {
    remaining = BigInt.asUintN(64, remaining);
  }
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
  if (stale) {
    bytes.writeBigUInt64LE(staleNaNBits);
  } else {
    bytes.writeDoubleLE(value);
  }
  return Buffer.concat([tag(field, 1), bytes]);
}

function labelMessage(label: Label): Buffer {
  return Buffer.concat([
    stringField(1, label.name),
    stringField(2, label.value),
  ]);
}

function floatSampleMessage(
  sample: Extract<Sample, { value: number }>,
  v2: boolean,
): Buffer {
  const fields = [
    doubleField(1, sample.value, sample.stale === true),
    varintField(2, sample.timestamp),
  ];
  if (v2 && sample.startTimestamp !== undefined) {
    fields.push(varintField(3, sample.startTimestamp));
  }
  return Buffer.concat(fields);
}

function zigZag(value: bigint): bigint {
  return (value << 1n) ^ (value >> 63n);
}

function packedVarints(field: number, values: readonly bigint[]): Buffer {
  if (values.length === 0) {
    return Buffer.alloc(0);
  }
  return bytesField(field, Buffer.concat(values.map(varint)));
}

function packedDoubles(field: number, values: readonly number[]): Buffer {
  if (values.length === 0) {
    return Buffer.alloc(0);
  }
  const bytes = Buffer.allocUnsafe(values.length * 8);
  values.forEach((value, index) => bytes.writeDoubleLE(value, index * 8));
  return bytesField(field, bytes);
}

function histogramSpan(
  span: Readonly<{ offset: number; length: number }>,
): Buffer {
  return Buffer.concat([
    varintField(1, zigZag(BigInt(span.offset))),
    varintField(2, span.length),
  ]);
}

function histogramMessage(
  sample: Extract<Sample, { kind: 'histogram' }>,
): Buffer {
  const histogram = sample.histogram;
  const parts: Buffer[] = [];
  if (histogram.representation === 'integer') {
    parts.push(
      varintField(1, histogram.count),
      varintField(6, histogram.zeroCount),
    );
  } else {
    parts.push(
      doubleField(2, histogram.count),
      doubleField(7, histogram.zeroCount),
    );
  }
  parts.push(
    doubleField(3, histogram.sum, sample.stale === true),
    varintField(4, zigZag(BigInt(histogram.schema))),
    doubleField(5, histogram.zeroThreshold),
  );
  for (const span of histogram.negativeSpans) {
    parts.push(bytesField(8, histogramSpan(span)));
  }
  if (histogram.representation === 'integer') {
    parts.push(packedVarints(9, histogram.negativeDeltas.map(zigZag)));
  } else {
    parts.push(packedDoubles(10, histogram.negativeCounts));
  }
  for (const span of histogram.positiveSpans) {
    parts.push(bytesField(11, histogramSpan(span)));
  }
  if (histogram.representation === 'integer') {
    parts.push(packedVarints(12, histogram.positiveDeltas.map(zigZag)));
  } else {
    parts.push(packedDoubles(13, histogram.positiveCounts));
  }
  const resetHint = { unknown: 0, reset: 1, 'no-reset': 2, gauge: 3 } as const;
  parts.push(
    varintField(14, resetHint[histogram.counterResetHint]),
    varintField(15, sample.timestamp),
    packedDoubles(16, histogram.customValues),
  );
  if (sample.startTimestamp !== undefined) {
    parts.push(varintField(17, sample.startTimestamp));
  }
  return Buffer.concat(parts);
}

function exemplarMessage(
  exemplar: Exemplar,
  symbols?: (value: string) => number,
): Buffer {
  const parts: Buffer[] = [];
  if (symbols) {
    parts.push(
      packedVarints(
        1,
        exemplar.labels.flatMap((label) => [
          BigInt(symbols(label.name)),
          BigInt(symbols(label.value)),
        ]),
      ),
    );
  } else {
    for (const label of exemplar.labels) {
      parts.push(bytesField(1, labelMessage(label)));
    }
  }
  parts.push(
    doubleField(2, exemplar.value),
    varintField(3, exemplar.timestamp),
  );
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

function rawV2MetadataMessage(
  metadata: RawMetadata,
  symbols: readonly string[],
  symbol: (value: string) => number,
): Buffer {
  const help = symbols[metadata.helpRef];
  const unit = symbols[metadata.unitRef];
  if (help === undefined || unit === undefined) {
    throw new RangeError(
      'Remote write v2 metadata symbol reference is outside the symbol table',
    );
  }
  const parts = [varintField(3, symbol(help)), varintField(4, symbol(unit))];
  if (metadata.type !== undefined) {
    parts.unshift(varintField(1, metadata.type));
  }
  return bytesField(5, Buffer.concat(parts));
}

class RemoteWriteBatchLimitError extends Error {}

function mergedTimeRange(
  encoded: EncodedRemoteWriteRequest,
  requests: readonly EncodedRemoteWriteBatchInput[],
): EncodedRemoteWriteRequest {
  let minTimestamp: number | undefined;
  let maxTimestamp: number | undefined;
  for (const request of requests) {
    if (request.minTimestamp !== undefined) {
      minTimestamp =
        minTimestamp === undefined
          ? request.minTimestamp
          : Math.min(minTimestamp, request.minTimestamp);
    }
    if (request.maxTimestamp !== undefined) {
      maxTimestamp =
        maxTimestamp === undefined
          ? request.maxTimestamp
          : Math.max(maxTimestamp, request.maxTimestamp);
    }
  }
  return Object.freeze({
    ...encoded,
    ...(minTimestamp === undefined ? {} : { minTimestamp }),
    ...(maxTimestamp === undefined ? {} : { maxTimestamp }),
  });
}

function rawV2ExemplarMessage(
  labelRefs: readonly number[],
  timestamp: number,
  value: number,
): Buffer {
  return Buffer.concat([
    packedVarints(1, labelRefs.map(BigInt)),
    doubleField(2, value),
    varintField(3, timestamp),
  ]);
}

async function mergeRemoteWriteV2Requests(
  requests: readonly EncodedRemoteWriteBatchInput[],
  decompressedBytes: readonly number[],
  checkTimeout?: () => void,
): Promise<EncodedRemoteWriteRequest | undefined> {
  const symbolTable = [''];
  const symbolRefs = new Map([['', 0]]);
  const symbol = (value: string): number => {
    const previous = symbolRefs.get(value);
    if (previous !== undefined) {
      return previous;
    }
    if (symbolTable.length >= maxSymbolsPerRequest) {
      throw new RemoteWriteBatchLimitError();
    }
    const reference = symbolTable.length;
    symbolTable.push(value);
    symbolRefs.set(value, reference);
    return reference;
  };
  const remapReferences = (
    references: readonly number[],
    sourceSymbols: readonly string[],
  ): number[] =>
    references.map((reference) => {
      const value = sourceSymbols[reference];
      if (value === undefined) {
        throw new RangeError(
          'Remote write v2 label reference is outside the symbol table',
        );
      }
      return symbol(value);
    });
  const encodedSeries: Buffer[] = [];
  let itemCount = 0;
  let sampleCount = 0;
  let histogramCount = 0;
  let exemplarCount = 0;
  let labelCount = 0;
  try {
    for (const [index, request] of requests.entries()) {
      assertRemoteWriteRequestSize(request.body);
      const source = await readRequestAsync(
        await decompressSnappyBlockAsync(
          request.body,
          checkTimeout,
          decompressedBytes[index]!,
        ),
        checkTimeout,
      );
      labelCount += source.labelCount;
      if (labelCount > maxLabelsPerRequest) {
        return undefined;
      }
      if (encodedSeries.length + source.series.length > maxSeriesPerRequest) {
        return undefined;
      }
      for (const series of source.series) {
        itemCount +=
          series.samples.length +
          series.histograms.length +
          series.exemplars.length;
        if (itemCount > maxSamplesPerRequest) {
          return undefined;
        }
        sampleCount += series.samples.length;
        histogramCount += series.histograms.length;
        exemplarCount += series.exemplars.length;
        const parts: Buffer[] = [
          packedVarints(
            1,
            remapReferences(series.labelRefs, source.symbols).map(BigInt),
          ),
        ];
        for (const sample of series.samples) {
          parts.push(bytesField(2, sample));
        }
        for (const histogram of series.histograms) {
          parts.push(bytesField(3, histogram));
        }
        for (const encodedExemplar of series.exemplars) {
          const exemplar = await readExemplarAsync(
            encodedExemplar,
            checkTimeout,
          );
          parts.push(
            bytesField(
              4,
              rawV2ExemplarMessage(
                remapReferences(exemplar.labelRefs, source.symbols),
                exemplar.timestamp,
                exemplar.value,
              ),
            ),
          );
        }
        if (series.metadata) {
          parts.push(
            rawV2MetadataMessage(series.metadata, source.symbols, symbol),
          );
        }
        encodedSeries.push(bytesField(5, Buffer.concat(parts)));
      }
    }
    const request = [
      ...symbolTable.map((value) => stringField(4, value)),
      ...encodedSeries,
    ];
    const body = compressSnappyBlock(Buffer.concat(request));
    assertRemoteWriteRequestSize(body);
    return mergedTimeRange(
      Object.freeze({
        body,
        samples: sampleCount,
        histograms: histogramCount,
        exemplars: exemplarCount,
      }),
      requests,
    );
  } catch (error) {
    if (error instanceof RemoteWriteBatchLimitError) {
      return undefined;
    }
    throw error;
  }
}

export async function mergeRemoteWriteRequests(
  requests: readonly EncodedRemoteWriteBatchInput[],
  checkTimeout?: () => void,
  maxDecompressedBytes = MAX_REMOTE_WRITE_DECOMPRESSED_BYTES,
): Promise<EncodedRemoteWriteRequest | undefined> {
  if (requests.length < 2) {
    return undefined;
  }
  const first = requests[0]!;
  if (
    requests.some(
      (request) =>
        request.protobufMessage !== first.protobufMessage ||
        request.mode !== first.mode,
    )
  ) {
    return undefined;
  }
  if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 0) {
    throw new RangeError(
      'Remote write merge decompression limit ' +
        'must be a non-negative safe integer',
    );
  }
  const decompressedBytes: number[] = [];
  let remainingDecompressedBytes = maxDecompressedBytes;
  for (const request of requests) {
    const length = snappyBlockDecompressedLength(
      request.body,
      remainingDecompressedBytes,
    );
    decompressedBytes.push(length);
    remainingDecompressedBytes -= length;
  }
  if (first.protobufMessage === 'io.prometheus.write.v2.Request') {
    return mergeRemoteWriteV2Requests(
      requests,
      decompressedBytes,
      checkTimeout,
    );
  }
  let itemCount = 0;
  const samples: Sample[] = [];
  const exemplars: Exemplar[] = [];
  const metadata: MetricMetadata[] = [];
  for (const [index, request] of requests.entries()) {
    itemCount += request.samples + request.histograms + request.exemplars;
    if (itemCount > maxSamplesPerRequest) {
      return undefined;
    }
    const decoded = await decodeRemoteWriteV1RequestAsync(
      request.body,
      checkTimeout,
      decompressedBytes[index]!,
    );
    appendAll(samples, decoded.samples);
    appendAll(samples, decoded.histograms);
    appendAll(exemplars, decoded.exemplars);
    appendAll(metadata, decoded.metadata);
  }
  const groups = outgoingSeries({ samples, exemplars, metadata });
  const labelCount =
    groups.reduce((total, group) => total + group.labels.length, 0) +
    exemplars.reduce((total, exemplar) => total + exemplar.labels.length, 0);
  if (
    groups.length > maxSeriesPerRequest ||
    labelCount > maxLabelsPerRequest ||
    metadata.length > 100_000
  ) {
    return undefined;
  }
  const encoded = encodeV1({ samples, exemplars, metadata });
  assertRemoteWriteRequestSize(encoded.body);
  return mergedTimeRange(encoded, requests);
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
  for (const sample of append.samples) {
    getGroup(sample.labels).samples.push(sample);
  }
  for (const exemplar of append.exemplars) {
    getGroup(exemplar.seriesLabels).exemplars.push(exemplar);
  }
  return [...groups.values()].sort((left, right) =>
    compareLabelSets(left.labels, right.labels),
  );
}

export function encodeV1(append: RemoteWriteAppend): EncodedRemoteWriteRequest {
  const request: Buffer[] = [];
  const groups = outgoingSeries(append);
  let samples = 0;
  let histograms = 0;
  let exemplars = 0;
  for (const group of groups) {
    const parts = group.labels.map((label) =>
      bytesField(1, labelMessage(label)),
    );
    for (const sample of [...group.samples].sort(
      (left, right) => left.timestamp - right.timestamp,
    )) {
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
  for (const metadata of append.metadata) {
    request.push(bytesField(3, metricMetadataMessage(metadata)));
  }
  return Object.freeze({
    body: compressSnappyBlock(Buffer.concat(request)),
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
    if (previous !== undefined) {
      return previous;
    }
    const reference = symbolTable.length;
    symbolTable.push(value);
    symbolRefs.set(value, reference);
    return reference;
  };
  const groups: OutgoingSeries[] = [];
  for (const group of outgoingSeries(append)) {
    const metricName = getLabel(group.labels, '__name__');
    const floats = group.samples.filter(
      (sample) => !isNativeHistogramSample(sample),
    );
    const histograms = group.samples.filter(isNativeHistogramSample);
    const metadataForSamples = (
      samples: readonly Sample[],
    ): MetricMetadata | undefined => {
      const histogramTypes = nativeHistogramMetadataTypes(samples);
      return metadataForOutgoingSeries(
        matchingMetadataForOutgoingSeries(
          metadataForSeriesName(
            metricName,
            metadataByName,
            metadataBySeriesName,
          ),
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
    const floatMetadata =
      floats.length > 0 ? metadataForSamples(floats) : undefined;
    const histogramMetadata =
      histograms.length > 0 ? metadataForSamples(histograms) : undefined;
    if (floats.length > 0) {
      groups.push({
        ...group,
        samples: floats,
        exemplars: [],
        ...(floatMetadata === undefined ? {} : { metadata: floatMetadata }),
      });
    }
    if (histograms.length > 0) {
      groups.push({
        ...group,
        samples: histograms,
        exemplars: [],
        ...(histogramMetadata === undefined
          ? {}
          : { metadata: histogramMetadata }),
      });
    }
    const exemplarGroup = groups.find(
      (candidate) =>
        labelsFingerprint(candidate.labels) === labelsFingerprint(group.labels),
    );
    if (group.exemplars.length > 0) {
      if (exemplarGroup) {
        appendAll(exemplarGroup.exemplars, group.exemplars);
      } else {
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
  groups.sort(
    (left, right) =>
      compareLabelSets(left.labels, right.labels) ||
      Number(left.samples.some(isNativeHistogramSample)) -
        Number(right.samples.some(isNativeHistogramSample)),
  );

  const requestSeries: Buffer[] = [];
  let samples = 0;
  let histograms = 0;
  let exemplars = 0;
  for (const group of groups) {
    const labels = [...group.labels].sort((left, right) =>
      Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)),
    );
    const labelRefs = labels.flatMap((label) => [
      BigInt(symbol(label.name)),
      BigInt(symbol(label.value)),
    ]);
    const parts: Buffer[] = [packedVarints(1, labelRefs)];
    const groupSamples = [...group.samples].sort(
      (left, right) => left.timestamp - right.timestamp,
    );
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
    body: compressSnappyBlock(Buffer.concat(request)),
    samples,
    histograms,
    exemplars,
  });
}
