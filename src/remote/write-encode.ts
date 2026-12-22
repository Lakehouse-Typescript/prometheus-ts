import { applyRelabelConfigs } from '../relabeling/index.js';
import type { RemoteWriteConfig } from '../config/index.js';
import { CUSTOM_BUCKET_SCHEMA, formatOpenMetricsFloat, nativeHistogramBuckets, type NativeHistogramSample } from '../model/histogram.js';
import { normalizeLabels, getLabel, labelsFingerprint, withLabels, type Label } from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import { type MetricMetadata } from '../model/metadata.js';
import { createSample, isNativeHistogramSample, type Sample } from '../model/sample.js';
import { iterateRemoteWriteChunks } from './write-encode-chunks.js';
import { isMetadataCatalogMap, metadataCandidatesForSample, metadataIndex } from './write-encode-metadata.js';

export type RemoteWriteAppend = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
}>;

export type EncodedRemoteWriteRequest = Readonly<{
  body: Buffer;
  samples: number;
  histograms: number;
  exemplars: number;
  shard?: number;
  minTimestamp?: number;
  maxTimestamp?: number;
}>;

export type TransformedRemoteWriteAppend = RemoteWriteAppend & Readonly<{
  metadataForTypes: readonly MetricMetadata[];
}>;

type RemoteWriteNHCBLayout = Readonly<{
  seriesLabels: readonly Label[];
  metricName: string;
  bounds: readonly number[];
}>;

export type RemoteWriteNHCBConversionState = Map<string, RemoteWriteNHCBLayout>;

function outgoingLabels(
  source: readonly Label[],
  externalLabels: Readonly<Record<string, string>>,
  config: RemoteWriteConfig,
): readonly Label[] | undefined {
  const labels = new Map(source.map(({ name, value }) => [name, value]));
  for (const [name, value] of Object.entries(externalLabels)) {
    if (!labels.has(name) || labels.get(name) === '') {labels.set(name, value);}
  }
  return applyRelabelConfigs(
    normalizeLabels([...labels].map(([name, value]) => ({ name, value }))),
    config.writeRelabelConfigs,
  );
}

function bucketSeriesLabels(layout: RemoteWriteNHCBLayout, bound: number): readonly Label[] {
  return withLabels(layout.seriesLabels, [
    { name: '__name__', value: layout.metricName + '_bucket' },
    { name: 'le', value: formatOpenMetricsFloat(bound) },
  ], { overwrite: true });
}

function namedSeriesLabels(layout: RemoteWriteNHCBLayout, suffix: 'count' | 'sum'): readonly Label[] {
  return withLabels(layout.seriesLabels, [
    { name: '__name__', value: layout.metricName + '_' + suffix },
  ], { overwrite: true });
}

function generatedFloatSample(
  labels: readonly Label[],
  timestamp: number,
  value: number,
  startTimestamp?: number,
  stale = false,
): Sample {
  return createSample({
    labels,
    timestamp,
    value,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    ...(stale ? { stale: true } : {}),
  });
}

function staleClassicSeries(layout: RemoteWriteNHCBLayout, timestamp: number, startTimestamp?: number): Sample[] {
  const staleValue = Number.NaN;
  return [
    ...[...layout.bounds, Infinity].map((bound) => generatedFloatSample(
      bucketSeriesLabels(layout, bound),
      timestamp,
      staleValue,
      startTimestamp,
      true,
    )),
    generatedFloatSample(namedSeriesLabels(layout, 'count'), timestamp, staleValue, startTimestamp, true),
    generatedFloatSample(namedSeriesLabels(layout, 'sum'), timestamp, staleValue, startTimestamp, true),
  ];
}

function appendAll<T>(target: T[], values: readonly T[]): void {
  for (const value of values) {target.push(value);}
}

function staleRemovedBuckets(
  previous: RemoteWriteNHCBLayout,
  currentBounds: readonly number[],
  timestamp: number,
): Sample[] {
  return previous.bounds.filter((bound) => !currentBounds.includes(bound)).map((bound) => generatedFloatSample(
    bucketSeriesLabels(previous, bound),
    timestamp,
    Number.NaN,
    undefined,
    true,
  ));
}

function sameNHCBounds(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((bound, index) => bound === right[index]);
}

function classicBucketCounts(sample: NativeHistogramSample): readonly number[] {
  const length = sample.histogram.customValues.length + 1;
  if (sample.histogram.representation === 'integer') {
    const counts = Array.from({ length }, () => 0n);
    for (const bucket of nativeHistogramBuckets(sample.histogram)) {
      counts[bucket.index] = counts[bucket.index]! + (bucket.count as bigint);
    }
    let cumulative = 0n;
    const cumulativeCounts = counts.map((count) => Number(cumulative += count));
    cumulativeCounts[cumulativeCounts.length - 1] = Number(sample.histogram.count);
    return Object.freeze(cumulativeCounts);
  }

  const counts = Array.from({ length }, () => 0);
  for (const bucket of nativeHistogramBuckets(sample.histogram)) {
    counts[bucket.index] = counts[bucket.index]! + (bucket.count as number);
  }
  let cumulative = 0;
  const cumulativeCounts = counts.map((count) => (cumulative += count));
  cumulativeCounts[cumulativeCounts.length - 1] = sample.histogram.count;
  return Object.freeze(cumulativeCounts);
}

function convertNHCB(sample: NativeHistogramSample, layout: RemoteWriteNHCBLayout): Sample[] {
  const values = classicBucketCounts(sample);
  const samples = layout.bounds.map((bound, index) => generatedFloatSample(
    bucketSeriesLabels(layout, bound),
    sample.timestamp,
    values[index]!,
    sample.startTimestamp,
  ));
  samples.push(generatedFloatSample(
    bucketSeriesLabels(layout, Infinity),
    sample.timestamp,
    values[layout.bounds.length]!,
    sample.startTimestamp,
  ));
  samples.push(generatedFloatSample(
    namedSeriesLabels(layout, 'count'),
    sample.timestamp,
    typeof sample.histogram.count === 'bigint' ? Number(sample.histogram.count) : sample.histogram.count,
    sample.startTimestamp,
  ));
  samples.push(generatedFloatSample(namedSeriesLabels(layout, 'sum'), sample.timestamp, sample.histogram.sum, sample.startTimestamp));
  return samples;
}

function transformSample(
  sample: Sample,
  config: RemoteWriteConfig,
  externalLabels: Readonly<Record<string, string>>,
  conversionState: RemoteWriteNHCBConversionState,
  samples: Sample[],
  originalToOutgoingNames: Map<string, string | undefined>,
): void {
  const labels = outgoingLabels(sample.labels, externalLabels, config);
  const name = labels && getLabel(labels, '__name__');
  if (!labels || !name) {return;}
  const originalName = getLabel(sample.labels, '__name__') ?? '';
  const sourceKey = labelsFingerprint(sample.labels);
  const previousLayout = conversionState.get(sourceKey);
  const isNHCB = isNativeHistogramSample(sample) && sample.histogram.schema === CUSTOM_BUCKET_SCHEMA;
  if (config.convertNHCBToClassic === true && isNHCB) {
    const layout: RemoteWriteNHCBLayout = Object.freeze({
      seriesLabels: labels,
      metricName: name,
      bounds: Object.freeze([...sample.histogram.customValues]),
    });
    originalToOutgoingNames.set(originalName, name);
    if (sample.stale) {
      appendAll(samples, staleClassicSeries(layout, sample.timestamp, sample.startTimestamp));
      if (previousLayout && !sameNHCBounds(previousLayout.bounds, layout.bounds)) {
        appendAll(samples, staleRemovedBuckets(previousLayout, layout.bounds, sample.timestamp));
      }
      conversionState.delete(sourceKey);
      return;
    }
    appendAll(samples, convertNHCB(sample, layout));
    if (previousLayout && !sameNHCBounds(previousLayout.bounds, layout.bounds)) {
      appendAll(samples, staleRemovedBuckets(previousLayout, layout.bounds, sample.timestamp));
    }
    conversionState.set(sourceKey, layout);
    return;
  }
  if (config.convertNHCBToClassic === true && previousLayout) {
    appendAll(samples, staleClassicSeries(previousLayout, sample.timestamp));
    conversionState.delete(sourceKey);
    if (sample.stale) {return;}
  }
  if (isNativeHistogramSample(sample) && !config.sendNativeHistograms) {return;}
  originalToOutgoingNames.set(originalName, name);
  samples.push(Object.freeze({ ...sample, labels }));
}

function transformExemplars(
  exemplars: readonly Exemplar[],
  config: RemoteWriteConfig,
  externalLabels: Readonly<Record<string, string>>,
  conversionState: RemoteWriteNHCBConversionState,
): Exemplar[] {
  const transformed: Exemplar[] = [];
  if (!config.sendExemplars) {return transformed;}
  for (const exemplar of exemplars) {
    const seriesLabels = outgoingLabels(exemplar.seriesLabels, externalLabels, config);
    if (!seriesLabels || !getLabel(seriesLabels, '__name__')) {continue;}
    const layout = config.convertNHCBToClassic === true
      ? conversionState.get(labelsFingerprint(exemplar.seriesLabels))
      : undefined;
    const bound = layout?.bounds.find((candidate) => exemplar.value <= candidate) ?? Infinity;
    transformed.push(Object.freeze({
      ...exemplar,
      seriesLabels: layout ? bucketSeriesLabels(layout, bound) : seriesLabels,
    }));
  }
  return transformed;
}

function transformMetadataEntries(
  entries: readonly MetricMetadata[],
  originalToOutgoingNames: ReadonlyMap<string, string | undefined>,
  externalLabels: Readonly<Record<string, string>>,
  config: RemoteWriteConfig,
): readonly MetricMetadata[] {
  const transformedMetadata = new Map<string, MetricMetadata>();
  for (const entry of entries) {
    const targetName = originalToOutgoingNames.has(entry.metricFamilyName)
      ? originalToOutgoingNames.get(entry.metricFamilyName)
      : (() => {
        const labels = outgoingLabels([{ name: '__name__', value: entry.metricFamilyName }], externalLabels, config);
        return labels && getLabel(labels, '__name__');
      })();
    if (!targetName) {continue;}
    const transformed = Object.freeze({ ...entry, metricFamilyName: targetName });
    transformedMetadata.set(JSON.stringify([targetName, entry.type, entry.help, entry.unit]), transformed);
  }
  return Object.freeze([...transformedMetadata.values()]);
}

function metadataForOutgoingSamples(
  samples: readonly Readonly<{ labels: readonly Label[] }>[],
  metadataCatalog: readonly MetricMetadata[] | ReadonlyMap<string, readonly MetricMetadata[]>,
): readonly MetricMetadata[] {
  const metadataByFamily = isMetadataCatalogMap(metadataCatalog) ? metadataCatalog : metadataIndex(metadataCatalog);
  const candidatesBySampleName = new Map<string, readonly MetricMetadata[]>();
  const relevantMetadata = new Map<string, MetricMetadata>();
  for (const sample of samples) {
    const metricName = getLabel(sample.labels, '__name__');
    if (!metricName) {continue;}
    let candidates = candidatesBySampleName.get(metricName);
    if (!candidates) {
      candidates = metadataCandidatesForSample(metadataByFamily, metricName);
      candidatesBySampleName.set(metricName, candidates);
    }
    for (const entry of candidates) {
      relevantMetadata.set(JSON.stringify([entry.metricFamilyName, entry.type, entry.help, entry.unit]), entry);
    }
  }
  return Object.freeze([...relevantMetadata.values()]);
}

export function transformAppend(
  append: RemoteWriteAppend,
  config: RemoteWriteConfig,
  externalLabels: Readonly<Record<string, string>>,
  conversionState: RemoteWriteNHCBConversionState,
  metadataCatalog: readonly MetricMetadata[] | ReadonlyMap<string, readonly MetricMetadata[]> = append.metadata,
): TransformedRemoteWriteAppend {
  const samples: Sample[] = [];
  const originalToOutgoingNames = new Map<string, string | undefined>();
  for (const sample of append.samples) {
    transformSample(sample, config, externalLabels, conversionState, samples, originalToOutgoingNames);
  }
  const exemplars = transformExemplars(append.exemplars, config, externalLabels, conversionState);
  const transformMetadata = (entries: readonly MetricMetadata[]) =>
    transformMetadataEntries(entries, originalToOutgoingNames, externalLabels, config);
  const metadata = config.sendMetadata ? transformMetadata(append.metadata) : Object.freeze([]);
  const metadataForTypes =
    config.protobufMessage === 'io.prometheus.write.v2.Request'
    ? transformMetadata(metadataForOutgoingSamples([
        ...append.samples,
        ...append.exemplars.map(({ seriesLabels }) => ({
          labels: seriesLabels,
        })),
      ], metadataCatalog))
    : metadata;
  return Object.freeze({
    samples: Object.freeze(samples),
    exemplars: Object.freeze(exemplars),
    metadata,
    metadataForTypes,
  });
}

export function* iterateRemoteWriteRequests(
  append: RemoteWriteAppend,
  config: RemoteWriteConfig,
  externalLabels: Readonly<Record<string, string>>,
  enableTypeAndUnitLabels = false,
  conversionState: RemoteWriteNHCBConversionState = new Map(),
  onDroppedExemplars?: (count: number) => void,
  onDroppedSamples?: (count: number) => void,
  metadataCatalog?: readonly MetricMetadata[] | ReadonlyMap<string, readonly MetricMetadata[]>,
  maxShards = config.queueConfig.maxShards ?? 1,
): Generator<EncodedRemoteWriteRequest, void, undefined> {
  if (!Number.isSafeInteger(maxShards) || maxShards < 1 || maxShards > 256) {
    throw new RangeError('Remote write max_shards must be an integer between 1 and 256');
  }
  const transformed = transformAppend(append, config, externalLabels, conversionState, metadataCatalog);
  if (maxShards <= 1) {
    yield* iterateRemoteWriteChunks(
      transformed,
      config,
      enableTypeAndUnitLabels,
      onDroppedExemplars,
      onDroppedSamples,
    );
    return;
  }
  const shardGroups = new Map<number, { samples: Sample[]; exemplars: Exemplar[] }>();
  const shardByLabels = new Set(config.queueConfig.shardByLabels ?? []);
  const shardForLabels = (labels: readonly Label[]): number => {
    const selectedLabels = shardByLabels.size === 0
      ? []
      : labels.filter((label) => shardByLabels.has(label.name));
    const fingerprint = labelsFingerprint(selectedLabels.length > 0 ? selectedLabels : labels);
    let hash = 2_166_136_261;
    for (let index = 0; index < fingerprint.length; index += 1) {
      hash = Math.imul(hash ^ fingerprint.charCodeAt(index), 16_777_619);
    }
    return (hash >>> 0) % maxShards;
  };
  for (const sample of transformed.samples) {
    const shard = shardForLabels(sample.labels);
    const group = shardGroups.get(shard) ?? { samples: [], exemplars: [] };
    group.samples.push(sample);
    shardGroups.set(shard, group);
  }
  for (const exemplar of transformed.exemplars) {
    const shard = shardForLabels(exemplar.seriesLabels);
    const group = shardGroups.get(shard) ?? { samples: [], exemplars: [] };
    group.exemplars.push(exemplar);
    shardGroups.set(shard, group);
  }
  if (shardGroups.size === 0 && transformed.metadata.length > 0) {
    shardGroups.set(0, { samples: [], exemplars: [] });
  }
  const metadataShard = shardGroups.size === 0
    ? 0
    : Math.min(...shardGroups.keys());
  for (const [shard, group] of [...shardGroups].sort(([left], [right]) => left - right)) {
    const shardAppend = Object.freeze({
      ...transformed,
      samples: Object.freeze(group.samples),
      exemplars: Object.freeze(group.exemplars),
      metadata: shard === metadataShard
        || config.protobufMessage === 'io.prometheus.write.v2.Request'
        ? transformed.metadata : Object.freeze([]),
    });
    for (const request of iterateRemoteWriteChunks(
      shardAppend,
      config,
      enableTypeAndUnitLabels,
      onDroppedExemplars,
      onDroppedSamples,
    )) {
      yield Object.freeze({ ...request, shard });
    }
  }
}

export function encodeRemoteWriteRequests(
  append: RemoteWriteAppend,
  config: RemoteWriteConfig,
  externalLabels: Readonly<Record<string, string>>,
  enableTypeAndUnitLabels = false,
  conversionState: RemoteWriteNHCBConversionState = new Map(),
  onDroppedExemplars?: (count: number) => void,
  onDroppedSamples?: (count: number) => void,
): readonly EncodedRemoteWriteRequest[] {
  return Object.freeze([
    ...iterateRemoteWriteRequests(
      append, config, externalLabels, enableTypeAndUnitLabels, conversionState, onDroppedExemplars, onDroppedSamples,
    ),
  ]);
}
