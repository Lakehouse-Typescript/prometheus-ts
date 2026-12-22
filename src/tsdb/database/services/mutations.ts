import type { DatabaseMutationsContext } from '../runtime.js';
import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { readPrometheusBlockIndex, writeStoredPrometheusBlock, type PrometheusBlock } from '../../prometheus-block.js';
import { type TimeSeriesDatabaseRuntimeOptions, type DeleteSeriesOptions, directoryByteSize } from '../options.js';
import { maxBlockDurationForRetention, agentBucketStart } from '../compaction-helpers.js';
import { syncTree, syncDirectory } from '../locking.js';
import { compactionDurationBoundsSeconds } from '../early.js';
import { scopeDeletionRecords } from '../deletion-scope.js';

export class DatabaseMutationsService {
  constructor(private readonly runtime: DatabaseMutationsContext) {}
async reconfigure(options: TimeSeriesDatabaseRuntimeOptions): Promise<void> {
    const { outOfOrderTimeWindowMs, retentionDurationMs, maxExemplars } = options;
    const retentionSizeBytes = options.retentionSizeBytes ?? this.runtime.state.retentionSizeBytes;
    if (!Number.isSafeInteger(outOfOrderTimeWindowMs) || outOfOrderTimeWindowMs < 0) {
      throw new RangeError('outOfOrderTimeWindowMs must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(retentionDurationMs) || retentionDurationMs < 0) {
      throw new RangeError('retentionDurationMs must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(retentionSizeBytes) || retentionSizeBytes < 0) {
      throw new RangeError('retentionSizeBytes must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(maxExemplars) || maxExemplars < 0) {
      throw new RangeError('maxExemplars must be a non-negative safe integer');
    }
    if (this.runtime.state.closed) {throw new Error('TSDB is closed');}

    await this.runtime.headState.enqueueBlockOperationWithAppendGate(async () => {
      const retentionChanged = retentionDurationMs !== this.runtime.state.retentionDurationMs
        || retentionSizeBytes !== this.runtime.state.retentionSizeBytes;
      if (maxExemplars !== this.runtime.state.maxExemplars) {
        const orderedExemplars = this.runtime.headRead.exemplarValues();
        this.runtime.state.exemplars = maxExemplars === 0
          ? []
          : orderedExemplars.slice(-maxExemplars);
        this.runtime.state.exemplarCursor = 0;
        this.runtime.state.maxExemplars = maxExemplars;
        this.runtime.state.exemplarCheckpointNeeded = true;
      }
      this.runtime.state.outOfOrderTimeWindowMs = outOfOrderTimeWindowMs;
      this.runtime.state.retentionDurationMs = retentionDurationMs;
      if (this.runtime.state.automaticMaxBlockDuration) {
        this.runtime.state.maxBlockDurationMs = maxBlockDurationForRetention(this.runtime.state.blockDurationMs, retentionDurationMs);
      }
      this.runtime.state.retentionSizeBytes = retentionSizeBytes;
      if (retentionChanged) {this.runtime.state.maintenanceNeeded = true;}
    });
  }

deleteSeries(options: DeleteSeriesOptions): Promise<void> {
    if (this.runtime.state.closed) {return Promise.reject(new Error('TSDB is closed'));}
    if (this.runtime.state.agentMode) {return Promise.reject(new Error('Series deletion is unavailable in Agent mode'));}
    if (!Number.isSafeInteger(options.start) || !Number.isSafeInteger(options.end) || options.start > options.end) {
      return Promise.reject(new RangeError('Delete range must contain safe integer timestamps with start <= end'));
    }
    if (options.matchers.length === 0 || options.matchers.some((matchers) => matchers.length === 0)) {
      return Promise.reject(new TypeError('At least one non-empty series matcher set is required'));
    }
    const deletion = Object.freeze({
      start: options.start,
      end: options.end,
      matchers: Object.freeze(options.matchers.map((matchers) => Object.freeze(matchers.map((matcher) => Object.freeze({ ...matcher }))))),
    });
    return this.runtime.headState.enqueueBlockOperationWithAppendGate(async () => {
      const scoped = await scopeDeletionRecords(
        [deletion], this.runtime.state.walSamples,
        this.runtime.state.blocks, this.runtime.state.blockIndexes,
      );
      if (scoped.length === 0) {return;}
      const nextDeletions = [...this.runtime.state.deletions, ...scoped];
      try {
        await this.runtime.storageState.writeDeletionJournal(nextDeletions);
      } catch (error) {
        this.runtime.state.deletions = await this.runtime.storageState.readDeletionJournal().catch(() => this.runtime.state.deletions);
        const retainedWalSamples = await this.runtime.headState.snapshotWalSamples(
          this.runtime.state.walSamples,
          this.runtime.state.walSamples.length,
          (sample) => !this.runtime.storageState.isDeleted(sample),
        );
        this.runtime.state.exemplars = this.runtime.headRead.exemplarValues().filter((exemplar) => !this.runtime.storageState.isDeletedExemplar(exemplar));
        this.runtime.state.exemplarCursor = 0;
        this.runtime.state.walCheckpointNeeded = true;
        this.runtime.state.exemplarCheckpointNeeded = true;
        this.runtime.state.maintenanceNeeded = true;
        await this.runtime.headState.rebuildFrom(this.runtime.state.blocks, retainedWalSamples, true);
        this.runtime.storageState.refreshLatestTimestamp();
        throw error;
      }
      this.runtime.state.deletions = nextDeletions;
      this.runtime.state.maintenanceNeeded = true;
      const retainedWalSamples = await this.runtime.headState.snapshotWalSamples(
        this.runtime.state.walSamples,
        this.runtime.state.walSamples.length,
        (sample) => !this.runtime.storageState.isDeleted(sample),
      );
      const retainedExemplars = this.runtime.headRead.exemplarValues().filter((exemplar) => !this.runtime.storageState.isDeletedExemplar(exemplar));
      this.runtime.state.exemplars = [...retainedExemplars];
      this.runtime.state.exemplarCursor = 0;
      this.runtime.state.exemplarCheckpointNeeded = true;
      await this.runtime.headState.rebuildFrom(this.runtime.state.blocks, retainedWalSamples, true);
      this.runtime.storageState.refreshLatestTimestamp();
      this.runtime.state.walCheckpointNeeded = true;
      await this.runtime.state.wal.replace(retainedWalSamples, retainedExemplars, this.runtime.headRead.allMetricMetadataRecords());
      this.runtime.state.walCheckpointNeeded = false;
      this.runtime.state.exemplarCheckpointNeeded = false;
    });
  }

async cleanTombstones(): Promise<void> {
    await this.compact(0, { includeSeries: false });
  }

snapshot(options: Readonly<{ skipHead?: boolean }> = {}): Promise<Readonly<{ name: string }>> {
    if (this.runtime.state.closed) {return Promise.reject(new Error('TSDB is closed'));}
    return this.runtime.headState.enqueueBlockOperationWithAppendGate(async () => {
      const snapshotName = `${new Date().toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '')}-${randomBytes(8).toString('hex')}`;
      const snapshotsDirectory = join(this.runtime.state.storageDirectory, 'snapshots');
      const snapshotDirectory = join(snapshotsDirectory, snapshotName);
      const temporarySnapshotDirectory = join(snapshotsDirectory, `.tmp-${snapshotName}`);
      await mkdir(snapshotsDirectory, { recursive: true });
      await mkdir(temporarySnapshotDirectory);
      try {
        let entries: Dirent[];
        try {
          entries = await readdir(this.runtime.state.blockDirectory, { withFileTypes: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
          entries = [];
        }
        const blocks = entries.filter((entry) => entry.isDirectory() && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(entry.name));
        const snapshotBlocksDirectory = join(temporarySnapshotDirectory, 'blocks');
        await mkdir(snapshotBlocksDirectory);
        for (const block of blocks) {
          await cp(join(this.runtime.state.blockDirectory, block.name), join(snapshotBlocksDirectory, block.name), {
            recursive: true,
            errorOnExist: true,
            force: false,
          });
        }
        try {
          await cp(join(this.runtime.state.storageDirectory, 'deletions.json'), join(temporarySnapshotDirectory, 'deletions.json'), {
            errorOnExist: true,
            force: false,
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
        }
        if (!options.skipHead) {
          const walDirectory = join(temporarySnapshotDirectory, 'wal');
          await cp(this.runtime.state.wal.filename, walDirectory, { recursive: true, errorOnExist: true, force: false });
        }
        await syncTree(temporarySnapshotDirectory);
        await rename(temporarySnapshotDirectory, snapshotDirectory);
        await syncDirectory(snapshotsDirectory);
        return Object.freeze({ name: snapshotName });
      } catch (error) {
        await rm(temporarySnapshotDirectory, { recursive: true, force: true });
        throw error;
      }
    });
  }

exportBlock(parentDirectory = this.runtime.state.blockDirectory): Promise<PrometheusBlock> {
    if (this.runtime.state.closed) {return Promise.reject(new Error('TSDB is closed'));}
    if (this.runtime.state.agentMode) {return Promise.reject(new Error('Block export is unavailable in Agent mode'));}
    return this.runtime.headState.enqueueBlockOperationWithAppendGate(async () => {
      const block = await writeStoredPrometheusBlock(parentDirectory, this.runtime.rangeQuery.selectSeries([]));
      const blockSize = await directoryByteSize(block.directory);
      this.runtime.state.blockSizeBytesByUlid.set(block.meta.ulid, blockSize);
      if (resolve(parentDirectory) === resolve(this.runtime.state.blockDirectory)) {
        this.runtime.state.blockIndexes.set(block.meta.ulid, await readPrometheusBlockIndex(block.directory, { lazySeries: true }));
        await this.runtime.storageState.setBlocks([...this.runtime.state.blocks, block]);
        this.runtime.state.maintenanceNeeded = true;
      }
      return block;
    });
  }

/**
   * Compacts stored data and returns the active blocks it created. Full series
   * data is included by default; set `includeSeries` to false when only block
   * metadata is needed.
   */
compact(
    lowestRemoteWriteTimestamp = 0,
    options: Readonly<{ includeSeries?: boolean }> = {},
  ): Promise<readonly PrometheusBlock[]> {
    if (this.runtime.state.closed) {return Promise.reject(new Error('TSDB is closed'));}
    const includeSeries = options.includeSeries ?? true;
    if (!this.runtime.state.agentMode) {
      return this.runtime.headState.enqueueBlockOperation(async () => {
        const baseCompactionNeeded = this.runtime.state.maintenanceNeeded
          || this.runtime.state.exemplarCheckpointNeeded
          || this.runtime.state.walCheckpointNeeded;
        const result = await this.measureCompaction(async () => {
          const baseBlocks = await this.runtime.compactBlocks.compactBlocks(includeSeries);
          const largerBlocks = await this.runtime.compactLarger.compactLargerBlocks(includeSeries);
          return Object.freeze({ baseBlocks, largerBlocks });
        }, ({ largerBlocks }) => baseCompactionNeeded || largerBlocks.length > 0);
        const activeBlockUlids = new Set(this.runtime.state.blocks.map((block) => block.meta.ulid));
        return Object.freeze([...result.baseBlocks, ...result.largerBlocks]
          .filter((block) => activeBlockUlids.has(block.meta.ulid)));
      });
    }
    return this.runtime.headState.enqueueBlockOperationWithAppendGate(async () => {
      await this.measureCompaction(
        () => this.compactAgentWAL(lowestRemoteWriteTimestamp),
        (didWork) => didWork,
      );
      return Object.freeze([]);
    });
  }

async measureCompaction<T>(
    operation: () => Promise<T>,
    didWork: (result: T) => boolean = () => true,
  ): Promise<T> {
    this.runtime.state.compactionsInProgress += 1;
    const startedAt = performance.now();
    let recordDuration = false;
    try {
      const result = await operation();
      recordDuration = didWork(result);
      if (recordDuration) {this.runtime.state.compactionsTriggeredTotal += 1;}
      return result;
    } catch (error) {
      this.runtime.state.compactionsFailedTotal += 1;
      recordDuration = true;
      this.runtime.state.compactionsTriggeredTotal += 1;
      throw error;
    } finally {
      if (recordDuration) {
        const durationSeconds = Math.max(0, (performance.now() - startedAt) / 1_000);
        this.runtime.state.compactionDurationSecondsSum += durationSeconds;
        this.runtime.state.compactionDurationCount += 1;
        for (let index = 0; index < compactionDurationBoundsSeconds.length; index += 1) {
          if (durationSeconds <= compactionDurationBoundsSeconds[index]!) {
            this.runtime.state.compactionDurationBucketCounts[index] = this.runtime.state.compactionDurationBucketCounts[index]! + 1;
          }
        }
      }
      this.runtime.state.compactionsInProgress -= 1;
    }
  }

async compactAgentWAL(lowestRemoteWriteTimestamp: number): Promise<boolean> {
    if (!Number.isSafeInteger(lowestRemoteWriteTimestamp)) {
      throw new RangeError('Remote write timestamp must be a safe integer');
    }
    const now = Date.now();
    const minimumAgeCutoff = Math.max(0, now - this.runtime.state.agentRetentionMinTimeMs);
    const acknowledgedCutoff = Math.max(0, lowestRemoteWriteTimestamp - this.runtime.state.agentRetentionMinTimeMs);
    const maximumAgeCutoff = Math.max(0, now - this.runtime.state.retentionDurationMs);
    const cutoff = Math.min(Math.max(acknowledgedCutoff, maximumAgeCutoff), minimumAgeCutoff);
    const removedBuckets = await this.runtime.state.wal.truncateBefore(cutoff);
    if (removedBuckets.length === 0) {return false;}

    const removed = new Set(removedBuckets);
    let processedWorkUnits = 0;
    const shouldYield = (): boolean => {
      processedWorkUnits += 1;
      return processedWorkUnits % 4_096 === 0;
    };
    for (const bucketStart of removedBuckets) {
      const stats = this.runtime.state.agentBucketStats.get(bucketStart)!;
      this.runtime.state.agentSampleCount = Math.max(0, this.runtime.state.agentSampleCount - stats.samples);
      this.runtime.state.agentBucketStats.delete(bucketStart);
      if (shouldYield()) {await yieldToEventLoop();}
    }
    this.runtime.state.sampleCount = this.runtime.state.agentSampleCount;
    for (const [key, series] of this.runtime.state.series) {
      if (shouldYield()) {await yieldToEventLoop();}
      const latest = series.agentLatestSample;
      if (!latest || !removed.has(agentBucketStart(latest.timestamp))) {continue;}
      this.runtime.state.series.delete(key);
      this.runtime.state.agentSampleHashesBySeries.delete(key);
      for (const { name, value } of series.labels) {
        const values = this.runtime.state.labelIndex.get(name);
        const keys = values?.get(value);
        keys?.delete(key);
        if (keys?.size === 0) {values?.delete(value);}
        if (values?.size === 0) {this.runtime.state.labelIndex.delete(name);}
      }
    }
    this.runtime.state.exemplars = this.runtime.headRead.exemplarValues().filter((exemplar) => !removed.has(agentBucketStart(exemplar.timestamp)));
    this.runtime.state.exemplarCursor = 0;
    this.runtime.state.agentMinTimestamp = undefined;
    this.runtime.state.agentMaxTimestamp = undefined;
    for (const stats of this.runtime.state.agentBucketStats.values()) {
      if (shouldYield()) {await yieldToEventLoop();}
      if (this.runtime.state.agentMinTimestamp === undefined || stats.minTime < this.runtime.state.agentMinTimestamp) {
        this.runtime.state.agentMinTimestamp = stats.minTime;
      }
      if (this.runtime.state.agentMaxTimestamp === undefined || stats.maxTime > this.runtime.state.agentMaxTimestamp) {
        this.runtime.state.agentMaxTimestamp = stats.maxTime;
      }
    }
    this.runtime.state.latestTimestamp = this.runtime.state.agentMaxTimestamp;
    this.runtime.stats.invalidateTsdbStatus();
    return true;
  }
}
