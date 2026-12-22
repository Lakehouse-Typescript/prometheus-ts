import { DatabaseBlockLoadingService } from './storage-block-loading.js';
import { isAppendListener } from '../append-listener-context.js';
import { prepareStorageBlockState } from './storage-block-state.js';
import type { DatabaseStorageStateContext } from '../runtime.js';
import { open, readdir, rename, rm } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { basename, dirname, join } from 'node:path';
import { type Label } from '../../../model/labels.js';
import { type Exemplar } from '../../../model/exemplar.js';
import { type Sample } from '../../../model/sample.js';
import type { TimeRange } from '../../../storage/interfaces.js';
import type { PrometheusBlock } from '../../prometheus-block.js';
import { releaseStorageLocks, syncDirectory } from '../locking.js';
import type { DeletionRecord } from '../options.js';
import { isDeletedAt } from '../deletion-scope.js';
import { blockTimeRange } from '../compaction-helpers.js';
import {
  isInterruptedBlockDirectory,
  type PreparedBlockState,
} from '../early.js';
import {
  readCompactionCommitJournalFile,
  isWalStageName,
  readPendingCompactionOutputsFile,
  readDeletionJournal,
  writeDeletionJournal,
  writeAtomicJsonFile,
} from './storage-journals.js';
export { recoverPendingCompactionWalReplacement } from './storage-journals.js';

export class DatabaseStorageStateService {
  private closing: Promise<void> | undefined;
  private closingStorage: Promise<void> | undefined;
  private releaseNotifications: (() => void) | undefined;
  constructor(private readonly runtime: DatabaseStorageStateContext) {}
  async recordPendingCompactionOutputs(
    ulids: readonly string[],
  ): Promise<void> {
    if (
      ulids.length === 0 ||
      ulids.some((ulid) => !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(ulid))
    ) {
      throw new TypeError(
        'Pending TSDB compaction outputs require valid block ULIDs',
      );
    }
    const pending = await readPendingCompactionOutputsFile(
      this.runtime.state.blockDirectory,
    );
    const outputs = [
      ...new Set([...(pending?.outputs ?? []), ...ulids]),
    ].sort();
    await writeAtomicJsonFile(
      this.runtime.state.blockDirectory,
      'compaction-pending-outputs.json',
      { version: 1, outputs },
    );
  }

  async clearPendingCompactionOutputs(): Promise<void> {
    await rm(
      join(
        this.runtime.state.blockDirectory,
        'compaction-pending-outputs.json',
      ),
      { force: true },
    );
    await syncDirectory(this.runtime.state.blockDirectory);
  }

  async cleanPendingCompactionOutputs(): Promise<void> {
    const pending = await readPendingCompactionOutputsFile(
      this.runtime.state.blockDirectory,
    );
    if (!pending) {
      return;
    }
    const commit = await this.readCompactionCommitJournal();
    const committedOutputs = new Set(commit?.outputs ?? []);
    for (const ulid of pending.outputs) {
      if (committedOutputs.has(ulid)) {
        continue;
      }
      await this.removeObsoleteBlockPath(
        join(this.runtime.state.blockDirectory, ulid),
      );
    }
    await this.clearPendingCompactionOutputs();
  }

  close(): Promise<void> {
    const fromListener = isAppendListener(this.runtime.state);
    if (this.closing) {
      if (fromListener) {
        this.releaseNotifications?.();
        return this.closingStorage!;
      }
      return this.closing;
    }
    if (this.runtime.state.closed) {
      return Promise.resolve();
    }
    this.runtime.state.closed = true;
    // A listener may await close while its notification is still pending.
    const skipNotifications = new Promise<void>((resolve) => {
      this.releaseNotifications = resolve;
    });
    this.closingStorage = this.finishClose(skipNotifications);
    this.closing = this.closingStorage
      .then(async () => {
        await Promise.all(this.runtime.state.appendNotifications);
      })
      .finally(() => {
        this.closing = undefined;
        this.closingStorage = undefined;
        this.releaseNotifications = undefined;
      });
    // A listener can be the only caller waiting for storage to close.
    void this.closing.catch(() => undefined);
    if (fromListener) {
      this.releaseNotifications?.();
      return this.closingStorage;
    }
    return this.closing;
  }

  private async finishClose(skipNotifications: Promise<void>): Promise<void> {
    const errors: unknown[] = [];
    const pending = await Promise.allSettled([
      this.runtime.state.appendQueue,
      this.runtime.state.blockQueue,
    ]);
    for (const result of pending) {
      if (result.status === 'rejected') {
        errors.push(result.reason);
      }
    }
    await Promise.race([
      Promise.all(this.runtime.state.appendNotifications),
      skipNotifications,
    ]);
    await Promise.all(
      [...this.runtime.state.blockReadCounts.keys()].map((ulid) =>
        this.waitForBlockReadLeases(ulid),
      ),
    );
    if (
      errors.length === 0 &&
      this.runtime.state.enableMemorySnapshotOnShutdown
    ) {
      try {
        await this.runtime.state.wal.createMemorySnapshot({
          samples: await this.runtime.headState.snapshotWalSamples(
            this.runtime.state.walSamples,
            this.runtime.state.walSamples.length,
            (sample) => !this.isDeleted(sample),
          ),
          exemplars: this.runtime.headRead.exemplarValues(),
          metadata: this.runtime.headRead.allMetricMetadataRecords(),
        });
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this.runtime.state.wal.close({
        preservePreparedReplacements:
          this.runtime.state.compactionCommitRecoveryRequired,
      });
    } catch (error) {
      errors.push(error);
    }
    errors.push(
      ...(await releaseStorageLocks(this.runtime.state.storageLocks)),
    );
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Unable to close TSDB cleanly');
    }
  }

  holdAppendQueue(): Readonly<{
    preceding: Promise<void>;
    release: () => void;
  }> {
    const preceding = this.runtime.state.appendQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.runtime.state.appendQueue = preceding.then(() => gate);
    return Object.freeze({ preceding, release });
  }

  readDeletionJournal(): Promise<DeletionRecord[]> {
    return readDeletionJournal(this.runtime.state.storageDirectory);
  }

  writeDeletionJournal(deletions: readonly DeletionRecord[]): Promise<void> {
    return writeDeletionJournal(this.runtime.state.storageDirectory, deletions);
  }

  async readCompactionCommitJournal(): Promise<
    | Readonly<{
        version: 1 | 2 | 3;
        outputs: readonly string[];
        parents: readonly string[];
        superseded: readonly string[];
        walReplacementStage?: string;
      }>
    | undefined
  > {
    return readCompactionCommitJournalFile(this.runtime.state.blockDirectory);
  }

  async writeCompactionCommitJournal(
    outputs: readonly string[],
    parents: readonly string[],
    superseded: readonly string[],
    walReplacementStage?: string,
  ): Promise<void> {
    const uniqueOutputs = [...new Set(outputs)].sort();
    const uniqueParents = [...new Set(parents)].sort();
    const uniqueSuperseded = [...new Set(superseded)].sort();
    const hasNoCommitItems =
      uniqueSuperseded.length === 0 &&
      uniqueOutputs.length === 0 &&
      walReplacementStage === undefined;
    if (
      hasNoCommitItems ||
      uniqueOutputs.some(
        (ulid) => !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(ulid),
      ) ||
      uniqueParents.some(
        (ulid) => !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(ulid),
      ) ||
      uniqueSuperseded.some(
        (ulid) => !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(ulid),
      ) ||
      uniqueOutputs.some((ulid) => uniqueSuperseded.includes(ulid)) ||
      uniqueParents.some((ulid) => !uniqueSuperseded.includes(ulid))
    ) {
      throw new TypeError(
        'The TSDB compaction commit journal requires valid output ' +
          'and superseded block ULIDs',
      );
    }
    const walStageName =
      walReplacementStage === undefined
        ? undefined
        : basename(walReplacementStage);
    if (
      walReplacementStage !== undefined &&
      (dirname(walReplacementStage) !==
        dirname(join(this.runtime.state.storageDirectory, 'wal')) ||
        !isWalStageName(walStageName))
    ) {
      throw new TypeError(
        'The TSDB compaction commit journal requires a WAL stage ' +
          'beside the active WAL',
      );
    }
    if (await this.readCompactionCommitJournal()) {
      throw new Error('A previous TSDB compaction commit still needs recovery');
    }
    const path = join(
      this.runtime.state.blockDirectory,
      'compaction-commit.json',
    );
    const temporaryPath = `${path}.tmp-${randomBytes(8).toString('hex')}`;
    const handle = await open(temporaryPath, 'wx');
    try {
      await handle.writeFile(
        `${JSON.stringify({
          version: 3,
          outputs: uniqueOutputs,
          parents: uniqueParents,
          superseded: uniqueSuperseded,
          ...(walStageName === undefined
            ? {}
            : { walReplacementStage: walStageName }),
        })}\n`,
      );
      await handle.sync();
    } catch (error) {
      await handle.close();
      await rm(temporaryPath, { force: true });
      throw error;
    }
    await handle.close();
    try {
      await rename(temporaryPath, path);
      await syncDirectory(this.runtime.state.blockDirectory);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  async clearCompactionCommitJournal(): Promise<void> {
    await rm(
      join(this.runtime.state.blockDirectory, 'compaction-commit.json'),
      { force: true },
    );
    await syncDirectory(this.runtime.state.blockDirectory);
  }

  isDeleted(sample: Sample): boolean {
    return this.isDeletedAt(sample.timestamp, sample.labels);
  }

  isDeletedAt(timestamp: number, labels: readonly Label[]): boolean {
    return isDeletedAt(this.runtime.state.deletions, timestamp, labels);
  }

  isDeletedExemplar(exemplar: Exemplar): boolean {
    return isDeletedAt(
      this.runtime.state.deletions, exemplar.timestamp, exemplar.seriesLabels,
    );
  }

  refreshLatestTimestamp(): void {
    const stats = this.runtime.stats.stats();
    this.runtime.state.latestTimestamp = stats.endTime;
    this.runtime.state.earliestTimestamp = stats.startTime;
    this.runtime.state.earliestTimestampValid = true;
    if (this.runtime.state.latestTimestamp === undefined) {
      this.runtime.state.nextCompactionBoundary = undefined;
    } else {
      this.scheduleNextCompactionBoundary(this.runtime.state.latestTimestamp);
    }
  }

  validateRange(range: TimeRange): void {
    if (
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start > range.end
    ) {
      throw new RangeError(
        'Query range must contain safe integer timestamps with start <= end',
      );
    }
  }

  async prepareLatestTimestampObservation(samples: readonly Sample[]): Promise<
    Readonly<{
      latestTimestamp: number | undefined;
      earliestTimestamp: number | undefined;
      nextCompactionBoundary: number | undefined;
      maintenanceNeeded: boolean;
    }>
  > {
    let latestTimestamp = this.runtime.state.latestTimestamp;
    let earliestTimestamp = this.runtime.state.earliestTimestamp;
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index]!;
      if (latestTimestamp === undefined || sample.timestamp > latestTimestamp) {
        latestTimestamp = sample.timestamp;
      }
      if (earliestTimestamp === undefined ||
        sample.timestamp < earliestTimestamp) {
        earliestTimestamp = sample.timestamp;
      }
      if ((index + 1) % 1_024 === 0) {
        await yieldToEventLoop();
      }
    }

    let nextCompactionBoundary = this.runtime.state.nextCompactionBoundary;
    let maintenanceNeeded = this.runtime.state.maintenanceNeeded;
    if (latestTimestamp !== undefined) {
      if (nextCompactionBoundary === undefined) {
        nextCompactionBoundary = this.compactionBoundaryAfter(latestTimestamp);
      }
      const safeTimestamp =
        latestTimestamp - this.runtime.state.outOfOrderTimeWindowMs;
      if (Number.isSafeInteger(safeTimestamp)) {
        if (
          nextCompactionBoundary !== undefined &&
          safeTimestamp >= nextCompactionBoundary
        ) {
          maintenanceNeeded = true;
        } else {
          maintenanceNeeded ||= await this.hasMatureSample(
            samples,
            safeTimestamp,
          );
        }
      }
    }
    return Object.freeze({
      latestTimestamp,
      earliestTimestamp,
      nextCompactionBoundary,
      maintenanceNeeded,
    });
  }

  async hasMatureSample(
    samples: readonly Sample[],
    safeTimestamp: number,
  ): Promise<boolean> {
    for (let index = 0; index < samples.length; index += 1) {
      const range = blockTimeRange(
        samples[index]!.timestamp,
        this.runtime.state.blockDurationMs,
      );
      if (range !== undefined && range.maxTime <= safeTimestamp) {
        return true;
      }
      if ((index + 1) % 1_024 === 0) {
        await yieldToEventLoop();
      }
    }
    return false;
  }

  scheduleNextCompactionBoundary(latest: number): void {
    this.runtime.state.nextCompactionBoundary =
      this.compactionBoundaryAfter(latest);
  }

  compactionBoundaryAfter(latest: number): number | undefined {
    const safeTimestamp = latest - this.runtime.state.outOfOrderTimeWindowMs;
    if (!Number.isSafeInteger(safeTimestamp)) {
      return undefined;
    }
    const nextBoundary =
      (Math.floor(safeTimestamp / this.runtime.state.blockDurationMs) + 1) *
      this.runtime.state.blockDurationMs;
    return Number.isSafeInteger(nextBoundary) ? nextBoundary : undefined;
  }

  async loadBlocks(): Promise<void> {
    await this.cleanInterruptedBlockDirectories();
    const blocks = await this.readBlocks();
    await this.setBlocks(blocks);
    this.runtime.state.sampleCount = blocks.reduce(
      (total, block) => total + block.meta.stats.numSamples,
      0,
    );
  }

  async cleanInterruptedBlockDirectories(): Promise<void> {
    await this.cleanPendingCompactionOutputs();
    let entries: Dirent[];
    try {
      entries = await readdir(this.runtime.state.blockDirectory, {
        withFileTypes: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    let removedAny = false;
    for (const entry of entries) {
      if (!entry.isDirectory() || !isInterruptedBlockDirectory(entry.name)) {
        continue;
      }
      await rm(join(this.runtime.state.blockDirectory, entry.name), {
        recursive: true,
        force: true,
      });
      removedAny = true;
    }
    if (removedAny) {
      await syncDirectory(this.runtime.state.blockDirectory);
    }
  }

  async readBlocks(): Promise<PrometheusBlock[]> {
    return new DatabaseBlockLoadingService(this.runtime, this).readBlocks();
  }

  removeObsoleteBlockPath(directory: string): Promise<void> {
    return (async () => {
      await this.waitForBlockReadLeases(basename(directory));
      const temporaryPath = join(
        this.runtime.state.blockDirectory,
        `.tmp-delete-${randomUUID()}`,
      );
      try {
        await rename(directory, temporaryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return;
        }
        throw error;
      }
      await syncDirectory(this.runtime.state.blockDirectory);
      await rm(temporaryPath, { recursive: true, force: true });
    })();
  }

  acquireBlockReadLease(ulid: string): () => void {
    this.runtime.state.blockReadCounts.set(
      ulid,
      (this.runtime.state.blockReadCounts.get(ulid) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = (this.runtime.state.blockReadCounts.get(ulid) ?? 1) - 1;
      if (remaining > 0) {
        this.runtime.state.blockReadCounts.set(ulid, remaining);
        return;
      }
      this.runtime.state.blockReadCounts.delete(ulid);
      const waiters = this.runtime.state.blockReadWaiters.get(ulid);
      if (waiters) {
        this.runtime.state.blockReadWaiters.delete(ulid);
        for (const resolve of waiters) {
          resolve();
        }
      }
    };
  }

  waitForBlockReadLeases(ulid: string): Promise<void> {
    if ((this.runtime.state.blockReadCounts.get(ulid) ?? 0) === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const waiters =
        this.runtime.state.blockReadWaiters.get(ulid) ?? new Set<() => void>();
      waiters.add(resolve);
      this.runtime.state.blockReadWaiters.set(ulid, waiters);
    });
  }

  async setBlocks(
    blocks: readonly PrometheusBlock[],
    options: Readonly<{ rebuildBlockSeriesFingerprints?: boolean }> = {},
  ): Promise<void> {
    this.installBlockState(await this.prepareBlockState(blocks, options));
  }

  async prepareBlockState(
    blocks: readonly PrometheusBlock[],
    options: Readonly<{ rebuildBlockSeriesFingerprints?: boolean }> = {},
  ): Promise<PreparedBlockState> {
    return prepareStorageBlockState(this.runtime, blocks, options);
  }

  installBlockState(state: PreparedBlockState): void {
    this.runtime.state.earliestTimestampValid = false;
    this.runtime.state.blocks = state.blocks;
    this.runtime.state.blockIndexes = state.blockIndexes;
    this.runtime.state.blockSeriesFingerprints = state.blockSeriesFingerprints;
    this.runtime.state.blockSizeBytesByUlid = state.blockSizeBytesByUlid;
    this.runtime.state.minimumValidTimestamp = state.minimumValidTimestamp;
    this.runtime.stats.invalidateTsdbStatus();
  }
}
