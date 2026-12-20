import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { basename, dirname, join } from 'node:path';
import type { Exemplar } from '../model/exemplar.js';
import type { StoredMetricMetadata } from '../model/metadata.js';
import type { Sample } from '../model/sample.js';
import {
  readMemorySnapshot,
  type MemorySnapshotData,
} from './memory-snapshot.js';
import { sortByTimestamp } from './sample-sort.js';
import { log } from '../util/logger.js';
import { syncDirectory } from './prometheus-wal-metadata.js';
import { recoverCommittedPrometheusWalReplacement } from './prometheus-wal-repair.js';
import type { WalReplayStatus } from './wal-replay-status.js';
import {
  PrometheusWriteAheadLog,
  readPrometheusWriteAheadLog,
  recoverPrometheusWalDirectory,
  replacePrometheusWalDirectory,
} from './prometheus-wal.js';
import {
  bucketDirectoryName,
  hasNativeWal,
  parseBucketDirectoryName,
  readLegacyWriteAheadLog,
  type LegacyWalCorruption,
} from './wal.js';

export class WriteAheadLog {
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private operationQueue: Promise<void> = Promise.resolve();
  // Staging can run alongside writes. Commits join both queues.
  private stageQueue: Promise<void> = Promise.resolve();
  private readonly preparedReplacements = new Map<
    string,
    PrometheusWriteAheadLog
  >();

  private constructor(
    private readonly path: string,
    private core: PrometheusWriteAheadLog | undefined,
    private readonly bucketDurationMs?: number,
    private readonly bucketWals = new Map<number, PrometheusWriteAheadLog>(),
    private metadataWal?: PrometheusWriteAheadLog,
    private readonly memorySnapshotPath?: string,
  ) {}

  static async open(
    path: string,
    walReplayStatus?: WalReplayStatus,
    options: Readonly<{
      bucketDurationMs?: number;
      memorySnapshotPath?: string;
      onReplaySample?: (sample: Sample) => void;
    }> = {},
  ): Promise<{
    wal: WriteAheadLog;
    replay: readonly Sample[];
    replayExemplars: readonly Exemplar[];
    replayMetadata: readonly StoredMetricMetadata[];
  }> {
    if (options.bucketDurationMs !== undefined) {
      if (
        !Number.isSafeInteger(options.bucketDurationMs) ||
        options.bucketDurationMs <= 0
      ) {
        throw new RangeError(
          'bucketDurationMs must be a positive safe integer',
        );
      }
      if (options.onReplaySample) {
        throw new RangeError(
          'onReplaySample is unavailable for bucketed WAL replay',
        );
      }
      return this.openBucketed(path, options.bucketDurationMs, walReplayStatus);
    }
    const directory = basename(path) === '000000001' ? dirname(path) : path;
    await recoverPrometheusWalDirectory(directory);
    await mkdir(directory, { recursive: true });

    if (!(await hasNativeWal(directory))) {
      const legacyPath = join(directory, '000000001');
      let legacyExists = true;
      try {
        await stat(legacyPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        legacyExists = false;
      }
      if (legacyExists) {
        const corruptions: LegacyWalCorruption[] = [];
        const replay = await readLegacyWriteAheadLog(legacyPath, (corruption) =>
          corruptions.push(corruption),
        );
        const stage = join(
          dirname(directory),
          basename(directory) + '.stage-' + randomUUID(),
        );
        try {
          await mkdir(stage, { recursive: true });
          const staged = await PrometheusWriteAheadLog.open(stage);
          try {
            await staged.wal.append(
              replay.replay,
              replay.replayExemplars,
              replay.replayMetadata,
            );
          } finally {
            await staged.wal.close();
          }
          await replacePrometheusWalDirectory(directory, stage);
          if (corruptions.length > 0) {
            walReplayStatus?.recordCorruptionRecovery();
            const locations = corruptions
              .slice(0, 10)
              .map(
                ({ offset, complete }) =>
                  `${offset}${complete ? '' : ' (incomplete tail)'}`,
              );
            const remaining = corruptions.length - locations.length;
            log(
              'warn',
              'Recovered legacy WAL ' +
                `${JSON.stringify(legacyPath)}` +
                ' by skipping ' +
                `${corruptions.length}` +
                ' invalid record(s) at byte offset(s) ' +
                `${locations.join(', ')}` +
                `${remaining > 0 ? ` and ${remaining} more` : ''}`,
            );
          }
        } catch (error) {
          await rm(stage, { recursive: true, force: true });
          throw error;
        }
      }
    }

    let snapshot;
    if (options.memorySnapshotPath) {
      try {
        snapshot = await readMemorySnapshot(options.memorySnapshotPath);
      } catch {
        snapshot = undefined;
      }
    }
    const opened = await PrometheusWriteAheadLog.open(
      directory,
      walReplayStatus,
      snapshot,
      options.onReplaySample,
    );
    return {
      wal: new WriteAheadLog(
        directory,
        opened.wal,
        undefined,
        new Map(),
        undefined,
        options.memorySnapshotPath,
      ),
      replay: opened.replay.replay,
      replayExemplars: opened.replay.replayExemplars,
      replayMetadata: opened.replay.replayMetadata,
    };
  }

  private static async openBucketed(
    path: string,
    bucketDurationMs: number,
    walReplayStatus?: WalReplayStatus,
  ): Promise<{
    wal: WriteAheadLog;
    replay: readonly Sample[];
    replayExemplars: readonly Exemplar[];
    replayMetadata: readonly StoredMetricMetadata[];
  }> {
    const dataDirectory = join(path, 'data');
    const metadataDirectory = join(path, 'metadata');
    await mkdir(dataDirectory, { recursive: true });
    await mkdir(metadataDirectory, { recursive: true });
    const samples: Sample[] = [];
    const exemplars: Exemplar[] = [];
    const metadata = new Map<string, StoredMetricMetadata>();
    const entries = await readdir(dataDirectory, { withFileTypes: true });
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        parseBucketDirectoryName(entry.name) === undefined
      ) {
        continue;
      }
      const opened = await PrometheusWriteAheadLog.open(
        join(dataDirectory, entry.name),
        walReplayStatus,
      );
      try {
        for (const sample of opened.replay.replay) {
          samples.push(sample);
        }
        for (const exemplar of opened.replay.replayExemplars) {
          exemplars.push(exemplar);
        }
        for (const record of opened.replay.replayMetadata) {
          metadata.set(JSON.stringify(record), record);
        }
      } finally {
        await opened.wal.close();
      }
    }
    const metadataOpened = await PrometheusWriteAheadLog.open(
      metadataDirectory,
      walReplayStatus,
    );
    for (const record of metadataOpened.replay.replayMetadata) {
      metadata.set(JSON.stringify(record), record);
    }
    await sortByTimestamp(samples);
    await sortByTimestamp(exemplars);
    return {
      wal: new WriteAheadLog(
        path,
        undefined,
        bucketDurationMs,
        new Map(),
        metadataOpened.wal,
      ),
      replay: Object.freeze(samples),
      replayExemplars: Object.freeze(exemplars),
      replayMetadata: Object.freeze([...metadata.values()]),
    };
  }

  append(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[] = [],
    metadata: readonly StoredMetricMetadata[] = [],
  ): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error('WAL is closed'));
    }
    const sampleInputs = samples.slice();
    const exemplarInputs = exemplars.slice();
    const metadataInputs = metadata.slice();
    return this.enqueueOperation(async () => {
      if (this.bucketDurationMs === undefined) {
        if (!this.core) {throw new Error('WAL is closed');}
        await this.core.append(sampleInputs, exemplarInputs, metadataInputs);
      } else {
        await this.appendBucketed(sampleInputs, exemplarInputs, metadataInputs);
      }
    });
  }

  private enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private enqueueStage<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.stageQueue.then(operation);
    this.stageQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async appendBucketed(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<void> {
    const sampleInputs = samples.slice();
    const exemplarInputs = exemplars.slice();
    const metadataInputs = metadata.slice();
    const records = new Map<
      number,
      { samples: Sample[]; exemplars: Exemplar[] }
    >();
    const bucketIndex = (timestamp: number): number =>
      Math.floor(timestamp / (this.bucketDurationMs as number));
    let processedSamples = 0;
    for (const sample of sampleInputs) {
      const index = bucketIndex(sample.timestamp);
      const group = records.get(index) ?? { samples: [], exemplars: [] };
      group.samples.push(sample);
      records.set(index, group);
      processedSamples += 1;
      if (processedSamples % 4_096 === 0) {
        await yieldToEventLoop();
      }
    }
    let processedExemplars = 0;
    for (const exemplar of exemplarInputs) {
      const index = bucketIndex(exemplar.timestamp);
      const group = records.get(index) ?? { samples: [], exemplars: [] };
      group.exemplars.push(exemplar);
      records.set(index, group);
      processedExemplars += 1;
      if (processedExemplars % 4_096 === 0) {
        await yieldToEventLoop();
      }
    }
    const sortedRecords = [...records].sort(([left], [right]) => left - right);
    const activeIndex = sortedRecords.at(-1)?.[0];
    for (const [index, group] of sortedRecords) {
      let bucketWal = this.bucketWals.get(index);
      if (!bucketWal) {
        const directory = join(this.path, 'data', bucketDirectoryName(index));
        const opened = await PrometheusWriteAheadLog.open(directory);
        bucketWal = opened.wal;
        this.bucketWals.set(index, bucketWal);
      }
      await bucketWal.append(group.samples, group.exemplars);
      if (index !== activeIndex) {
        await bucketWal.close();
        this.bucketWals.delete(index);
      }
    }
    for (const [index, bucketWal] of this.bucketWals) {
      if (index === activeIndex) {
        continue;
      }
      await bucketWal.close();
      this.bucketWals.delete(index);
    }
    if (metadataInputs.length > 0) {
      if (!this.metadataWal) {
        throw new Error('WAL is closed');
      }
      await this.metadataWal.append([], [], metadataInputs);
    }
  }

  async truncateBefore(timestamp: number): Promise<readonly number[]> {
    this.ensureOpen();
    return this.enqueueOperation(() => this.truncateBeforeUnqueued(timestamp));
  }

  private async truncateBeforeUnqueued(
    timestamp: number,
  ): Promise<readonly number[]> {
    if (this.bucketDurationMs === undefined) {
      return Object.freeze([]);
    }
    if (!Number.isSafeInteger(timestamp)) {
      throw new RangeError('WAL cutoff must be a safe integer');
    }
    const dataDirectory = join(this.path, 'data');
    const entries = await readdir(dataDirectory, { withFileTypes: true });
    const removed: number[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const index = parseBucketDirectoryName(entry.name);
      if (index === undefined) {
        continue;
      }
      const start = index * this.bucketDurationMs;
      const end = start + this.bucketDurationMs;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        end > timestamp
      ) {
        continue;
      }
      const activeWal = this.bucketWals.get(index);
      if (activeWal) {
        await activeWal.close();
        this.bucketWals.delete(index);
      }
      await rm(join(dataDirectory, entry.name), {
        recursive: true,
        force: true,
      });
      removed.push(start);
    }
    if (removed.length > 0) {
      const directory = await open(dataDirectory, 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
    return Object.freeze(removed.sort((left, right) => left - right));
  }

  reset(): Promise<void> {
    return this.replace([], [], []);
  }

  async prepareReplacement(
    samples: readonly Sample[],
    metadata: readonly StoredMetricMetadata[] = [],
  ): Promise<string> {
    this.ensureOpen();
    return this.enqueueStage(() =>
      this.prepareReplacementUnqueued(samples, metadata));
  }

  private async prepareReplacementUnqueued(
    samples: readonly Sample[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<string> {
    if (this.bucketDurationMs !== undefined) {
      throw new Error(
        'Staged WAL replacement is unavailable for bucketed WALs',
      );
    }
    if (!this.core) {
      throw new Error('WAL is closed');
    }
    const stage = join(
      dirname(this.path),
      basename(this.path) + '.stage-' + randomUUID(),
    );
    let stagedWal: PrometheusWriteAheadLog | undefined;
    try {
      await mkdir(stage, { recursive: true });
      stagedWal = (await PrometheusWriteAheadLog.open(stage)).wal;
      await stagedWal.appendBatched(samples, [], metadata);
      await syncDirectory(dirname(stage));
      this.preparedReplacements.set(stage, stagedWal);
      return stage;
    } catch (error) {
      await stagedWal?.close().catch(() => undefined);
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
  }

  async appendPreparedReplacement(
    stage: string,
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<void> {
    this.ensureOpen();
    return this.enqueueStage(() => this.appendPreparedReplacementUnqueued(
      stage, samples, exemplars, metadata,
    ));
  }

  private async appendPreparedReplacementUnqueued(
    stage: string,
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<void> {
    const stagedWal = this.preparedReplacements.get(stage);
    if (!stagedWal) {
      throw new Error('Prepared WAL replacement is unavailable');
    }
    await stagedWal.appendBatched(samples, exemplars, metadata);
  }

  async commitPreparedReplacement(
    stage: string,
    options: Readonly<{ preserveStageOnFailure?: boolean }> = {},
  ): Promise<void> {
    this.ensureOpen();
    const stageReady = this.stageQueue;
    const result = this.enqueueOperation(async () => {
      await stageReady;
      await this.commitPreparedReplacementUnqueued(stage, options);
    });
    this.stageQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async commitPreparedReplacementUnqueued(
    stage: string,
    options: Readonly<{ preserveStageOnFailure?: boolean }>,
  ): Promise<void> {
    const core = this.core;
    if (!core) {
      throw new Error('WAL is closed');
    }
    const stagedWal = this.preparedReplacements.get(stage);
    if (!stagedWal) {
      try {
        await stat(stage);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        await recoverCommittedPrometheusWalReplacement(
          this.path,
          basename(stage),
        );
        return;
      }
      throw new Error('Prepared WAL replacement is unavailable');
    }
    let preservePreparedReplacement = false;
    try {
      await core.close();
      await this.replaceWalDirectory(stage);
      stagedWal.rebindDirectory(this.path);
      this.core = stagedWal;
    } catch (error) {
      let stageExists = true;
      let inspectionError: unknown;
      try {
        await stat(stage);
      } catch (stageError) {
        if ((stageError as NodeJS.ErrnoException).code === 'ENOENT') {
          stageExists = false;
        } else {
          inspectionError = stageError;
        }
      }
      if (!stageExists && inspectionError === undefined) {
        try {
          await stat(this.path);
          stagedWal.rebindDirectory(this.path);
          this.core = stagedWal;
          await recoverPrometheusWalDirectory(this.path).catch(
            (recoveryError: unknown) => {
              const errorMessage =
                recoveryError instanceof Error
                  ? recoveryError.message
                  : String(recoveryError);
              log(
                'warn',
                'Prometheus WAL replacement is active; ' +
                  'backup cleanup will be retried at ' +
                  'startup: ' +
                  errorMessage,
              );
            },
          );
          return;
        } catch (destinationError) {
          if ((destinationError as NodeJS.ErrnoException).code !== 'ENOENT') {
            inspectionError = destinationError;
          }
        }
      }
      if (!options.preserveStageOnFailure) {
        await stagedWal.close().catch(() => undefined);
        await rm(stage, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      try {
        await recoverPrometheusWalDirectory(this.path, {
          preserveStages: options.preserveStageOnFailure ?? false,
        });
      } catch (recoveryError) {
        inspectionError ??= recoveryError;
      }
      this.core = await this.openCore().catch((openError: unknown) => {
        this.core = undefined;
        inspectionError ??= openError;
        return undefined;
      });
      if (options.preserveStageOnFailure) {
        try {
          await stat(stage);
          preservePreparedReplacement = true;
        } catch (stageError) {
          if ((stageError as NodeJS.ErrnoException).code !== 'ENOENT') {
            inspectionError ??= stageError;
          }
        }
      }
      if (inspectionError !== undefined) {
        throw new AggregateError(
          [error, inspectionError],
          'Unable to recover after WAL replacement failed',
        );
      }
      throw error;
    } finally {
      if (!preservePreparedReplacement) {
        this.preparedReplacements.delete(stage);
      }
    }
  }

  async discardPreparedReplacement(stage: string): Promise<void> {
    if (this.closed) {return;}
    return this.enqueueStage(() =>
      this.discardPreparedReplacementUnqueued(stage));
  }

  private async discardPreparedReplacementUnqueued(
    stage: string,
  ): Promise<void> {
    const stagedWal = this.preparedReplacements.get(stage);
    if (!stagedWal) {
      return;
    }
    this.preparedReplacements.delete(stage);
    try {
      await stagedWal.close();
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  async replace(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[] = [],
    metadata: readonly StoredMetricMetadata[] = [],
  ): Promise<void> {
    this.ensureOpen();
    return this.enqueueOperation(() =>
      this.replaceUnqueued(samples, exemplars, metadata));
  }

  private async replaceUnqueued(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<void> {
    if (this.bucketDurationMs !== undefined) {
      await Promise.all(
        [...this.bucketWals.values()].map((wal) => wal.close()),
      );
      this.bucketWals.clear();
      await this.metadataWal?.close();
      this.metadataWal = undefined;
      await rm(join(this.path, 'data'), { recursive: true, force: true });
      await rm(join(this.path, 'metadata'), { recursive: true, force: true });
      await mkdir(join(this.path, 'data'), { recursive: true });
      const metadataOpened = await PrometheusWriteAheadLog.open(
        join(this.path, 'metadata'),
      );
      this.metadataWal = metadataOpened.wal;
      await this.appendBucketed(samples, exemplars, metadata);
      return;
    }
    const stage = await this.prepareReplacementUnqueued(samples, metadata);
    try {
      await this.appendPreparedReplacementUnqueued(stage, [], exemplars, []);
      await this.commitPreparedReplacementUnqueued(stage, {});
    } catch (error) {
      await this.discardPreparedReplacementUnqueued(stage)
        .catch(() => undefined);
      throw error;
    }
  }

  private replaceWalDirectory(stage: string): Promise<void> {
    return replacePrometheusWalDirectory(this.path, stage);
  }

  private async openCore(): Promise<PrometheusWriteAheadLog> {
    return (await PrometheusWriteAheadLog.open(this.path)).wal;
  }

  close(
    options: Readonly<{ preservePreparedReplacements?: boolean }> = {},
  ): Promise<void> {
    if (!this.closePromise) {
      this.closed = true;
      const stageReady = this.stageQueue;
      this.closePromise = this.enqueueOperation(async () => {
        await stageReady;
        await this.closeResources(options);
      });
    }
    return this.closePromise;
  }

  private async closeResources(
    options: Readonly<{ preservePreparedReplacements?: boolean }>,
  ): Promise<void> {
    const preparedReplacements = [...this.preparedReplacements];
    this.preparedReplacements.clear();
    await Promise.all([
      ...(this.core ? [this.core.close()] : []),
      ...[...this.bucketWals.values()].map((wal) => wal.close()),
      ...(this.metadataWal ? [this.metadataWal.close()] : []),
      ...preparedReplacements.map(async ([stage, wal]) => {
        await wal.close();
        if (!options.preservePreparedReplacements) {
          await rm(stage, { recursive: true, force: true });
        }
      }),
    ]);
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error('WAL is closed');
    }
  }

  async createMemorySnapshot(data: MemorySnapshotData): Promise<void> {
    this.ensureOpen();
    return this.enqueueOperation(() => this.createMemorySnapshotUnqueued(data));
  }

  private async createMemorySnapshotUnqueued(
    data: MemorySnapshotData,
  ): Promise<void> {
    if (!this.memorySnapshotPath) {
      throw new Error('Memory snapshots are not enabled for this WAL');
    }
    if (this.bucketDurationMs !== undefined || !this.core) {
      return;
    }
    await this.core.createMemorySnapshot(this.memorySnapshotPath, data);
  }

  async read(): Promise<
    Readonly<{
      samples: readonly Sample[];
      exemplars: readonly Exemplar[];
      metadata: readonly StoredMetricMetadata[];
    }>
  > {
    if (this.closed) {
      await this.closePromise?.catch(() => undefined);
      return this.readUnqueued();
    }
    return this.enqueueOperation(() => this.readUnqueued());
  }

  private async readUnqueued(): Promise<
    Readonly<{
      samples: readonly Sample[];
      exemplars: readonly Exemplar[];
      metadata: readonly StoredMetricMetadata[];
    }>
  > {
    if (this.bucketDurationMs === undefined) {
      const replay = await readPrometheusWriteAheadLog(this.path);
      return Object.freeze({
        samples: replay.replay,
        exemplars: replay.replayExemplars,
        metadata: replay.replayMetadata,
      });
    }
    const dataDirectory = join(this.path, 'data');
    const entries = await readdir(dataDirectory, { withFileTypes: true });
    const samples: Sample[] = [];
    const exemplars: Exemplar[] = [];
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        parseBucketDirectoryName(entry.name) === undefined
      ) {
        continue;
      }
      const replay = await readPrometheusWriteAheadLog(
        join(dataDirectory, entry.name),
      );
      for (const sample of replay.replay) {
        samples.push(sample);
      }
      for (const exemplar of replay.replayExemplars) {
        exemplars.push(exemplar);
      }
    }
    const metadataReplay = await readPrometheusWriteAheadLog(
      join(this.path, 'metadata'),
    );
    await sortByTimestamp(samples);
    await sortByTimestamp(exemplars);
    return Object.freeze({
      samples: Object.freeze(samples),
      exemplars: Object.freeze(exemplars),
      metadata: metadataReplay.replayMetadata,
    });
  }

  get filename(): string {
    return this.core?.filename ?? this.path;
  }
}
