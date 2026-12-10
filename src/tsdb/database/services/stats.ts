import type { DatabaseStatsContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { QueryExecutionContext } from '../../../storage/interfaces.js';
import { prometheusBlockIndexDecodedSeriesCache, prometheusBlockIndexDecodedSymbolCache, prometheusBlockIndexPackedChunkMetadataBytes, prometheusBlockIndexSymbolTableBytes, prometheusBlockIndexTimeRange, type PrometheusBlockMeta, type PrometheusBlock, type PrometheusBlockIndex } from '../../prometheus-block.js';
import { type DatabaseStats, type DatabaseCompactionMetrics } from '../options.js';
import { compactionDurationBoundsSeconds, type HeadSeries } from '../early.js';
import type { BlockSeriesFingerprintIndex } from '../../block-series-fingerprint-index.js';

type AsyncHeadStats = {
  seriesCount: number;
  headSamples: number;
  headStartTime: number | undefined;
  headEndTime: number | undefined;
  startTime: number | undefined;
  endTime: number | undefined;
};

type AsyncBlockStats = AsyncHeadStats & {
  blockSamples: number;
  blockBytes: bigint;
  blockIndexPackedChunkMetadataBytes: number;
  blockIndexSymbolTableBytes: number;
};

type StatsBlockSnapshot = Readonly<{
  block: PrometheusBlock;
  index: PrometheusBlockIndex | undefined;
  size: bigint | undefined;
}>;

export class DatabaseStatsService {
  constructor(private readonly runtime: DatabaseStatsContext) {}
stats(): DatabaseStats {
    if (this.runtime.state.agentMode) {
      return Object.freeze({
        series: this.runtime.state.series.size,
        samples: this.runtime.state.agentSampleCount,
        headSeries: this.runtime.state.series.size,
        headSamples: this.runtime.state.agentSampleCount,
        blockCount: 0,
        blockSamples: 0,
        blockBytes: 0,
        blockIndexPackedChunkMetadataBytes: 0,
        blockIndexSymbolTableBytes: 0,
        blockSeriesFingerprintBackingBytes: this.runtime.state.blockSeriesFingerprints.backingBytes,
        exemplarCount: this.runtime.state.exemplars.length,
        blockDurationMs: this.runtime.state.blockDurationMs,
        retentionDurationMs: this.runtime.state.retentionDurationMs,
        retentionSizeBytes: 0,
        sizeRetentionsTotal: 0,
        headStartTime: this.runtime.state.agentMinTimestamp,
        headEndTime: this.runtime.state.agentMaxTimestamp,
        startTime: this.runtime.state.agentMinTimestamp,
        endTime: this.runtime.state.agentMaxTimestamp,
        walPath: this.runtime.state.wal.filename,
      });
    }
    let startTime: number | undefined;
    let endTime: number | undefined;
    let headStartTime: number | undefined;
    let headEndTime: number | undefined;
    let headSamples = 0;
    let blockIndexPackedChunkMetadataBytes = 0;
    let blockIndexSymbolTableBytes = 0;
    let seriesCount = this.runtime.state.blockSeriesFingerprints.size;
    for (const series of this.runtime.state.series.values()) {
      if (!this.runtime.state.blockSeriesFingerprints.has(series.labels)) {seriesCount += 1;}
      const sampleCount = this.runtime.headState.headSeriesSampleCount(series);
      const first = sampleCount > 0 ? this.runtime.headState.headSeriesSampleAt(series, 0) : undefined;
      const last = sampleCount > 0 ? this.runtime.headState.headSeriesSampleAt(series, sampleCount - 1) : undefined;
      headSamples += sampleCount;
      if (first && (headStartTime === undefined || first.timestamp < headStartTime)) {
        headStartTime = first.timestamp;
      }
      if (last && (headEndTime === undefined || last.timestamp > headEndTime)) {
        headEndTime = last.timestamp;
      }
      if (first && (startTime === undefined || first.timestamp < startTime)) {startTime = first.timestamp;}
      if (last && (endTime === undefined || last.timestamp > endTime)) {endTime = last.timestamp;}
    }
    for (const block of this.runtime.state.blocks) {
      const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      blockIndexPackedChunkMetadataBytes += prometheusBlockIndexPackedChunkMetadataBytes(index);
      blockIndexSymbolTableBytes += prometheusBlockIndexSymbolTableBytes(index);
      const range = prometheusBlockIndexTimeRange(index);
      if (range.startTime !== undefined) {startTime = startTime === undefined
        ? range.startTime
        : Math.min(startTime, range.startTime);}
      if (range.endTime !== undefined) {endTime = endTime === undefined
        ? range.endTime
        : Math.max(endTime, range.endTime);}
    }
    return Object.freeze({
      series: seriesCount,
      samples: this.runtime.state.sampleCount,
      headSeries: this.runtime.state.series.size,
      headSamples,
      blockCount: this.runtime.state.blocks.length,
      blockSamples: this.runtime.state.blocks.reduce((total, block) => total + block.meta.stats.numSamples, 0),
      blockBytes: Number(this.runtime.state.blocks.reduce(
        (total, block) => total + this.runtime.state.blockSizeBytesByUlid.get(block.meta.ulid)!,
        0n,
      )),
      blockIndexPackedChunkMetadataBytes,
      blockIndexSymbolTableBytes,
      blockSeriesFingerprintBackingBytes: this.runtime.state.blockSeriesFingerprints.backingBytes,
      exemplarCount: this.runtime.state.exemplars.length,
      blockDurationMs: this.runtime.state.blockDurationMs,
      retentionDurationMs: this.runtime.state.retentionDurationMs,
      retentionSizeBytes: this.runtime.state.retentionSizeBytes,
      sizeRetentionsTotal: this.runtime.state.sizeRetentionsTotal,
      headStartTime,
      headEndTime,
      startTime,
      endTime,
      walPath: this.runtime.state.wal.filename,
    });
  }

headStorageBackingBytes(): Readonly<{ sampleStore: number; packedIndexes: number }> | undefined {
    if (this.runtime.state.agentMode) {return undefined;}
    return Object.freeze({
      sampleStore: this.runtime.state.walSamples.backingBytes,
      packedIndexes: this.runtime.state.headIndexPackedBackingBytes,
    });
  }

blockIndexDecodedSeriesCache(): Readonly<{ bytes: number; limitBytes: number }> {
    return prometheusBlockIndexDecodedSeriesCache();
  }

blockIndexDecodedSymbolCache(): Readonly<{ bytes: number; limitBytes: number }> {
    return prometheusBlockIndexDecodedSymbolCache();
  }

async statsAsync(context?: QueryExecutionContext): Promise<DatabaseStats> {
    context?.checkTimeout();
    if (this.runtime.state.agentMode) {return this.stats();}
    const headSeries = [...this.runtime.state.series];
    const blockSeriesFingerprints = this.runtime.state.blockSeriesFingerprints;
    const blocks = this.runtime.state.blocks.map((block) => ({
      block,
      index: this.runtime.state.blockIndexes.get(block.meta.ulid),
      size: this.runtime.state.blockSizeBytesByUlid.get(block.meta.ulid),
    }));
    const sampleCount = this.runtime.state.sampleCount;
    const retentionDurationMs = this.runtime.state.retentionDurationMs;
    const retentionSizeBytes = this.runtime.state.retentionSizeBytes;
    const sizeRetentionsTotal = this.runtime.state.sizeRetentionsTotal;
    const walPath = this.runtime.state.wal.filename;
    const exemplarCount = this.runtime.state.exemplars.length;
    const blockSeriesFingerprintBackingBytes = blockSeriesFingerprints.backingBytes;
    context?.checkTimeout();
    const head = await this.collectAsyncHeadStats(headSeries, blockSeriesFingerprints, context);
    const blockStats = await this.collectAsyncBlockStats(blocks, head, context);
    context?.checkTimeout(true);
    return Object.freeze({
      series: blockStats.seriesCount,
      samples: sampleCount,
      headSeries: headSeries.length,
      headSamples: blockStats.headSamples,
      blockCount: blocks.length,
      blockSamples: blockStats.blockSamples,
      blockBytes: Number(blockStats.blockBytes),
      blockIndexPackedChunkMetadataBytes: blockStats.blockIndexPackedChunkMetadataBytes,
      blockIndexSymbolTableBytes: blockStats.blockIndexSymbolTableBytes,
      blockSeriesFingerprintBackingBytes,
      exemplarCount,
      blockDurationMs: this.runtime.state.blockDurationMs,
      retentionDurationMs,
      retentionSizeBytes,
      sizeRetentionsTotal,
      headStartTime: blockStats.headStartTime,
      headEndTime: blockStats.headEndTime,
      startTime: blockStats.startTime,
      endTime: blockStats.endTime,
      walPath,
    });
  }

  async collectAsyncHeadStats(
    series: readonly (readonly [string, HeadSeries])[],
    fingerprints: BlockSeriesFingerprintIndex,
    context: QueryExecutionContext | undefined,
  ): Promise<AsyncHeadStats> {
    let processedSeries = 0;
    const stats: AsyncHeadStats = {
      seriesCount: fingerprints.size,
      headSamples: 0,
      headStartTime: undefined,
      headEndTime: undefined,
      startTime: undefined,
      endTime: undefined,
    };
    for (const [, item] of series) {
      context?.checkTimeout();
      this.addHeadSeriesStats(stats, item, fingerprints);
      processedSeries += 1;
      if (processedSeries % 4_096 === 0) {
        await yieldToEventLoop();
        context?.checkTimeout();
      }
    }
    return stats;
  }

  addHeadSeriesStats(
    stats: AsyncHeadStats,
    series: HeadSeries,
    fingerprints: BlockSeriesFingerprintIndex,
  ): void {
    if (!fingerprints.has(series.labels)) {stats.seriesCount += 1;}
    const sampleCount = this.runtime.headState.headSeriesSampleCount(series);
    const first = sampleCount > 0 ? this.runtime.headState.headSeriesSampleAt(series, 0) : undefined;
    const last = sampleCount > 0 ? this.runtime.headState.headSeriesSampleAt(series, sampleCount - 1) : undefined;
    stats.headSamples += sampleCount;
    if (first) {
      stats.headStartTime = this.minimumTime(stats.headStartTime, first.timestamp);
      stats.startTime = this.minimumTime(stats.startTime, first.timestamp);
    }
    if (last) {
      stats.headEndTime = this.maximumTime(stats.headEndTime, last.timestamp);
      stats.endTime = this.maximumTime(stats.endTime, last.timestamp);
    }
  }

  async collectAsyncBlockStats(
    blocks: readonly StatsBlockSnapshot[],
    head: AsyncHeadStats,
    context: QueryExecutionContext | undefined,
  ): Promise<AsyncBlockStats> {
    const stats: AsyncBlockStats = {
      ...head,
      blockSamples: 0,
      blockBytes: 0n,
      blockIndexPackedChunkMetadataBytes: 0,
      blockIndexSymbolTableBytes: 0,
    };
    for (const { block, index, size } of blocks) {
      context?.checkTimeout();
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      if (size === undefined) {throw new Error(`Missing byte size for TSDB block ${block.meta.ulid}`);}
      this.addBlockStats(stats, block, index, size);
    }
    return stats;
  }

  addBlockStats(stats: AsyncBlockStats, block: PrometheusBlock, index: PrometheusBlockIndex, size: bigint): void {
    stats.blockSamples += block.meta.stats.numSamples;
    stats.blockBytes += size;
    stats.blockIndexPackedChunkMetadataBytes += prometheusBlockIndexPackedChunkMetadataBytes(index);
    stats.blockIndexSymbolTableBytes += prometheusBlockIndexSymbolTableBytes(index);
    const range = prometheusBlockIndexTimeRange(index);
    if (range.startTime !== undefined) {stats.startTime = this.minimumTime(stats.startTime, range.startTime);}
    if (range.endTime !== undefined) {stats.endTime = this.maximumTime(stats.endTime, range.endTime);}
  }

  minimumTime(current: number | undefined, next: number): number {
    return current === undefined ? next : Math.min(current, next);
  }

  maximumTime(current: number | undefined, next: number): number {
    return current === undefined ? next : Math.max(current, next);
  }

compactionMetrics(): DatabaseCompactionMetrics {
    return Object.freeze({
      triggered: this.runtime.state.compactionsTriggeredTotal,
      failed: this.runtime.state.compactionsFailedTotal,
      inProgress: this.runtime.state.compactionsInProgress,
      durationSecondsSum: this.runtime.state.compactionDurationSecondsSum,
      durationCount: this.runtime.state.compactionDurationCount,
      durationBuckets: Object.freeze(compactionDurationBoundsSeconds.map((upperBoundSeconds, index) => Object.freeze({
        upperBoundSeconds,
        count: this.runtime.state.compactionDurationBucketCounts[index]!,
      }))),
    });
  }

invalidateTsdbStatus(): void {
    this.runtime.state.cachedTsdbStatus = undefined;
    this.runtime.state.tsdbStatusRevision += 1;
  }


blockMetadata(): readonly PrometheusBlockMeta[] {
    return Object.freeze([...this.runtime.state.blocks]
      .sort((left, right) => left.meta.minTime - right.meta.minTime || left.meta.ulid.localeCompare(right.meta.ulid))
      .map(({ meta }) => meta));
  }
}
