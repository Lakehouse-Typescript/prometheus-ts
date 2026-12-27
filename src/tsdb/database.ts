import { mkdir, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { samplesEqual, type Sample } from '../model/sample.js';
import type { Storage } from '../storage/interfaces.js';
import { WriteAheadLog } from './wal.js';
import { HeadSampleStore } from './head-sample-store.js';
import { type TimeSeriesDatabaseOptions } from './database/options.js';
import {
  DEFAULT_MAX_FUTURE_TIME_MS, latestAllowedTimestamp,
} from './database/future-time.js';
import { log } from '../util/logger.js';
import { DEFAULT_BLOCK_DURATION_MS, DEFAULT_RETENTION_DURATION_MS, DEFAULT_MAX_EXEMPLARS, type StorageLock, AGENT_WAL_BUCKET_DURATION_MS, type PersistedSampleLocation } from './database/early.js';
import { maxBlockDurationForRetention, type CompactionSampleKey, compactionSampleKey } from './database/compaction-helpers.js';
import { acquireStorageLock, releaseStorageLocks } from './database/locking.js';
import { headSampleStoreIndexes } from './database/bounded-set.js';
import { composeDatabaseRuntime } from './database/composition.js';
import type { DatabaseRuntime } from './database/runtime.js';
import { DatabaseState } from './database/state.js';
import { recoverPendingCompactionWalReplacement } from './database/services/storage-state.js';
import { scopeDeletionRecords } from './database/deletion-scope.js';

export { DEFAULT_BLOCK_DURATION_MS, DEFAULT_RETENTION_DURATION_MS, DEFAULT_MAX_EXEMPLARS, AGENT_WAL_BUCKET_DURATION_MS } from './database/early.js';
export {
  OutOfOrderSampleError, DuplicateSampleError, FutureSampleError,
} from './database/options.js';
export type { TimeSeriesDatabaseOptions, TimeSeriesDatabaseRuntimeOptions, DeleteSeriesOptions, DatabaseStats, DatabaseCompactionMetrics, DatabaseTsdbStatistic, DatabaseTsdbStatus, MetricMetadataQuery, DatabaseAppendEvent, DatabaseAppendListener } from './database/options.js';

type NormalizedOptions = Readonly<{
  outOfOrderTimeWindowMs: number;
  maxFutureTimeMs: number;
  blockDurationMs: number;
  maxBlockDurationMs: number;
  automaticMaxBlockDuration: boolean;
  retentionDurationMs: number;
  retentionSizeBytes: number;
  maxExemplars: number;
  agentMode: boolean;
  agentRetentionMinTimeMs: number;
}>;

type OpenedWal = Awaited<ReturnType<typeof WriteAheadLog.open>>;

function normalizeOptions(options: TimeSeriesDatabaseOptions): NormalizedOptions {
  const maxFutureTimeMs = options.maxFutureTimeMs ?? DEFAULT_MAX_FUTURE_TIME_MS;
  if (!Number.isSafeInteger(maxFutureTimeMs) || maxFutureTimeMs < 0) {
    throw new RangeError('maxFutureTimeMs must be a non-negative safe integer');
  }
  return Object.freeze({
    ...normalizeDurations(options),
    ...normalizeAgentOptions(options),
    ...normalizeCapacityOptions(options),
    maxFutureTimeMs,
  });
}

function normalizeDurations(options: TimeSeriesDatabaseOptions): Pick<NormalizedOptions,
'outOfOrderTimeWindowMs' | 'blockDurationMs' | 'maxBlockDurationMs' | 'automaticMaxBlockDuration' | 'retentionDurationMs'> {
  const outOfOrderTimeWindowMs = options.outOfOrderTimeWindowMs ?? 0;
  if (!Number.isSafeInteger(outOfOrderTimeWindowMs) || outOfOrderTimeWindowMs < 0) {
    throw new RangeError('outOfOrderTimeWindowMs must be a non-negative safe integer');
  }
  const blockDurationMs = options.blockDurationMs ?? DEFAULT_BLOCK_DURATION_MS;
  if (!Number.isSafeInteger(blockDurationMs) || blockDurationMs <= 0) {
    throw new RangeError('blockDurationMs must be a positive safe integer');
  }
  const retentionDurationMs = options.retentionDurationMs ?? DEFAULT_RETENTION_DURATION_MS;
  if (!Number.isSafeInteger(retentionDurationMs) || retentionDurationMs < 0) {
    throw new RangeError('retentionDurationMs must be a non-negative safe integer');
  }
  const automaticMaxBlockDuration = options.blockDurationMs === undefined && options.maxBlockDurationMs === undefined;
  if (options.maxBlockDurationMs !== undefined
    && (!Number.isSafeInteger(options.maxBlockDurationMs) || options.maxBlockDurationMs < blockDurationMs)) {
    throw new RangeError('maxBlockDurationMs must be a safe integer greater than or equal to blockDurationMs');
  }
  const maxBlockDurationMs = Math.max(blockDurationMs, options.maxBlockDurationMs
    ?? (automaticMaxBlockDuration
      ? maxBlockDurationForRetention(blockDurationMs, retentionDurationMs)
      : blockDurationMs));
  return { outOfOrderTimeWindowMs, blockDurationMs, maxBlockDurationMs, automaticMaxBlockDuration, retentionDurationMs };
}

function normalizeAgentOptions(options: TimeSeriesDatabaseOptions): Pick<NormalizedOptions, 'agentMode' | 'agentRetentionMinTimeMs'> {
  const agentMode = options.agentMode ?? false;
  const agentRetentionMinTimeMs = options.agentRetentionMinTimeMs ?? 5 * 60_000;
  if (!Number.isSafeInteger(agentRetentionMinTimeMs) || agentRetentionMinTimeMs < 0) {
    throw new RangeError('agentRetentionMinTimeMs must be a non-negative safe integer');
  }
  const retentionDurationMs = options.retentionDurationMs ?? DEFAULT_RETENTION_DURATION_MS;
  if (agentMode && (agentRetentionMinTimeMs <= 0 || retentionDurationMs < agentRetentionMinTimeMs)) {
    throw new RangeError('Agent maximum retention must be at least its positive minimum retention');
  }
  return { agentMode, agentRetentionMinTimeMs };
}

function normalizeCapacityOptions(options: TimeSeriesDatabaseOptions): Pick<NormalizedOptions, 'retentionSizeBytes' | 'maxExemplars'> {
  const retentionSizeBytes = options.retentionSizeBytes ?? 0;
  if (!Number.isSafeInteger(retentionSizeBytes) || retentionSizeBytes < 0) {
    throw new RangeError('retentionSizeBytes must be a non-negative safe integer');
  }
  const maxExemplars = options.maxExemplars ?? DEFAULT_MAX_EXEMPLARS;
  if (!Number.isSafeInteger(maxExemplars) || maxExemplars < 0) {
    throw new RangeError('maxExemplars must be a non-negative safe integer');
  }
  return { retentionSizeBytes, maxExemplars };
}

async function lockStorageDirectories(directory: string, blockDirectory: string): Promise<StorageLock[]> {
  await mkdir(directory, { recursive: true });
  const storageLocks: StorageLock[] = [];
  try {
    const storageRoot = await realpath(directory);
    storageLocks.push(await acquireStorageLock(storageRoot));
    await mkdir(blockDirectory, { recursive: true });
    const blockRoot = await realpath(blockDirectory);
    if (storageRoot !== blockRoot) {storageLocks.push(await acquireStorageLock(blockRoot));}
    return storageLocks;
  } catch (error) {
    const cleanupErrors = await releaseStorageLocks(storageLocks);
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'Unable to release TSDB locks after open failed');
    }
    throw error;
  }
}

async function containsBlocks(directory: string): Promise<boolean> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.some((entry) => entry.isDirectory() &&
      /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(entry.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return false;}
    throw error;
  }
}

async function resolveBlockDirectory(
  options: TimeSeriesDatabaseOptions,
): Promise<string> {
  if (options.blockDirectory !== undefined) {return options.blockDirectory;}
  const nested = join(options.directory, 'blocks');
  if (!(await containsBlocks(options.directory))) {return nested;}
  if (await containsBlocks(nested)) {
    throw new Error(
      'TSDB blocks exist in both the data directory and blocks/; ' +
        'select a blockDirectory explicitly',
    );
  }
  return options.directory;
}

function createWalOpenOptions(
  options: TimeSeriesDatabaseOptions,
  agentMode: boolean,
  replaySampleStore: HeadSampleStore | undefined,
  latest: number,
  rejected: { count: number },
): { bucketDurationMs?: number; memorySnapshotPath?: string; onReplaySample?: (sample: Sample) => void } {
  const result: { bucketDurationMs?: number; memorySnapshotPath?: string; onReplaySample?: (sample: Sample) => void } = {};
  if (agentMode) {result.bucketDurationMs = AGENT_WAL_BUCKET_DURATION_MS;}
  if (replaySampleStore) {
    if (options.enableMemorySnapshotOnShutdown) {result.memorySnapshotPath = join(options.directory, 'memory-snapshot.json');}
    result.onReplaySample = (sample) => {
      if (sample.timestamp > latest) {rejected.count += 1; return;}
      replaySampleStore.append(sample);
    };
  }
  return result;
}

async function openWalWithLocks(
  walPath: string,
  blockDirectory: string,
  options: TimeSeriesDatabaseOptions,
  storageLocks: readonly StorageLock[],
  walOptions: ReturnType<typeof createWalOpenOptions>,
): Promise<OpenedWal> {
  try {
    await recoverPendingCompactionWalReplacement(blockDirectory, walPath);
    return await WriteAheadLog.open(walPath, options.walReplayStatus, walOptions);
  } catch (error) {
    const cleanupErrors = await releaseStorageLocks(storageLocks);
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'Unable to release TSDB locks after WAL open failed');
    }
    throw error;
  }
}

async function cleanupOpenedResources(wal: WriteAheadLog, locks: readonly StorageLock[], error: unknown): Promise<never> {
  const cleanupErrors: unknown[] = [];
  try {
    await wal.close();
  } catch (closeError) {
    cleanupErrors.push(closeError);
  }
  try {
    cleanupErrors.push(...await releaseStorageLocks(locks));
  } catch (lockError) {
    cleanupErrors.push(lockError);
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError([error, ...cleanupErrors], 'Unable to release TSDB resources after open failed');
  }
  throw error;
}

export class TimeSeriesDatabase implements Storage {
  private constructor(private readonly runtime: DatabaseRuntime) {}

  static async open(options: TimeSeriesDatabaseOptions): Promise<TimeSeriesDatabase> {
    const normalized = normalizeOptions(options);
    const blockDirectory = await resolveBlockDirectory(options);
    const storageLocks = await lockStorageDirectories(options.directory, blockDirectory);
    const replaySampleStore = normalized.agentMode ? undefined : new HeadSampleStore();
    const latest = latestAllowedTimestamp(normalized.maxFutureTimeMs);
    const rejectedReplay = { count: 0 };
    const wal = await openWalWithLocks(
      join(options.directory, 'wal'),
      blockDirectory,
      options,
      storageLocks,
      createWalOpenOptions(
        options, normalized.agentMode, replaySampleStore,
        latest, rejectedReplay,
      ),
    );
    const { wal: openedWal, replay, replayExemplars, replayMetadata } = wal;
    const state = new DatabaseState(
      openedWal,
      options.directory,
      normalized.outOfOrderTimeWindowMs,
      normalized.maxFutureTimeMs,
      blockDirectory,
      normalized.blockDurationMs,
      normalized.maxBlockDurationMs,
      normalized.automaticMaxBlockDuration,
      normalized.retentionDurationMs,
      normalized.retentionSizeBytes,
      normalized.maxExemplars,
      options.storeStartTimestamps ?? false,
      options.enableCreatedTimestampZeroIngestion ?? false,
      normalized.agentMode,
      normalized.agentRetentionMinTimeMs,
      (options.enableMemorySnapshotOnShutdown ?? false) && !normalized.agentMode,
      storageLocks,
    );
    if (replaySampleStore) {state.walSamples = replaySampleStore;}
    const database = new TimeSeriesDatabase(composeDatabaseRuntime(state));
    try {
      const acceptedReplay = normalized.agentMode ? replay.filter((sample) => {
        if (sample.timestamp <= latest) {return true;}
        rejectedReplay.count += 1;
        return false;
      }) : replay;
      await database.restoreOpenState(
        acceptedReplay, replayExemplars, replayMetadata, replaySampleStore,
        normalized.agentMode,
      );
      if (rejectedReplay.count > 0) {
        log('warn', `Ignored ${rejectedReplay.count} WAL samples ` +
          'with timestamps too far in the future');
        if (replaySampleStore) {
          const retained = await database.runtime.headState.snapshotWalSamples(
            replaySampleStore, replaySampleStore.length,
            (sample) => !database.runtime.storageState.isDeleted(sample),
          );
          await openedWal.replace(
            retained, state.exemplars,
            database.runtime.headRead.allMetricMetadataRecords(),
          );
        }
      }
      return database;
    } catch (error) {
      return cleanupOpenedResources(openedWal, storageLocks, error);
    }
  }

  private async restoreOpenState(
    replay: readonly Sample[],
    replayExemplars: readonly import('../model/exemplar.js').Exemplar[],
    replayMetadata: readonly import('../model/metadata.js').StoredMetricMetadata[],
    replaySampleStore: HeadSampleStore | undefined,
    agentMode: boolean,
  ): Promise<void> {
    const state = this.runtime.state;
    state.deletions = await this.runtime.storageState.readDeletionJournal();
    if (!agentMode) {await this.runtime.storageState.loadBlocks();}
    if (state.deletions.some((deletion) => deletion.seriesKey === undefined)) {
      const legacy = state.deletions.filter(
        (deletion) => deletion.seriesKey === undefined,
      );
      const scoped = await scopeDeletionRecords(
        legacy, replaySampleStore ?? replay, state.blocks, state.blockIndexes,
      );
      state.deletions = [
        ...state.deletions.filter(
          (deletion) => deletion.seriesKey !== undefined,
        ),
        ...scoped,
      ];
      await this.runtime.storageState.writeDeletionJournal(state.deletions);
    }
    const replayed = await this.persistedReplaySamples(replaySampleStore, agentMode);
    await this.restoreReplaySamples(replay, replaySampleStore, replayed);
    state.exemplarCheckpointNeeded = this.runtime.headRead.addExemplars(replayExemplars);
    this.runtime.headRead.storeMetricMetadata(replayMetadata);
    const stats = this.runtime.stats.stats();
    state.latestTimestamp = stats.endTime;
    state.earliestTimestamp = stats.startTime;
    state.earliestTimestampValid = true;
    if (state.latestTimestamp !== undefined) {this.runtime.storageState.scheduleNextCompactionBoundary(state.latestTimestamp);}
  }

  private async persistedReplaySamples(
    replaySampleStore: HeadSampleStore | undefined,
    agentMode: boolean,
  ): Promise<ReadonlyMap<CompactionSampleKey, PersistedSampleLocation>> {
    if (agentMode) {return new Map();}
    const store = replaySampleStore!;
    return this.runtime.headRead.findPersistedHeadSamples(
      headSampleStoreIndexes(store.length),
      store,
      (timestamp, labels) => !this.runtime.storageState.isDeletedAt(timestamp, labels),
    );
  }

  private async restoreReplaySamples(
    replay: readonly Sample[],
    replaySampleStore: HeadSampleStore | undefined,
    replayed: ReadonlyMap<CompactionSampleKey, PersistedSampleLocation>,
  ): Promise<void> {
    let replaySampleIndex = 0;
    let conflictingSamples = 0;
    for (const sample of replaySampleStore ?? replay) {
      const sampleIndex = replaySampleIndex;
      replaySampleIndex += 1;
      if (this.runtime.storageState.isDeleted(sample)) {continue;}
      const persisted = replaySampleStore
        ? replayed.get(compactionSampleKey(sample, replaySampleStore))?.sample
        : undefined;
      if (persisted && !samplesEqual(persisted,
        sample)) {conflictingSamples += 1;}
      if (!persisted) {this.runtime.headInsert.insert(sample, undefined, replaySampleStore ? sampleIndex : undefined);}
    }
    if (conflictingSamples > 0) {
      log('warn', `Ignored ${conflictingSamples} WAL samples ` +
        'conflicting with blocks');
    }
  }

  /**
   * Holds appends until the callback finishes.
   * Do not await an append inside the callback.
   */
  withRemoteWriteReplay<T>(
    operation: (data: import('./database/options.js').DatabaseAppendEvent) => T,
  ): Promise<Awaited<T>> {
    return this.runtime.append.withRemoteWriteReplay(operation);
  }

  append(...args: Parameters<DatabaseRuntime['append']['append']>): ReturnType<DatabaseRuntime['append']['append']> {
    return this.runtime.append.append(...args);
  }

  appendWithExemplars(...args: Parameters<DatabaseRuntime['append']['appendWithExemplars']>): ReturnType<DatabaseRuntime['append']['appendWithExemplars']> {
    return this.runtime.append.appendWithExemplars(...args);
  }

  appendWithMetadata(...args: Parameters<DatabaseRuntime['append']['appendWithMetadata']>): ReturnType<DatabaseRuntime['append']['appendWithMetadata']> {
    return this.runtime.append.appendWithMetadata(...args);
  }

  appendWithData(...args: Parameters<DatabaseRuntime['append']['appendWithData']>): ReturnType<DatabaseRuntime['append']['appendWithData']> {
    return this.runtime.append.appendWithData(...args);
  }

  onAppend(...args: Parameters<DatabaseRuntime['append']['onAppend']>): ReturnType<DatabaseRuntime['append']['onAppend']> {
    return this.runtime.append.onAppend(...args);
  }

  metricMetadata(...args: Parameters<DatabaseRuntime['append']['metricMetadata']>): ReturnType<DatabaseRuntime['append']['metricMetadata']> {
    return this.runtime.append.metricMetadata(...args);
  }

  metricMetadataAsync(...args: Parameters<DatabaseRuntime['append']['metricMetadataAsync']>): ReturnType<DatabaseRuntime['append']['metricMetadataAsync']> {
    return this.runtime.append.metricMetadataAsync(...args);
  }

  remoteWriteReplayData(...args: Parameters<DatabaseRuntime['append']['remoteWriteReplayData']>): ReturnType<DatabaseRuntime['append']['remoteWriteReplayData']> {
    return this.runtime.append.remoteWriteReplayData(...args);
  }

  selectInstant(...args: Parameters<DatabaseRuntime['queryPreparation']['selectInstant']>): ReturnType<DatabaseRuntime['queryPreparation']['selectInstant']> {
    return this.runtime.queryPreparation.selectInstant(...args);
  }

  prepareQuery(...args: Parameters<DatabaseRuntime['queryPreparation']['prepareQuery']>): ReturnType<DatabaseRuntime['queryPreparation']['prepareQuery']> {
    return this.runtime.queryPreparation.prepareQuery(...args);
  }

  estimateQueryCost(...args: Parameters<DatabaseRuntime['queryPreparation']['estimateQueryCost']>): ReturnType<DatabaseRuntime['queryPreparation']['estimateQueryCost']> {
    return this.runtime.queryPreparation.estimateQueryCost(...args);
  }

  selectRange(...args: Parameters<DatabaseRuntime['rangeQuery']['selectRange']>): ReturnType<DatabaseRuntime['rangeQuery']['selectRange']> {
    return this.runtime.rangeQuery.selectRange(...args);
  }

  selectRawRange(...args: Parameters<DatabaseRuntime['rangeQuery']['selectRawRange']>): ReturnType<DatabaseRuntime['rangeQuery']['selectRawRange']> {
    return this.runtime.rangeQuery.selectRawRange(...args);
  }

  selectSeries(...args: Parameters<DatabaseRuntime['rangeQuery']['selectSeries']>): ReturnType<DatabaseRuntime['rangeQuery']['selectSeries']> {
    return this.runtime.rangeQuery.selectSeries(...args);
  }

  selectExemplars(...args: Parameters<DatabaseRuntime['rangeQuery']['selectExemplars']>): ReturnType<DatabaseRuntime['rangeQuery']['selectExemplars']> {
    return this.runtime.rangeQuery.selectExemplars(...args);
  }

  selectExemplarsAsync(...args: Parameters<DatabaseRuntime['rangeQuery']['selectExemplarsAsync']>): ReturnType<DatabaseRuntime['rangeQuery']['selectExemplarsAsync']> {
    return this.runtime.rangeQuery.selectExemplarsAsync(...args);
  }

  selectExemplarsForMatchersAsync(
    ...args: Parameters<
      DatabaseRuntime['rangeQuery']['selectExemplarsForMatchersAsync']
    >
  ) {
    return this.runtime.rangeQuery.selectExemplarsForMatchersAsync(...args);
  }

  selectSeriesLabels(...args: Parameters<DatabaseRuntime['rangeQuery']['selectSeriesLabels']>): ReturnType<DatabaseRuntime['rangeQuery']['selectSeriesLabels']> {
    return this.runtime.rangeQuery.selectSeriesLabels(...args);
  }

  labelNamesAsync(...args: Parameters<DatabaseRuntime['labelQuery']['labelNamesAsync']>): ReturnType<DatabaseRuntime['labelQuery']['labelNamesAsync']> {
    return this.runtime.labelQuery.labelNamesAsync(...args);
  }

  labelValuesAsync(...args: Parameters<DatabaseRuntime['labelQuery']['labelValuesAsync']>): ReturnType<DatabaseRuntime['labelQuery']['labelValuesAsync']> {
    return this.runtime.labelQuery.labelValuesAsync(...args);
  }

  labelNames(...args: Parameters<DatabaseRuntime['labelQuery']['labelNames']>): ReturnType<DatabaseRuntime['labelQuery']['labelNames']> {
    return this.runtime.labelQuery.labelNames(...args);
  }

  labelValues(...args: Parameters<DatabaseRuntime['labelQuery']['labelValues']>): ReturnType<DatabaseRuntime['labelQuery']['labelValues']> {
    return this.runtime.labelQuery.labelValues(...args);
  }

  searchLabelNames(...args: Parameters<DatabaseRuntime['labelQuery']['searchLabelNames']>): ReturnType<DatabaseRuntime['labelQuery']['searchLabelNames']> {
    return this.runtime.labelQuery.searchLabelNames(...args);
  }

  searchLabelValues(...args: Parameters<DatabaseRuntime['labelQuery']['searchLabelValues']>): ReturnType<DatabaseRuntime['labelQuery']['searchLabelValues']> {
    return this.runtime.labelQuery.searchLabelValues(...args);
  }

  iterateSearchLabelNames(...args: Parameters<DatabaseRuntime['labelQuery']['iterateSearchLabelNames']>): ReturnType<DatabaseRuntime['labelQuery']['iterateSearchLabelNames']> {
    return this.runtime.labelQuery.iterateSearchLabelNames(...args);
  }

  iterateSearchLabelValues(...args: Parameters<DatabaseRuntime['labelQuery']['iterateSearchLabelValues']>): ReturnType<DatabaseRuntime['labelQuery']['iterateSearchLabelValues']> {
    return this.runtime.labelQuery.iterateSearchLabelValues(...args);
  }

  stats(...args: Parameters<DatabaseRuntime['stats']['stats']>): ReturnType<DatabaseRuntime['stats']['stats']> {
    return this.runtime.stats.stats(...args);
  }

  startTime(): number | undefined {
    const state = this.runtime.state;
    if (!state.earliestTimestampValid) {
      state.earliestTimestamp = this.runtime.stats.stats().startTime;
      state.earliestTimestampValid = true;
    }
    return state.earliestTimestamp;
  }

  headStorageBackingBytes(...args: Parameters<DatabaseRuntime['stats']['headStorageBackingBytes']>): ReturnType<DatabaseRuntime['stats']['headStorageBackingBytes']> {
    return this.runtime.stats.headStorageBackingBytes(...args);
  }

  blockIndexDecodedSeriesCache(...args: Parameters<DatabaseRuntime['stats']['blockIndexDecodedSeriesCache']>): ReturnType<DatabaseRuntime['stats']['blockIndexDecodedSeriesCache']> {
    return this.runtime.stats.blockIndexDecodedSeriesCache(...args);
  }

  blockIndexDecodedSymbolCache(...args: Parameters<DatabaseRuntime['stats']['blockIndexDecodedSymbolCache']>): ReturnType<DatabaseRuntime['stats']['blockIndexDecodedSymbolCache']> {
    return this.runtime.stats.blockIndexDecodedSymbolCache(...args);
  }

  statsAsync(...args: Parameters<DatabaseRuntime['stats']['statsAsync']>): ReturnType<DatabaseRuntime['stats']['statsAsync']> {
    return this.runtime.stats.statsAsync(...args);
  }

  compactionMetrics(...args: Parameters<DatabaseRuntime['stats']['compactionMetrics']>): ReturnType<DatabaseRuntime['stats']['compactionMetrics']> {
    return this.runtime.stats.compactionMetrics(...args);
  }

  blockMetadata(...args: Parameters<DatabaseRuntime['stats']['blockMetadata']>): ReturnType<DatabaseRuntime['stats']['blockMetadata']> {
    return this.runtime.stats.blockMetadata(...args);
  }

  cardinalityStats(...args: Parameters<DatabaseRuntime['cardinalityStats']['cardinalityStats']>): ReturnType<DatabaseRuntime['cardinalityStats']['cardinalityStats']> {
    return this.runtime.cardinalityStats.cardinalityStats(...args);
  }

  cardinalityStatsAsync(...args: Parameters<DatabaseRuntime['cardinalityStats']['cardinalityStatsAsync']>): ReturnType<DatabaseRuntime['cardinalityStats']['cardinalityStatsAsync']> {
    return this.runtime.cardinalityStats.cardinalityStatsAsync(...args);
  }

  reconfigure(...args: Parameters<DatabaseRuntime['mutations']['reconfigure']>): ReturnType<DatabaseRuntime['mutations']['reconfigure']> {
    return this.runtime.mutations.reconfigure(...args);
  }

  deleteSeries(...args: Parameters<DatabaseRuntime['mutations']['deleteSeries']>): ReturnType<DatabaseRuntime['mutations']['deleteSeries']> {
    return this.runtime.mutations.deleteSeries(...args);
  }

  cleanTombstones(...args: Parameters<DatabaseRuntime['mutations']['cleanTombstones']>): ReturnType<DatabaseRuntime['mutations']['cleanTombstones']> {
    return this.runtime.mutations.cleanTombstones(...args);
  }

  snapshot(...args: Parameters<DatabaseRuntime['mutations']['snapshot']>): ReturnType<DatabaseRuntime['mutations']['snapshot']> {
    return this.runtime.mutations.snapshot(...args);
  }

  exportBlock(...args: Parameters<DatabaseRuntime['mutations']['exportBlock']>): ReturnType<DatabaseRuntime['mutations']['exportBlock']> {
    return this.runtime.mutations.exportBlock(...args);
  }

  compact(...args: Parameters<DatabaseRuntime['mutations']['compact']>): ReturnType<DatabaseRuntime['mutations']['compact']> {
    return this.runtime.mutations.compact(...args);
  }

  close(...args: Parameters<DatabaseRuntime['storageState']['close']>): ReturnType<DatabaseRuntime['storageState']['close']> {
    return this.runtime.storageState.close(...args);
  }
}
