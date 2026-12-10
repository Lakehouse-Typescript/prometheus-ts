import type { DatabaseStorageStateContext } from '../runtime.js';
import { open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { basename, join } from 'node:path';
import { matchesLabels, type Label } from '../../../model/labels.js';
import { type Exemplar } from '../../../model/exemplar.js';
import { type Sample } from '../../../model/sample.js';
import type { TimeRange } from '../../../storage/interfaces.js';
import { BlockSeriesFingerprintIndex } from '../../block-series-fingerprint-index.js';
import { iteratePrometheusBlockIndexSeries, readPrometheusBlockIndex, readPrometheusBlockMeta, type PrometheusBlock, type PrometheusBlockIndex } from '../../prometheus-block.js';
import { releaseStorageLocks, syncDirectory } from '../locking.js';
import { type DeletionRecord, directoryByteSize } from '../options.js';
import { blockTimeRange } from '../compaction-helpers.js';
import { isInterruptedBlockDirectory, emptyBlockSeries, type PreparedBlockState } from '../early.js';

export class DatabaseStorageStateService {
  constructor(private readonly runtime: DatabaseStorageStateContext) {}
async close(): Promise<void> {
    if (this.runtime.state.closed) {return;}
    this.runtime.state.closed = true;
    const errors: unknown[] = [];
    const pending = await Promise.allSettled([this.runtime.state.appendQueue, this.runtime.state.blockQueue]);
    for (const result of pending) { if (result.status === 'rejected') { errors.push(result.reason); } }
    await Promise.all([...this.runtime.state.blockReadCounts.keys()].map((ulid) => this.waitForBlockReadLeases(ulid)));
    if (errors.length === 0 && this.runtime.state.enableMemorySnapshotOnShutdown) {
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
      await this.runtime.state.wal.close();
    } catch (error) {
      errors.push(error);
    }
    errors.push(...await releaseStorageLocks(this.runtime.state.storageLocks));
    if (errors.length === 1) {throw errors[0];}
    if (errors.length > 1) {throw new AggregateError(errors, 'Unable to close TSDB cleanly');}
  }

holdAppendQueue(): Readonly<{ preceding: Promise<void>; release: () => void }> {
    const preceding = this.runtime.state.appendQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.runtime.state.appendQueue = preceding.then(() => gate);
    return Object.freeze({ preceding, release });
  }

async readDeletionJournal(): Promise<DeletionRecord[]> {
    let contents: Buffer;
    try {
      contents = await readFile(join(this.runtime.state.storageDirectory, 'deletions.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return [];}
      throw error;
    }
    const parsed = JSON.parse(contents.toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new TypeError('The TSDB deletion journal must contain an object');
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || !Array.isArray(record.deletions)) {
      throw new TypeError('The TSDB deletion journal has an unsupported format');
    }
    return record.deletions.map((value) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError('The TSDB deletion journal contains an invalid deletion');
      }
      const deletion = value as Record<string, unknown>;
      if (!Number.isSafeInteger(deletion.start) || !Number.isSafeInteger(deletion.end)
        || (deletion.start as number) > (deletion.end as number)
        || !Array.isArray(deletion.matchers) || deletion.matchers.length === 0) {
        throw new TypeError('The TSDB deletion journal contains an invalid range or matcher set');
      }
      const matchers = deletion.matchers.map((matcherSet) => {
        if (!Array.isArray(matcherSet) || matcherSet.length === 0) {
          throw new TypeError('The TSDB deletion journal contains an empty matcher set');
        }
        return Object.freeze(matcherSet.map((matcher) => {
          if (typeof matcher !== 'object' || matcher === null || Array.isArray(matcher)) {
            throw new TypeError('The TSDB deletion journal contains an invalid label matcher');
          }
          const item = matcher as Record<string, unknown>;
          if (typeof item.name !== 'string' || typeof item.value !== 'string'
            || (item.operator !== '=' && item.operator !== '!=' && item.operator !== '=~' && item.operator !== '!~')) {
            throw new TypeError('The TSDB deletion journal contains an invalid label matcher');
          }
          return Object.freeze({ name: item.name, value: item.value, operator: item.operator });
        }));
      });
      return Object.freeze({
        start: deletion.start as number,
        end: deletion.end as number,
        matchers: Object.freeze(matchers),
      });
    });
  }

async writeDeletionJournal(deletions: readonly DeletionRecord[]): Promise<void> {
    const path = join(this.runtime.state.storageDirectory, 'deletions.json');
    if (deletions.length === 0) {
      await rm(path, { force: true });
      await syncDirectory(this.runtime.state.storageDirectory);
      return;
    }
    const temporaryPath = `${path}.tmp-${randomBytes(8).toString('hex')}`;
    const handle = await open(temporaryPath, 'wx');
    try {
      await handle.writeFile(`${JSON.stringify({ version: 1, deletions })}\n`);
      await handle.sync();
    } catch (error) {
      await handle.close();
      await rm(temporaryPath, { force: true });
      throw error;
    }
    await handle.close();
    try {
      await rename(temporaryPath, path);
      await syncDirectory(this.runtime.state.storageDirectory);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

isDeleted(sample: Sample): boolean {
    return this.isDeletedAt(sample.timestamp, sample.labels);
  }

isDeletedAt(timestamp: number, labels: readonly Label[]): boolean {
    return this.runtime.state.deletions.some((deletion) => timestamp >= deletion.start
      && timestamp <= deletion.end
      && deletion.matchers.some((matchers) => matchesLabels(labels, matchers)));
  }

isDeletedExemplar(exemplar: Exemplar): boolean {
    return this.runtime.state.deletions.some((deletion) => exemplar.timestamp >= deletion.start
      && exemplar.timestamp <= deletion.end
      && deletion.matchers.some((matchers) => matchesLabels(exemplar.seriesLabels, matchers)));
  }

refreshLatestTimestamp(): void {
    this.runtime.state.latestTimestamp = this.runtime.stats.stats().endTime;
    if (this.runtime.state.latestTimestamp === undefined) {
      this.runtime.state.nextCompactionBoundary = undefined;
    } else {
      this.scheduleNextCompactionBoundary(this.runtime.state.latestTimestamp);
    }
  }

validateRange(range: TimeRange): void {
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start > range.end) {
      throw new RangeError('Query range must contain safe integer timestamps with start <= end');
    }
  }

async prepareLatestTimestampObservation(samples: readonly Sample[]): Promise<Readonly<{
    latestTimestamp: number | undefined;
    nextCompactionBoundary: number | undefined;
    maintenanceNeeded: boolean;
  }>> {
    let latestTimestamp = this.runtime.state.latestTimestamp;
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index]!;
      if (latestTimestamp === undefined || sample.timestamp > latestTimestamp) {latestTimestamp = sample.timestamp;}
      if ((index + 1) % 1_024 === 0) {await yieldToEventLoop();}
    }

    let nextCompactionBoundary = this.runtime.state.nextCompactionBoundary;
    let maintenanceNeeded = this.runtime.state.maintenanceNeeded;
    if (latestTimestamp !== undefined) {
      if (nextCompactionBoundary === undefined) {
        nextCompactionBoundary = this.compactionBoundaryAfter(latestTimestamp);
      }
      const safeTimestamp = latestTimestamp - this.runtime.state.outOfOrderTimeWindowMs;
      if (Number.isSafeInteger(safeTimestamp)) {
        if (nextCompactionBoundary !== undefined && safeTimestamp >= nextCompactionBoundary) {
          maintenanceNeeded = true;
        } else {maintenanceNeeded ||= await this.hasMatureSample(samples, safeTimestamp);}
      }
    }
    return Object.freeze({ latestTimestamp, nextCompactionBoundary, maintenanceNeeded });
  }

async hasMatureSample(samples: readonly Sample[], safeTimestamp: number): Promise<boolean> {
    for (let index = 0; index < samples.length; index += 1) {
      const range = blockTimeRange(samples[index]!.timestamp, this.runtime.state.blockDurationMs);
      if (range !== undefined && range.maxTime <= safeTimestamp) {return true;}
      if ((index + 1) % 1_024 === 0) {await yieldToEventLoop();}
    }
    return false;
  }

scheduleNextCompactionBoundary(latest: number): void {
    this.runtime.state.nextCompactionBoundary = this.compactionBoundaryAfter(latest);
  }

compactionBoundaryAfter(latest: number): number | undefined {
    const safeTimestamp = latest - this.runtime.state.outOfOrderTimeWindowMs;
    if (!Number.isSafeInteger(safeTimestamp)) {return undefined;}
    const nextBoundary = (Math.floor(safeTimestamp / this.runtime.state.blockDurationMs) + 1) * this.runtime.state.blockDurationMs;
    return Number.isSafeInteger(nextBoundary) ? nextBoundary : undefined;
  }

async loadBlocks(): Promise<void> {
    await this.cleanInterruptedBlockDirectories();
    const blocks = await this.readBlocks();
    await this.setBlocks(blocks);
    this.runtime.state.sampleCount = blocks.reduce((total, block) => total + block.meta.stats.numSamples, 0);
  }

async cleanInterruptedBlockDirectories(): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.runtime.state.blockDirectory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return;}
      throw error;
    }
    let removedAny = false;
    for (const entry of entries) {
      if (!entry.isDirectory() || !isInterruptedBlockDirectory(entry.name)) {continue;}
      await rm(join(this.runtime.state.blockDirectory, entry.name), { recursive: true, force: true });
      removedAny = true;
    }
    if (removedAny) {await syncDirectory(this.runtime.state.blockDirectory);}
  }

async readBlocks(): Promise<PrometheusBlock[]> {
    let entries;
    try {
      entries = await readdir(this.runtime.state.blockDirectory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return [];}
      throw error;
    }
    const blockDirectories = entries
      .filter((entry) => entry.isDirectory() && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(entry.name))
      .map((entry) => join(this.runtime.state.blockDirectory, entry.name))
      .sort();
    const blocks: PrometheusBlock[] = [];
    const deletableBlockDirectories: string[] = [];
    const unreadableBlocks: Array<Readonly<{ directory: string; ulid: string; error: unknown }>> = [];
    for (const directory of blockDirectories) {
      try {
        const metadata = await readPrometheusBlockMeta(directory);
        if (metadata.ulid !== basename(directory)) {
          throw new Error(`TSDB block metadata ULID ${metadata.ulid} does not match directory ${basename(directory)}`);
        }
        if (metadata.compaction.deletable) {
          deletableBlockDirectories.push(directory);
          continue;
        }
        const directoryEntries = await readdir(directory, { withFileTypes: true });
        let removedMetadataTemporaryFile = false;
        for (const entry of directoryEntries) {
          if (!entry.isFile() || !/^meta\.json\.tmp(?:-|$)/u.test(entry.name)) {continue;}
          await rm(join(directory, entry.name), { force: true });
          removedMetadataTemporaryFile = true;
        }
        if (removedMetadataTemporaryFile) {await syncDirectory(directory);}
        const [index, size] = await Promise.all([
          readPrometheusBlockIndex(directory, { lazySeries: true }),
          directoryByteSize(directory),
        ]);
        if (index.meta.ulid !== basename(directory)) {
          throw new Error(`TSDB block metadata ULID ${index.meta.ulid} does not match directory ${basename(directory)}`);
        }
        this.runtime.state.blockIndexes.set(index.meta.ulid, index);
        this.runtime.state.blockSizeBytesByUlid.set(index.meta.ulid, size);
        blocks.push(Object.freeze({
          directory,
          meta: index.meta,
          series: emptyBlockSeries,
        }));
      } catch (error) {
        unreadableBlocks.push(Object.freeze({ directory, ulid: basename(directory), error }));
      }
    }
    const parentUlids = new Set(blocks.flatMap((block) => block.meta.compaction.parents?.map((parent) => parent.ulid) ?? []));
    const unrecoverableBlocks = unreadableBlocks.filter((block) => !parentUlids.has(block.ulid));
    if (unrecoverableBlocks.length > 0) {
      const errors = unrecoverableBlocks.map(({ directory, error }) =>
        new Error(`Unable to read TSDB block ${directory}`, { cause: error }));
      if (errors.length === 1) {throw errors[0];}
      throw new AggregateError(errors, 'Unable to read TSDB blocks');
    }
    const supersededBlocks = blocks.filter((block) => parentUlids.has(block.meta.ulid));
    const supersededDirectories = [
      ...deletableBlockDirectories,
      ...supersededBlocks.map((block) => block.directory),
      ...unreadableBlocks.filter((block) => parentUlids.has(block.ulid)).map((block) => block.directory),
    ];
    if (supersededDirectories.length > 0) {
      await Promise.all(supersededDirectories.map((directory) => this.removeObsoleteBlockPath(directory)));
      for (const block of supersededBlocks) {
        this.runtime.state.blockIndexes.delete(block.meta.ulid);
        this.runtime.state.blockSizeBytesByUlid.delete(block.meta.ulid);
      }
    }
    const activeBlocks = blocks.filter((block) => !parentUlids.has(block.meta.ulid));
    activeBlocks.sort((left, right) => left.meta.minTime - right.meta.minTime || left.meta.ulid.localeCompare(right.meta.ulid));
    return activeBlocks;
  }

removeObsoleteBlockPath(directory: string): Promise<void> {
    return (async () => {
      await this.waitForBlockReadLeases(basename(directory));
      const temporaryPath = join(this.runtime.state.blockDirectory, `.tmp-delete-${randomUUID()}`);
      try {
        await rename(directory, temporaryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return;}
        throw error;
      }
      await syncDirectory(this.runtime.state.blockDirectory);
      await rm(temporaryPath, { recursive: true, force: true });
    })();
  }

acquireBlockReadLease(ulid: string): () => void {
    this.runtime.state.blockReadCounts.set(ulid, (this.runtime.state.blockReadCounts.get(ulid) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {return;}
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
        for (const resolve of waiters) {resolve();}
      }
    };
  }

waitForBlockReadLeases(ulid: string): Promise<void> {
    if ((this.runtime.state.blockReadCounts.get(ulid) ?? 0) === 0) {return Promise.resolve();}
    return new Promise<void>((resolve) => {
      const waiters = this.runtime.state.blockReadWaiters.get(ulid) ?? new Set<() => void>();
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
    const nextBlocks: PrometheusBlock[] = [];
    const nextBlockIndexes = new Map<string, PrometheusBlockIndex>();
    const rebuildFingerprints = options.rebuildBlockSeriesFingerprints ?? false;
    const nextBlockSeriesFingerprints = rebuildFingerprints
      ? new BlockSeriesFingerprintIndex()
      : this.runtime.state.blockSeriesFingerprints.clone();
    const nextBlockSizeBytesByUlid = new Map<string, bigint>();
    let minimumValidTimestamp = Number.MIN_SAFE_INTEGER;
    let processedWorkUnits = 0;
    const currentBlockUlids = new Set(this.runtime.state.blocks.map((block) => block.meta.ulid));
    const nextBlockUlids = new Set(blocks.map((block) => block.meta.ulid));
    for (const block of this.runtime.state.blocks) {
      if (rebuildFingerprints) {break;}
      if (nextBlockUlids.has(block.meta.ulid)) {continue;}
      const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      for await (const series of iteratePrometheusBlockIndexSeries(index)) {
        nextBlockSeriesFingerprints.remove(series.labels);
        processedWorkUnits += 1;
        if (processedWorkUnits % 4_096 === 0) {await yieldToEventLoop();}
      }
    }
    for (const block of blocks) {
      const index = this.runtime.state.blockIndexes.get(block.meta.ulid);
      if (!index) {throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);}
      const blockView = Object.freeze({
        directory: block.directory,
        meta: block.meta,
        series: emptyBlockSeries,
      });
      nextBlocks.push(blockView);
      nextBlockIndexes.set(block.meta.ulid, index);
      const blockSize = this.runtime.state.blockSizeBytesByUlid.get(block.meta.ulid);
      if (blockSize !== undefined) {nextBlockSizeBytesByUlid.set(block.meta.ulid, blockSize);}
      minimumValidTimestamp = Math.max(minimumValidTimestamp, block.meta.maxTime);
      if (!rebuildFingerprints && currentBlockUlids.has(block.meta.ulid)) {continue;}
      for await (const series of iteratePrometheusBlockIndexSeries(index)) {
        nextBlockSeriesFingerprints.add(series.labels);
        processedWorkUnits += 1;
        if (processedWorkUnits % 4_096 === 0) {await yieldToEventLoop();}
      }
    }
    return {
      blocks: nextBlocks,
      blockIndexes: nextBlockIndexes,
      blockSeriesFingerprints: nextBlockSeriesFingerprints,
      blockSizeBytesByUlid: nextBlockSizeBytesByUlid,
      minimumValidTimestamp,
    };
  }

installBlockState(state: PreparedBlockState): void {
    this.runtime.state.blocks = state.blocks;
    this.runtime.state.blockIndexes = state.blockIndexes;
    this.runtime.state.blockSeriesFingerprints = state.blockSeriesFingerprints;
    this.runtime.state.blockSizeBytesByUlid = state.blockSizeBytesByUlid;
    this.runtime.state.minimumValidTimestamp = state.minimumValidTimestamp;
    this.runtime.stats.invalidateTsdbStatus();
  }
}
