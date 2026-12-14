import { createNativeHistogramSample, createNativeHistogramSampleAsync } from '../model/histogram.js';
import { createExemplar, type Exemplar } from '../model/exemplar.js';
import { createSample, type FloatSample, type Sample } from '../model/sample.js';
import { normalizeLabels, validateMetricName, type Label } from '../model/labels.js';
import { addMetricTypeAndUnitLabels, createMetricMetadata, metricTypeFromNumber, type MetricMetadata } from '../model/metadata.js';
import {
  decompressSnappyBlock,
  decompressSnappyBlockAsync,
} from './write-v1.js';
import { assertRemoteWriteRequestSize } from './write-v1-snappy.js';
import { checkpointRemoteWriteDecode } from './write-v2-wire-utils.js';
import { readHistogram, readHistogramAsync } from './write-v2-histogram.js';
import { readExemplar, readExemplarAsync, readRequest, readRequestAsync, readSample, readSampleAsync } from './write-v2-wire-series.js';
import type { RawMetadata, RawTimeSeries, RemoteWriteV2Mode, DecodedRemoteWriteV2 } from './write-v2-types.js';

function resolveLabels(refs: readonly number[], symbols: readonly string[]): readonly Label[] {
  if (refs.length === 0 || refs.length % 2 !== 0) {throw new TypeError('Remote write v2 label references must contain name-value pairs');}
  const labels: Label[] = [];
  let previousName: string | undefined;
  for (let index = 0; index < refs.length; index += 2) {
    const name = symbols[refs[index]!];
    const value = symbols[refs[index + 1]!];
    if (name === undefined || value === undefined) {throw new RangeError('Remote write v2 label reference is outside the symbol table');}
    if (name.length === 0 || value.length === 0) {throw new TypeError('Remote write v2 labels must have non-empty names and values');}
    if (previousName !== undefined && Buffer.compare(Buffer.from(previousName), Buffer.from(name)) >= 0) {
      throw new TypeError('Remote write v2 labels must be unique and sorted by name');
    }
    previousName = name;
    labels.push({ name, value });
  }
  const normalized = normalizeLabels(labels);
  const metricName = normalized.find((label) => label.name === '__name__')?.value;
  if (!metricName) {throw new TypeError('Remote write v2 time series must include a non-empty __name__ label');}
  validateMetricName(metricName);
  return normalized;
}

async function resolveLabelsAsync(
  refs: readonly number[],
  symbols: readonly string[],
  checkTimeout?: () => void,
): Promise<readonly Label[]> {
  if (refs.length === 0 || refs.length % 2 !== 0) {throw new TypeError('Remote write v2 label references must contain name-value pairs');}
  const labels: Label[] = [];
  let previousName: string | undefined;
  for (let index = 0; index < refs.length; index += 2) {
    const name = symbols[refs[index]!];
    const value = symbols[refs[index + 1]!];
    if (name === undefined || value === undefined) {throw new RangeError('Remote write v2 label reference is outside the symbol table');}
    if (name.length === 0 || value.length === 0) {throw new TypeError('Remote write v2 labels must have non-empty names and values');}
    if (previousName !== undefined && Buffer.compare(Buffer.from(previousName), Buffer.from(name)) >= 0) {
      throw new TypeError('Remote write v2 labels must be unique and sorted by name');
    }
    previousName = name;
    labels.push({ name, value });
    if ((index / 2 + 1) % 1_024 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  const normalized = normalizeLabels(labels);
  const metricName = normalized.find((label) => label.name === '__name__')?.value;
  if (!metricName) {throw new TypeError('Remote write v2 time series must include a non-empty __name__ label');}
  validateMetricName(metricName);
  return normalized;
}

function resolveExemplarLabels(refs: readonly number[], symbols: readonly string[]): readonly Label[] {
  if (refs.length % 2 !== 0) {throw new TypeError('Remote write v2 exemplar label references must contain name-value pairs');}
  const labels: Label[] = [];
  let previousName: string | undefined;
  for (let index = 0; index < refs.length; index += 2) {
    const name = symbols[refs[index]!];
    const value = symbols[refs[index + 1]!];
    if (name === undefined || value === undefined) {throw new RangeError('Remote write v2 exemplar label reference is outside the symbol table');}
    if (name.length === 0) {throw new TypeError('Remote write v2 exemplar labels must have non-empty names');}
    if (previousName !== undefined && Buffer.compare(Buffer.from(previousName), Buffer.from(name)) >= 0) {
      throw new TypeError('Remote write v2 exemplar labels must be unique and sorted by name');
    }
    previousName = name;
    labels.push({ name, value });
  }
  return normalizeLabels(labels);
}

async function resolveExemplarLabelsAsync(
  refs: readonly number[],
  symbols: readonly string[],
  checkTimeout?: () => void,
): Promise<readonly Label[]> {
  if (refs.length % 2 !== 0) {throw new TypeError('Remote write v2 exemplar label references must contain name-value pairs');}
  const labels: Label[] = [];
  let previousName: string | undefined;
  for (let index = 0; index < refs.length; index += 2) {
    const name = symbols[refs[index]!];
    const value = symbols[refs[index + 1]!];
    if (name === undefined || value === undefined) {throw new RangeError('Remote write v2 exemplar label reference is outside the symbol table');}
    if (name.length === 0) {throw new TypeError('Remote write v2 exemplar labels must have non-empty names');}
    if (previousName !== undefined && Buffer.compare(Buffer.from(previousName), Buffer.from(name)) >= 0) {
      throw new TypeError('Remote write v2 exemplar labels must be unique and sorted by name');
    }
    previousName = name;
    labels.push({ name, value });
    if ((index / 2 + 1) % 1_024 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  return normalizeLabels(labels);
}

function resolveMetadata(metadata: RawMetadata | undefined, symbols: readonly string[]): Readonly<{ type?: number; help: string; unit: string }> | undefined {
  if (!metadata) {return undefined;}
  const help = symbols[metadata.helpRef];
  const unit = symbols[metadata.unitRef];
  if (help === undefined || unit === undefined) {
    throw new RangeError('Remote write v2 metadata symbol reference is outside the symbol table');
  }
  return Object.freeze({
    ...(metadata.type === undefined ? {} : { type: metadata.type }),
    help,
    unit,
  });
}

function assertStrictTimestampOrder(samples: readonly Readonly<{ timestamp: number }>[], description: string): void {
  for (let index = 1; index < samples.length; index += 1) {
    if (samples[index]!.timestamp <= samples[index - 1]!.timestamp) {
      throw new TypeError(`${description} timestamps must be strictly increasing`);
    }
  }
}

type ResolvedSeriesMetadata = Readonly<{ type?: number; help: string; unit: string }>;

type PreparedSeries = Readonly<{
  labels: readonly Label[];
  metricName: string;
  resolvedMetadata: ResolvedSeriesMetadata | undefined;
  metadata: MetricMetadata | undefined;
}>;

function validateSeriesPayload(
  raw: RawTimeSeries,
  mode: RemoteWriteV2Mode,
  metadata: ResolvedSeriesMetadata | undefined,
): void {
  if (raw.samples.length > 0 && raw.histograms.length > 0) {
    throw new TypeError('A remote write v2 time series cannot mix float and histogram samples');
  }
  if (raw.samples.length === 0 && raw.histograms.length === 0 && raw.exemplars.length === 0) {
    throw new TypeError('A remote write v2 time series must contain samples, histograms, or exemplars');
  }
  if (mode === 'none') {return;}
  if (raw.samples.length === 0 && raw.histograms.length === 0) {
    throw new TypeError(`Remote write v2 ${mode} mode requires samples or histograms`);
  }
  if (metadata?.type === undefined || metadata.type === 0) {
    throw new TypeError(`Remote write v2 ${mode} mode requires a metric metadata type`);
  }
  if ((metadata.type === 3 || metadata.type === 4) && raw.samples.length > 0) {
    throw new TypeError(`Remote write v2 ${mode} mode requires histogram samples to use the Histogram message`);
  }
}

function prepareSeries(
  raw: RawTimeSeries,
  symbols: readonly string[],
  sourceLabels: readonly Label[],
  mode: RemoteWriteV2Mode,
  enableTypeAndUnitLabels: boolean,
): PreparedSeries {
  const resolvedMetadata = resolveMetadata(raw.metadata, symbols);
  const metricName = sourceLabels.find((label) => label.name === '__name__')!.value;
  const metadataType = resolvedMetadata ? metricTypeFromNumber(resolvedMetadata.type ?? 0) : undefined;
  const metadata = resolvedMetadata ? createMetricMetadata({
    metricFamilyName: metricName,
    type: metadataType!,
    help: resolvedMetadata.help,
    unit: resolvedMetadata.unit,
  }) : undefined;
  const labels = enableTypeAndUnitLabels
    ? addMetricTypeAndUnitLabels(sourceLabels, resolvedMetadata
      ? { type: metadataType!, unit: resolvedMetadata.unit }
      : undefined)
    : sourceLabels;
  validateSeriesPayload(raw, mode, resolvedMetadata);
  return { labels, metricName, resolvedMetadata, metadata };
}

function validateSampleStartTimestamp(
  sample: Readonly<{ stale: boolean; startTimestamp: number }>,
  mode: RemoteWriteV2Mode,
  metadataType: number | undefined,
  metricName: string,
): void {
  const cumulativeMetric = metadataType === 1 || metadataType === 3
    || (metadataType === 5 && /_(?:sum|count)$/u.test(metricName));
  if (mode === 'stateless-st' && !sample.stale && cumulativeMetric && sample.startTimestamp === 0) {
    throw new TypeError('Remote write v2 stateless-st mode requires non-zero start timestamps for cumulative samples');
  }
}

function validateHistogramStartTimestamp(
  histogram: Readonly<{ stale: boolean; startTimestamp: number }>,
  mode: RemoteWriteV2Mode,
  metadataType: number | undefined,
): void {
  if (mode === 'stateless-st' && !histogram.stale
    && (metadataType === 1 || metadataType === 3) && histogram.startTimestamp === 0) {
    throw new TypeError('Remote write v2 stateless-st mode requires non-zero start timestamps for cumulative histograms');
  }
}

function decodeSeries(
  raw: RawTimeSeries,
  symbols: readonly string[],
  mode: RemoteWriteV2Mode,
  enableTypeAndUnitLabels = false,
): Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata?: MetricMetadata;
  floatCount: number;
  histogramCount: number;
}> {
  const sourceLabels = resolveLabels(raw.labelRefs, symbols);
  const prepared = prepareSeries(raw, symbols, sourceLabels, mode, enableTypeAndUnitLabels);
  const { labels, metricName, resolvedMetadata, metadata } = prepared;

  const floats: FloatSample[] = raw.samples.map((encoded) => {
    const sample = readSample(encoded);
    validateSampleStartTimestamp(sample, mode, resolvedMetadata?.type, metricName);
    return createSample({
      labels,
      timestamp: sample.timestamp,
      ...(sample.startTimestamp === 0 ? {} : { startTimestamp: sample.startTimestamp }),
      value: sample.value,
      ...(sample.stale ? { stale: true as const } : {}),
    });
  });
  const histograms = raw.histograms.map((encoded) => {
    const histogram = readHistogram(encoded);
    validateHistogramStartTimestamp(histogram, mode, resolvedMetadata?.type);
    return createNativeHistogramSample({
      labels,
      timestamp: histogram.timestamp,
      ...(histogram.startTimestamp === 0 ? {} : { startTimestamp: histogram.startTimestamp }),
      ...(histogram.stale ? { stale: true as const } : {}),
      histogram: histogram.input,
    });
  });
  assertStrictTimestampOrder(floats, 'Remote write v2 sample');
  assertStrictTimestampOrder(histograms, 'Remote write v2 histogram');
  const exemplars = raw.exemplars.map((encoded) => {
    const exemplar = readExemplar(encoded);
    return createExemplar({
      seriesLabels: labels,
      labels: resolveExemplarLabels(exemplar.labelRefs, symbols),
      timestamp: exemplar.timestamp,
      value: exemplar.value,
    });
  });
  return Object.freeze({
    samples: Object.freeze([...floats, ...histograms]),
    exemplars: Object.freeze(exemplars),
    ...(metadata === undefined ? {} : { metadata }),
    floatCount: floats.length,
    histogramCount: histograms.length,
  });
}

type MutableDecodeProgress = {
  processedItems: number;
  previousTimestamp: number | undefined;
};

type DecodedSeriesOutput = {
  samples: Sample[];
  exemplars: Exemplar[];
  metadata: MetricMetadata[];
};

function appendOrderedSample(
  sample: Sample,
  description: string,
  output: DecodedSeriesOutput,
  progress: MutableDecodeProgress,
): void {
  if (progress.previousTimestamp !== undefined && sample.timestamp <= progress.previousTimestamp) {
    throw new TypeError(`${description} timestamps must be strictly increasing`);
  }
  progress.previousTimestamp = sample.timestamp;
  output.samples.push(sample);
}

async function checkpointDecodedItems(
  progress: MutableDecodeProgress,
  checkTimeout?: () => void,
): Promise<void> {
  progress.processedItems += 1;
  if (progress.processedItems % 4_096 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
}

async function appendDecodedFloats(
  rawSamples: readonly Buffer[],
  prepared: PreparedSeries,
  mode: RemoteWriteV2Mode,
  output: DecodedSeriesOutput,
  progress: MutableDecodeProgress,
  checkTimeout?: () => void,
): Promise<number> {
  const metadataType = prepared.resolvedMetadata?.type;
  for (const encoded of rawSamples) {
    const sample = encoded.length > 4_096
      ? await readSampleAsync(encoded, checkTimeout)
      : readSample(encoded);
    validateSampleStartTimestamp(sample, mode, metadataType, prepared.metricName);
    appendOrderedSample(createSample({
      labels: prepared.labels,
      timestamp: sample.timestamp,
      ...(sample.startTimestamp === 0 ? {} : { startTimestamp: sample.startTimestamp }),
      value: sample.value,
      ...(sample.stale ? { stale: true as const } : {}),
    }), 'Remote write v2 sample', output, progress);
    await checkpointDecodedItems(progress, checkTimeout);
  }
  return rawSamples.length;
}

async function appendDecodedHistograms(
  rawHistograms: readonly Buffer[],
  prepared: PreparedSeries,
  mode: RemoteWriteV2Mode,
  output: DecodedSeriesOutput,
  progress: MutableDecodeProgress,
  checkTimeout?: () => void,
): Promise<number> {
  for (const encoded of rawHistograms) {
    const histogram = await readHistogramAsync(encoded, checkTimeout);
    validateHistogramStartTimestamp(histogram, mode, prepared.resolvedMetadata?.type);
    const sample = await createNativeHistogramSampleAsync({
      labels: prepared.labels,
      timestamp: histogram.timestamp,
      ...(histogram.startTimestamp === 0 ? {} : { startTimestamp: histogram.startTimestamp }),
      ...(histogram.stale ? { stale: true as const } : {}),
      histogram: histogram.input,
    }, checkTimeout);
    appendOrderedSample(sample, 'Remote write v2 histogram', output, progress);
    await checkpointDecodedItems(progress, checkTimeout);
  }
  return rawHistograms.length;
}

async function appendDecodedExemplars(
  rawExemplars: readonly Buffer[],
  prepared: PreparedSeries,
  symbols: readonly string[],
  output: DecodedSeriesOutput,
  progress: MutableDecodeProgress,
  checkTimeout?: () => void,
): Promise<void> {
  for (const encoded of rawExemplars) {
    const exemplar = encoded.length > 4_096
      ? await readExemplarAsync(encoded, checkTimeout)
      : readExemplar(encoded);
    const labels = exemplar.labelRefs.length > 512
      ? await resolveExemplarLabelsAsync(exemplar.labelRefs, symbols, checkTimeout)
      : resolveExemplarLabels(exemplar.labelRefs, symbols);
    output.exemplars.push(createExemplar({
      seriesLabels: prepared.labels,
      labels,
      timestamp: exemplar.timestamp,
      value: exemplar.value,
    }));
    await checkpointDecodedItems(progress, checkTimeout);
  }
}

async function decodeSeriesAsync(
  raw: RawTimeSeries,
  symbols: readonly string[],
  mode: RemoteWriteV2Mode,
  enableTypeAndUnitLabels: boolean,
  output: DecodedSeriesOutput,
  checkTimeout?: () => void,
): Promise<Readonly<{ floatCount: number; histogramCount: number }>> {
  checkTimeout?.();
  const sourceLabels = raw.labelRefs.length > 512
    ? await resolveLabelsAsync(raw.labelRefs, symbols, checkTimeout)
    : resolveLabels(raw.labelRefs, symbols);
  const prepared = prepareSeries(raw, symbols, sourceLabels, mode, enableTypeAndUnitLabels);
  const progress: MutableDecodeProgress = { processedItems: 0, previousTimestamp: undefined };
  const floatCount = await appendDecodedFloats(raw.samples, prepared, mode, output, progress, checkTimeout);
  const histogramCount = await appendDecodedHistograms(raw.histograms, prepared, mode, output, progress, checkTimeout);
  await appendDecodedExemplars(
    raw.exemplars,
    prepared,
    symbols,
    output,
    progress,
    checkTimeout,
  );
  if (prepared.metadata) {output.metadata.push(prepared.metadata);}
  return Object.freeze({ floatCount, histogramCount });
}

export function decodeRemoteWriteV2(
  compressed: Buffer,
  mode: RemoteWriteV2Mode = 'none',
  enableTypeAndUnitLabels = false,
): DecodedRemoteWriteV2 {
  assertRemoteWriteRequestSize(compressed);
  const request = readRequest(decompressSnappyBlock(compressed));
  const samples: Sample[] = [];
  const exemplars: Exemplar[] = [];
  const metadata: MetricMetadata[] = [];
  let floatSamplesWritten = 0;
  let histogramsWritten = 0;
  for (const rawSeries of request.series) {
    const decoded = decodeSeries(
      rawSeries,
      request.symbols,
      mode,
      enableTypeAndUnitLabels,
    );
    for (const sample of decoded.samples) {samples.push(sample);}
    for (const exemplar of decoded.exemplars) {exemplars.push(exemplar);}
    if (decoded.metadata) {metadata.push(decoded.metadata);}
    floatSamplesWritten += decoded.floatCount;
    histogramsWritten += decoded.histogramCount;
  }
  return Object.freeze({
    samples: Object.freeze(samples),
    exemplars: Object.freeze(exemplars),
    metadata: Object.freeze(metadata),
    floatSamplesWritten,
    histogramsWritten,
    exemplarsWritten: exemplars.length,
  });
}

export async function decodeRemoteWriteV2Async(
  compressed: Buffer,
  mode: RemoteWriteV2Mode = 'none',
  enableTypeAndUnitLabels = false,
  checkTimeout?: () => void,
): Promise<DecodedRemoteWriteV2> {
  checkTimeout?.();
  assertRemoteWriteRequestSize(compressed);
  const decompressed = await decompressSnappyBlockAsync(compressed, checkTimeout);
  const request = await readRequestAsync(decompressed, checkTimeout);
  const samples: Sample[] = [];
  const exemplars: Exemplar[] = [];
  const metadata: MetricMetadata[] = [];
  let floatSamplesWritten = 0;
  let histogramsWritten = 0;
  for (let index = 0; index < request.series.length; index += 1) {
    const decoded = await decodeSeriesAsync(
      request.series[index]!,
      request.symbols,
      mode,
      enableTypeAndUnitLabels,
      { samples, exemplars, metadata },
      checkTimeout,
    );
    floatSamplesWritten += decoded.floatCount;
    histogramsWritten += decoded.histogramCount;
    if ((index + 1) % 512 === 0) {await checkpointRemoteWriteDecode(checkTimeout);}
  }
  checkTimeout?.();
  return Object.freeze({
    samples: Object.freeze(samples),
    exemplars: Object.freeze(exemplars),
    metadata: Object.freeze(metadata),
    floatSamplesWritten,
    histogramsWritten,
    exemplarsWritten: exemplars.length,
  });
}
