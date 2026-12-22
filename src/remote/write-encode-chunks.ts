import type { RemoteWriteConfig } from '../config/index.js';
import { getLabel, labelsFingerprint } from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import type { MetricMetadata } from '../model/metadata.js';
import type { Sample } from '../model/sample.js';
import {
  metadataForOutgoingSeries,
  metadataIndex,
  metadataForSeriesName,
  matchingMetadataForOutgoingSeries,
  nativeHistogramMetadataTypes,
} from './write-encode-metadata.js';
import { encodeV1, encodeV2 } from './write-encode-protobuf.js';
import type { EncodedRemoteWriteRequest, RemoteWriteAppend, TransformedRemoteWriteAppend } from './write-encode.js';

type ExemplarGroups = Readonly<{
  bySeries: ReadonlyMap<string, readonly Exemplar[]>;
  detached: readonly Exemplar[];
}>;

function withTimeRange(encoded: EncodedRemoteWriteRequest, chunk: RemoteWriteAppend): EncodedRemoteWriteRequest {
  let minTimestamp: number | undefined;
  let maxTimestamp: number | undefined;
  const observe = (timestamp: number): void => {
    minTimestamp = minTimestamp === undefined ? timestamp : Math.min(minTimestamp, timestamp);
    maxTimestamp = maxTimestamp === undefined ? timestamp : Math.max(maxTimestamp, timestamp);
  };
  for (const sample of chunk.samples) {observe(sample.timestamp);}
  for (const exemplar of chunk.exemplars) {observe(exemplar.timestamp);}
  if (minTimestamp === undefined || maxTimestamp === undefined) {return encoded;}
  return Object.freeze({ ...encoded, minTimestamp, maxTimestamp });
}

function sampleRequiresStartTimestamp(
  sample: Sample,
  metadataByName: ReadonlyMap<string, readonly MetricMetadata[]>,
  metadataBySeriesName: Map<string, readonly MetricMetadata[]>,
  enableTypeAndUnitLabels: boolean,
): boolean {
  const metricName = getLabel(sample.labels, '__name__');
  const histogramTypes = nativeHistogramMetadataTypes([sample]);
  const metadata = metadataForOutgoingSeries(
    matchingMetadataForOutgoingSeries(
      metadataForSeriesName(metricName, metadataByName, metadataBySeriesName),
      sample.labels,
      enableTypeAndUnitLabels,
      histogramTypes,
    ),
    sample.labels,
    metricName,
    enableTypeAndUnitLabels,
    true,
    histogramTypes,
  );
  return metadata?.type === 'counter'
    || metadata?.type === 'histogram'
    || (metadata?.type === 'summary' && /_(?:sum|count)$/u.test(metricName ?? ''));
}

function samplesWithRequiredStartTimestamps(
  transformed: TransformedRemoteWriteAppend,
  config: RemoteWriteConfig,
  metadataByName: ReadonlyMap<string, readonly MetricMetadata[]>,
  metadataBySeriesName: Map<string, readonly MetricMetadata[]>,
  enableTypeAndUnitLabels: boolean,
  onDroppedSamples: ((count: number) => void) | undefined,
): readonly Sample[] {
  const statelessStatefulTimestampMode = config.protobufMessage === 'io.prometheus.write.v2.Request'
    && config.mode === 'stateless-st';
  if (!statelessStatefulTimestampMode) {return transformed.samples;}
  const retained: Sample[] = [];
  let droppedCount = 0;
  for (const sample of transformed.samples) {
    const missingTimestamp = sample.startTimestamp === undefined || sample.startTimestamp === 0;
    if (!sample.stale && missingTimestamp
      && sampleRequiresStartTimestamp(sample, metadataByName, metadataBySeriesName, enableTypeAndUnitLabels)) {
      droppedCount += 1;
      continue;
    }
    retained.push(sample);
  }
  if (droppedCount > 0) {onDroppedSamples?.(droppedCount);}
  return retained;
}

function groupExemplars(
  exemplars: readonly Exemplar[],
  sampleSeries: ReadonlySet<string>,
  statelessV2: boolean,
  onDroppedExemplars: ((count: number) => void) | undefined,
): ExemplarGroups {
  const bySeries = new Map<string, Exemplar[]>();
  const detached: Exemplar[] = [];
  let droppedCount = 0;
  for (const exemplar of exemplars) {
    const key = labelsFingerprint(exemplar.seriesLabels);
    if (!sampleSeries.has(key)) {
      if (statelessV2) {droppedCount += 1;}
      else {detached.push(exemplar);}
      continue;
    }
    const seriesExemplars = bySeries.get(key) ?? [];
    seriesExemplars.push(exemplar);
    bySeries.set(key, seriesExemplars);
  }
  if (droppedCount > 0) {onDroppedExemplars?.(droppedCount);}
  return { bySeries, detached };
}

function buildRemoteWriteChunks(
  samples: readonly Sample[],
  exemplarGroups: ExemplarGroups,
  maximum: number,
  metadata: readonly MetricMetadata[],
  config: RemoteWriteConfig,
): readonly RemoteWriteAppend[] {
  const chunks: RemoteWriteAppend[] = [];
  let chunkSamples: Sample[] = [];
  let chunkExemplars: Exemplar[] = [];
  let chunkItemCount = 0;
  const flushChunk = (): void => {
    if (chunkSamples.length === 0 && chunkExemplars.length === 0) {return;}
    chunks.push(Object.freeze({
      samples: Object.freeze(chunkSamples),
      exemplars: Object.freeze(chunkExemplars),
      metadata: Object.freeze([]),
    }));
    chunkSamples = [];
    chunkExemplars = [];
    chunkItemCount = 0;
  };
  const assignedExemplarSeries = new Set<string>();
  for (const sample of samples) {
    const key = labelsFingerprint(sample.labels);
    const seriesExemplars = assignedExemplarSeries.has(key) ? [] : exemplarGroups.bySeries.get(key) ?? [];
    const itemCount = 1 + seriesExemplars.length;
    if (chunkItemCount > 0 && chunkItemCount + itemCount > maximum) {flushChunk();}
    chunkSamples.push(sample);
    for (const exemplar of seriesExemplars) {chunkExemplars.push(exemplar);}
    chunkItemCount += itemCount;
    assignedExemplarSeries.add(key);
    if (chunkItemCount >= maximum) {flushChunk();}
  }
  for (const exemplar of exemplarGroups.detached) {
    if (chunkItemCount >= maximum) {flushChunk();}
    chunkExemplars.push(exemplar);
    chunkItemCount += 1;
    if (chunkItemCount >= maximum) {flushChunk();}
  }
  flushChunk();
  if (chunks.length === 0 && metadata.length > 0 && config.protobufMessage === 'prometheus.WriteRequest') {
    chunks.push(Object.freeze({
      samples: Object.freeze([]),
      exemplars: Object.freeze([]),
      metadata,
    }));
  }
  return chunks;
}

function encodeChunk(
  chunkIndex: number,
  request: RemoteWriteAppend,
  transformed: TransformedRemoteWriteAppend,
  config: RemoteWriteConfig,
  enableTypeAndUnitLabels: boolean,
  metadataByName: ReadonlyMap<string, readonly MetricMetadata[]>,
  metadataBySeriesName: Map<string, readonly MetricMetadata[]>,
): EncodedRemoteWriteRequest {
  const chunk: RemoteWriteAppend = Object.freeze({
    samples: request.samples,
    exemplars: request.exemplars,
    metadata: config.protobufMessage === 'io.prometheus.write.v2.Request'
      || chunkIndex === 0 || config.mode !== 'none'
        ? transformed.metadata : Object.freeze([]),
  });
  const encoded = config.protobufMessage === 'prometheus.WriteRequest'
    ? encodeV1(chunk)
    : encodeV2(chunk, config.mode !== 'none', enableTypeAndUnitLabels, metadataByName, metadataBySeriesName);
  return withTimeRange(encoded, chunk);
}

export function* iterateRemoteWriteChunks(
  transformed: TransformedRemoteWriteAppend,
  config: RemoteWriteConfig,
  enableTypeAndUnitLabels: boolean,
  onDroppedExemplars?: (count: number) => void,
  onDroppedSamples?: (count: number) => void,
): Generator<EncodedRemoteWriteRequest, void, undefined> {
  const statelessV2 = config.protobufMessage === 'io.prometheus.write.v2.Request' && config.mode !== 'none';
  const metadataByName = config.protobufMessage === 'io.prometheus.write.v2.Request'
    ? metadataIndex(transformed.metadataForTypes)
    : new Map<string, readonly MetricMetadata[]>();
  const metadataBySeriesName = new Map<string, readonly MetricMetadata[]>();
  const samples = samplesWithRequiredStartTimestamps(
    transformed,
    config,
    metadataByName,
    metadataBySeriesName,
    enableTypeAndUnitLabels,
    onDroppedSamples,
  );
  const sampleSeries = new Set(samples.map((sample) => labelsFingerprint(sample.labels)));
  const exemplarGroups = groupExemplars(transformed.exemplars, sampleSeries, statelessV2, onDroppedExemplars);
  const chunks = buildRemoteWriteChunks(
    samples,
    exemplarGroups,
    config.queueConfig.maxSamplesPerSend,
    transformed.metadata,
    config,
  );
  for (const [index, request] of chunks.entries()) {
    yield encodeChunk(index, request, transformed, config, enableTypeAndUnitLabels, metadataByName, metadataBySeriesName);
  }
}
