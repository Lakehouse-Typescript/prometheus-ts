import { readdir, stat } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { join } from 'node:path';
import { type LabelMatcher } from '../../model/labels.js';
import { type Exemplar } from '../../model/exemplar.js';
import { createNativeHistogramSample } from '../../model/histogram.js';
import { type MetricMetadata, type MetricMetadataSource } from '../../model/metadata.js';
import { createSample, isNativeHistogramSample, type Sample } from '../../model/sample.js';
import type { QueryExecutionContext } from '../../storage/interfaces.js';
import type { WalReplayStatus } from '../wal-replay-status.js';
import { sortCooperatively } from '../../util/sort.js';

export type TimeSeriesDatabaseOptions = Readonly<{
  directory: string;
  blockDirectory?: string;
  blockDurationMs?: number;
  maxBlockDurationMs?: number;
  retentionDurationMs?: number;
  retentionSizeBytes?: number;
  outOfOrderTimeWindowMs?: number;
  maxFutureTimeMs?: number;
  maxExemplars?: number;
  storeStartTimestamps?: boolean;
  enableCreatedTimestampZeroIngestion?: boolean;
  agentMode?: boolean;
  agentRetentionMinTimeMs?: number;
  walReplayStatus?: WalReplayStatus;
  enableMemorySnapshotOnShutdown?: boolean;
}>;

export type TimeSeriesDatabaseRuntimeOptions = Readonly<{
  outOfOrderTimeWindowMs: number;
  retentionDurationMs: number;
  retentionSizeBytes?: number;
  maxExemplars: number;
}>;

export type DeleteSeriesOptions = Readonly<{
  matchers: readonly (readonly LabelMatcher[])[];
  start: number;
  end: number;
}>;

export type DeletionRecord = DeleteSeriesOptions &
  Readonly<{ seriesKey?: string }>;

export type DeletionMatcherRange = Readonly<{ start: number; end: number }>;

export type DeletionMatcherGroup = {
  matchers: readonly LabelMatcher[];
  seriesKey?: string;
  ranges: DeletionMatcherRange[];
};

export function withoutStartTimestamp(sample: Sample): Sample {
  const common = {
    labels: sample.labels,
    timestamp: sample.timestamp,
    ...(sample.stale ? { stale: true as const } : {}),
  };
  return isNativeHistogramSample(sample)
    ? createNativeHistogramSample({ ...common, histogram: sample.histogram })
    : createSample({ ...common, value: sample.value });
}

export function zeroSampleAtStart(sample: Sample, timestamp: number, storeStartTimestamp: boolean): Sample {
  const common = {
    labels: sample.labels,
    timestamp,
    ...(storeStartTimestamp ? { startTimestamp: timestamp } : {}),
  };
  if (!isNativeHistogramSample(sample)) {
    return createSample({ ...common, value: 0 });
  }
  const histogram = sample.histogram;
  const zeroHistogram = histogram.representation === 'integer'
    ? {
      ...histogram,
      count: 0n,
      sum: 0,
      zeroCount: 0n,
      negativeDeltas: histogram.negativeDeltas.map(() => 0n),
      positiveDeltas: histogram.positiveDeltas.map(() => 0n),
      counterResetHint: 'unknown' as const,
    }
    : {
      ...histogram,
      count: 0,
      sum: 0,
      zeroCount: 0,
      negativeCounts: histogram.negativeCounts.map(() => 0),
      positiveCounts: histogram.positiveCounts.map(() => 0),
      counterResetHint: 'unknown' as const,
    };
  return createNativeHistogramSample({ ...common, histogram: zeroHistogram });
}

export async function directoryByteSize(directory: string): Promise<bigint> {
  const entries = await readdir(directory, { withFileTypes: true });
  let size = 0n;
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {size += await directoryByteSize(path);}
    else if (entry.isFile()) {size += (await stat(path, { bigint: true })).size;}
  }
  return size;
}

export type DatabaseStats = Readonly<{
  series: number;
  samples: number;
  headSeries: number;
  headSamples: number;
  blockCount: number;
  blockSamples: number;
  blockBytes: number;
  blockIndexPackedChunkMetadataBytes: number;
  blockIndexSymbolTableBytes: number;
  blockSeriesFingerprintBackingBytes: number;
  exemplarCount: number;
  blockDurationMs: number;
  retentionDurationMs: number;
  retentionSizeBytes: number;
  sizeRetentionsTotal: number;
  headStartTime: number | undefined;
  headEndTime: number | undefined;
  startTime: number | undefined;
  endTime: number | undefined;
  walPath: string;
}>;

export type DatabaseCompactionMetrics = Readonly<{
  triggered: number;
  failed: number;
  inProgress: number;
  durationSecondsSum: number;
  durationCount: number;
  durationBuckets: readonly Readonly<{ upperBoundSeconds: number; count: number }>[];
}>;

export type DatabaseTsdbStatistic = Readonly<{ name: string; value: number }>;

export type DatabaseTsdbStatus = Readonly<{
  headStats: Readonly<{
    numSeries: number;
    numLabelPairs: number;
    chunkCount: number;
    minTime: number;
    maxTime: number;
  }>;
  seriesCountByMetricName: readonly DatabaseTsdbStatistic[];
  labelValueCountByLabelName: readonly DatabaseTsdbStatistic[];
  memoryInBytesByLabelName: readonly DatabaseTsdbStatistic[];
  seriesCountByLabelValuePair: readonly DatabaseTsdbStatistic[];
}>;

export const tsdbStatusCacheTtlMs = 30_000;

export const tsdbStatusDefaultLimit = 10;

export const tsdbStatusMaximumLimit = 10_000;

export function rankTsdbStatistics(
  counts: ReadonlyMap<string, number>,
  names?: ReadonlyMap<string, string>,
): readonly DatabaseTsdbStatistic[] {
  return Object.freeze([...counts]
    .map(([key, value]) => Object.freeze({ name: names?.get(key) ?? key, value }))
    .sort((left, right) => right.value - left.value
      || (left.name < right.name ? -1 : Number(left.name > right.name)))
    .slice(0, tsdbStatusMaximumLimit));
}

export async function rankTsdbStatisticsAsync(
  counts: ReadonlyMap<string, number>,
  names: ReadonlyMap<string, string> | undefined,
  context?: QueryExecutionContext,
): Promise<readonly DatabaseTsdbStatistic[]> {
  const statistics: DatabaseTsdbStatistic[] = [];
  let processed = 0;
  for (const [key, value] of counts) {
    statistics.push(Object.freeze({ name: names?.get(key) ?? key, value }));
    processed += 1;
    if (processed % 4_096 === 0) {
      context?.checkTimeout();
      await yieldToEventLoop();
      context?.checkTimeout();
    }
  }
  await sortCooperatively(statistics, (left, right) => right.value - left.value
    || (left.name < right.name ? -1 : Number(left.name > right.name)), context?.checkTimeout);
  return Object.freeze(statistics.slice(0, tsdbStatusMaximumLimit));
}

export function limitTsdbStatus(status: DatabaseTsdbStatus, limit: number): DatabaseTsdbStatus {
  return Object.freeze({
    headStats: status.headStats,
    seriesCountByMetricName: Object.freeze(status.seriesCountByMetricName.slice(0, limit)),
    labelValueCountByLabelName: Object.freeze(status.labelValueCountByLabelName.slice(0, limit)),
    memoryInBytesByLabelName: Object.freeze(status.memoryInBytesByLabelName.slice(0, limit)),
    seriesCountByLabelValuePair: Object.freeze(status.seriesCountByLabelValuePair.slice(0, limit)),
  });
}

export type MetricMetadataQuery = Readonly<{
  metricNames?: readonly string[];
  limit?: number;
  limitPerMetric?: number;
  source?: MetricMetadataSource | 'all';
}>;

export type DatabaseAppendEvent = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
}>;

export type DatabaseAppendListener = (event: DatabaseAppendEvent) => void | Promise<void>;

export class OutOfOrderSampleError extends Error {
  constructor(readonly sample: Sample, readonly newestTimestamp: number) {
    super(`Out-of-order sample at ${sample.timestamp}; newest timestamp is ${newestTimestamp}`);
    this.name = 'OutOfOrderSampleError';
  }
}

export class FutureSampleError extends Error {
  constructor(
    readonly sample: Sample, readonly latestAllowedTimestamp: number,
  ) {
    super(`Sample timestamp ${sample.timestamp} exceeds the allowed future ` +
      `timestamp ${latestAllowedTimestamp}`);
    this.name = 'FutureSampleError';
  }
}

export class DuplicateSampleError extends Error {
  constructor(readonly sample: Sample) {
    super(`Different sample already exists at timestamp ${sample.timestamp}`);
    this.name = 'DuplicateSampleError';
  }
}

export function lowerBound(samples: readonly Sample[], timestamp: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (samples[middle]!.timestamp < timestamp) {low = middle + 1;}
    else {high = middle;}
  }
  return low;
}
