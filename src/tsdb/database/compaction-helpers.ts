import { createHash } from 'node:crypto';
import { type Label } from '../../model/labels.js';
import { type Sample } from '../../model/sample.js';
import { type HeadSampleStore } from '../head-sample-store.js';
import { type PrometheusBlock } from '../prometheus-block.js';
import { sampleKey } from './bounded-set.js';
import { AGENT_WAL_BUCKET_DURATION_MS, MAX_PROMETHEUS_BLOCK_DURATION_MS, PROMETHEUS_BLOCK_RANGE_COUNT, PROMETHEUS_BLOCK_RANGE_FACTOR } from './early.js';

export type CompactionSampleKey = bigint | string;

export const compactionSampleTimestampBits = 54n;

export const compactionSampleTimestampOffset = BigInt(Number.MAX_SAFE_INTEGER);

export function seriesTimestampKey(seriesId: number, timestamp: number): bigint {
  const timestampBits = BigInt(timestamp) + compactionSampleTimestampOffset;
  return (BigInt(seriesId) << compactionSampleTimestampBits) | timestampBits;
}

export function compactionSampleKey(sample: Sample, store: HeadSampleStore): CompactionSampleKey {
  const seriesId = store.seriesIdForLabels(sample.labels);
  return seriesId === undefined
    ? `labels:${sampleKey(sample)}`
    : seriesTimestampKey(seriesId, sample.timestamp);
}

export function agentSampleFingerprint(sample: Sample): string {
  const serialized = JSON.stringify(sample, (_key, value: unknown) => {
    if (typeof value === 'bigint') {return { bigint: value.toString() };}
    if (Object.is(value, -0)) {return { number: '-0' };}
    if (typeof value === 'number' && !Number.isFinite(value)) {return { number: String(value) };}
    return value;
  });
  return createHash('sha256').update(serialized).digest('hex');
}

export function withSharedSeriesLabels(sample: Sample, labels: readonly Label[]): Sample {
  return sample.labels === labels ? sample : Object.freeze({ ...sample, labels });
}

export function agentBucketStart(timestamp: number): number {
  return Math.floor(timestamp / AGENT_WAL_BUCKET_DURATION_MS) * AGENT_WAL_BUCKET_DURATION_MS;
}

export function blockTimeRange(timestamp: number, duration: number): Readonly<{ minTime: number; maxTime: number }> | undefined {
  if (timestamp > Number.MAX_SAFE_INTEGER - duration || timestamp < Number.MIN_SAFE_INTEGER + duration) {
    const time = BigInt(timestamp);
    const blockDuration = BigInt(duration);
    let blockIndex = time / blockDuration;
    if (time < 0n && time % blockDuration !== 0n) {blockIndex -= 1n;}
    const minTime = blockIndex * blockDuration;
    const maxTime = minTime + blockDuration;
    const minimumSafeTime = BigInt(Number.MIN_SAFE_INTEGER);
    const maximumSafeTime = BigInt(Number.MAX_SAFE_INTEGER);
    if (minTime < minimumSafeTime || maxTime > maximumSafeTime) {return undefined;}
    return Object.freeze({ minTime: Number(minTime), maxTime: Number(maxTime) });
  }
  const minTime = Math.floor(timestamp / duration) * duration;
  const maxTime = minTime + duration;
  if (!Number.isSafeInteger(minTime) || !Number.isSafeInteger(maxTime) || timestamp < minTime || timestamp >= maxTime) {
    return undefined;
  }
  return Object.freeze({ minTime, maxTime });
}

export function maxBlockDurationForRetention(blockDurationMs: number, retentionDurationMs: number): number {
  return retentionDurationMs === 0
    ? MAX_PROMETHEUS_BLOCK_DURATION_MS
    : Math.max(blockDurationMs, Math.min(MAX_PROMETHEUS_BLOCK_DURATION_MS, Math.floor(retentionDurationMs / 10)));
}

export function prometheusBlockRanges(blockDurationMs: number, maxBlockDurationMs: number): readonly number[] {
  const ranges = [blockDurationMs];
  for (let index = 1; index < PROMETHEUS_BLOCK_RANGE_COUNT; index += 1) {
    const previous = ranges.at(-1)!;
    if (previous > Math.floor(maxBlockDurationMs / PROMETHEUS_BLOCK_RANGE_FACTOR)) {break;}
    ranges.push(previous * PROMETHEUS_BLOCK_RANGE_FACTOR);
  }
  return Object.freeze(ranges);
}

export function isBlockAlignedToBase(block: PrometheusBlock, duration: number): boolean {
  const blockDuration = block.meta.maxTime - block.meta.minTime;
  const aligned = blockDuration > 0
    && blockDuration % duration === 0
    && block.meta.minTime % duration === 0
    && block.meta.maxTime % duration === 0;
  return aligned && (blockDuration === duration || block.meta.compaction.level > 1);
}

export function isSingleAlignedBlock(block: PrometheusBlock, duration: number): boolean {
  return block.meta.maxTime - block.meta.minTime === duration
    && block.meta.minTime % duration === 0
    && block.meta.maxTime % duration === 0;
}

export function addBlockWindowsToRewrite(
  block: PrometheusBlock,
  windows: Set<number>,
  duration: number,
  onWindowAdded?: (minTime: number) => void,
): void {
  const firstRange = blockTimeRange(block.meta.minTime, duration);
  const lastRange = blockTimeRange(block.meta.maxTime - 1, duration);
  if (!firstRange || !lastRange) {return;}
  for (let minTime = firstRange.minTime; minTime <= lastRange.minTime;) {
    if (!windows.has(minTime)) {
      windows.add(minTime);
      onWindowAdded?.(minTime);
    }
    const nextMinTime = minTime + duration;
    if (!Number.isSafeInteger(nextMinTime) || nextMinTime <= minTime) {break;}
    minTime = nextMinTime;
  }
}

export function blockHasRewriteWindow(block: PrometheusBlock, windows: ReadonlySet<number>, duration: number): boolean {
  if (windows.size === 0) {return false;}
  const firstRange = blockTimeRange(block.meta.minTime, duration);
  const lastRange = blockTimeRange(block.meta.maxTime - 1, duration);
  if (!firstRange || !lastRange) {return false;}
  for (let minTime = firstRange.minTime; minTime <= lastRange.minTime;) {
    if (windows.has(minTime)) {return true;}
    const nextMinTime = minTime + duration;
    if (!Number.isSafeInteger(nextMinTime) || nextMinTime <= minTime) {break;}
    minTime = nextMinTime;
  }
  return false;
}

export type PrometheusBlockIntervalEntry = Readonly<{ block: PrometheusBlock; order: number }>;
