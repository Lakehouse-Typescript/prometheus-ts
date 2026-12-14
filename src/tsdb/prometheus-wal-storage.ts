import { createHash } from 'node:crypto';
import { mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { log } from '../util/logger.js';
import type { Exemplar } from '../model/exemplar.js';
import type { Label } from '../model/labels.js';
import type { StoredMetricMetadata } from '../model/metadata.js';
import type { MemorySnapshot, MemorySnapshotData } from './memory-snapshot.js';
import { writeMemorySnapshot } from './memory-snapshot.js';
import type { WalReplayStatus } from './wal-replay-status.js';
import { crc32c, defaultSegmentSize, fragmentHeaderSize, pageSize, segmentName, type NativeReadResult, type NativeWalReplay } from './prometheus-wal-primitives.js';
import { assertDenseArray, encodeAppendRecords } from './prometheus-wal-record-encode.js';
import { cleanupInterruptedWalRepairs, maybeRepairTail } from './prometheus-wal-repair.js';
import { readNativeWal } from './prometheus-wal-replay.js';
import { normalizeWalSegmentNames } from './prometheus-wal-fragments.js';
import { metadataIdentity, readOrCreateWalGeneration, syncDirectory, writeMetadataSidecar } from './prometheus-wal-metadata.js';
import type { Sample } from '../model/sample.js';

function encodedFramedLength(recordLength: number, initialPageUsed: number): number {
  let remaining = recordLength;
  let pageUsed = initialPageUsed;
  let total = 0;
  while (remaining > 0) {
    const available = pageSize - pageUsed;
    if (available <= fragmentHeaderSize) {
      total += available;
      pageUsed = 0;
      continue;
    }
    const payloadLength = Math.min(remaining, available - fragmentHeaderSize);
    const written = fragmentHeaderSize + payloadLength;
    total += written;
    pageUsed += written;
    remaining -= payloadLength;
    if (pageUsed === pageSize) {pageUsed = 0;}
  }
  return total;
}

export class PrometheusWriteAheadLog {
  private directory: string;
  private handle: Awaited<ReturnType<typeof open>>;
  private segmentIndex: number;
  private readonly generation: string;
  private readonly page = Buffer.alloc(pageSize);
  private pageBaseOffset: number;
  private pageUsed: number;
  private persistedPageUsed: number;
  private nextRef: { value: bigint };
  private readonly seriesRefs: Map<string, bigint>;
  private readonly seriesLabels: Map<bigint, readonly Label[]>;
  private readonly walReplayStatus: WalReplayStatus | undefined;
  private metadata: StoredMetricMetadata[];
  private failed = false;

  private constructor(
    directory: string,
    handle: Awaited<ReturnType<typeof open>>,
    segmentIndex: number,
    generation: string,
    pageBaseOffset: number,
    pageUsed: number,
    persistedPageUsed: number,
    replay: NativeReadResult,
    walReplayStatus?: WalReplayStatus,
  ) {
    this.directory = directory;
    this.handle = handle;
    this.segmentIndex = segmentIndex;
    this.generation = generation;
    this.pageBaseOffset = pageBaseOffset;
    this.pageUsed = pageUsed;
    this.persistedPageUsed = persistedPageUsed;
    this.nextRef = { value: replay.nextSeriesRef };
    this.seriesRefs = new Map(replay.seriesRefs);
    this.seriesLabels = new Map(replay.seriesLabels);
    this.walReplayStatus = walReplayStatus;
    this.metadata = [...replay.replayMetadata];
  }

  static async open(
    directory: string,
    walReplayStatus?: WalReplayStatus,
    snapshot?: MemorySnapshot,
    onReplaySample?: (sample: Sample) => void,
  ): Promise<Readonly<{ wal: PrometheusWriteAheadLog; replay: NativeWalReplay }>> {
    await mkdir(directory, { recursive: true });
    await cleanupInterruptedWalRepairs(directory);
    const generation = await readOrCreateWalGeneration(directory);
    const replay = await readNativeWal(directory, true, walReplayStatus, snapshot, generation, onReplaySample);
    await maybeRepairTail(replay.repair);
    if (replay.repair) {walReplayStatus?.recordCorruptionRecovery();}
    await normalizeWalSegmentNames(directory);
    const segmentIndex = replay.lastSegmentIndex;
    const path = join(directory, segmentName(segmentIndex));
    let handle;
    try {
      handle = await open(path, 'r+');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
      handle = await open(path, 'wx+');
      await syncDirectory(directory);
    }
    try {
      const info = await handle.stat();
      const pageBaseOffset = Math.floor(info.size / pageSize) * pageSize;
      const pageUsed = info.size - pageBaseOffset;
      const page = Buffer.alloc(pageSize);
      if (pageUsed > 0) {
        const read = await handle.read(page, 0, pageUsed, pageBaseOffset);
        if (read.bytesRead !== pageUsed) {throw new Error('Could not restore the active Prometheus WAL page');}
      }
      const wal = new PrometheusWriteAheadLog(
        directory,
        handle,
        segmentIndex,
        generation,
        pageBaseOffset,
        pageUsed,
        pageUsed,
        replay,
        walReplayStatus,
      );
      wal.page.set(page);
      return Object.freeze({
        wal,
        replay: Object.freeze({
          replay: replay.replay,
          replayExemplars: replay.replayExemplars,
          replayMetadata: replay.replayMetadata,
        }),
      });
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  async append(samples: readonly Sample[], exemplars: readonly Exemplar[] = [], metadata: readonly StoredMetricMetadata[] = []): Promise<void> {
    await this.appendBatched(samples, exemplars, metadata);
  }

  async appendBatched(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[] = [],
    metadata: readonly StoredMetricMetadata[] = [],
  ): Promise<void> {
    if (this.failed) {throw new Error('Prometheus WAL is unusable after an earlier write failure');}
    const sampleInputs = samples.slice();
    const exemplarInputs = exemplars.slice();
    const metadataInputs = metadata.slice();
    await assertDenseArray(sampleInputs, 'sample');
    await assertDenseArray(exemplarInputs, 'exemplar');
    await assertDenseArray(metadataInputs, 'metadata');
    if (sampleInputs.length === 0 && exemplarInputs.length === 0 && metadataInputs.length === 0) {return;}
    const checkpoint = {
      segmentIndex: this.segmentIndex,
      pageBaseOffset: this.pageBaseOffset,
      pageUsed: this.pageUsed,
      page: Buffer.from(this.page),
      nextRef: this.nextRef.value,
      seriesRefs: new Map(this.seriesRefs),
      seriesLabels: new Map(this.seriesLabels),
      metadata: [...this.metadata],
    };
    try {
      const batchSize = 256;
      const writeBatches = async <T>(
        values: readonly T[],
        writeBatch: (batch: readonly T[]) => readonly Buffer[],
      ): Promise<void> => {
        let processed = 0;
        for (let offset = 0; offset < values.length; offset += batchSize) {
          const batch = values.slice(offset, offset + batchSize);
          for (const record of writeBatch(batch)) {await this.writeRecord(record);}
          processed += batch.length;
          if (processed % 4_096 === 0) {await yieldToEventLoop();}
        }
      };
      await writeBatches(sampleInputs, (batch) => encodeAppendRecords(batch, [], [], this.seriesRefs, this.seriesLabels, this.nextRef));
      await writeBatches(exemplarInputs, (batch) => encodeAppendRecords([], batch, [], this.seriesRefs, this.seriesLabels, this.nextRef));
      await writeBatches(metadataInputs, (batch) => encodeAppendRecords([], [], batch, this.seriesRefs, this.seriesLabels, this.nextRef));
      await this.sync();
      if (metadataInputs.length > 0) {
        const merged = new Map(this.metadata.map((entry) => [metadataIdentity(entry), entry]));
        for (const entry of metadataInputs) {merged.set(metadataIdentity(entry), entry);}
        this.metadata = [...merged.values()];
        try {
          await writeMetadataSidecar(this.directory, this.metadata);
        } catch (error) {
          this.walReplayStatus?.recordMetadataSourceSidecarWriteFailure();
          const reason = error instanceof Error ? error.message : String(error);
          log('warn', `WAL metadata is durable, but could not persist its source sidecar in ${JSON.stringify(this.directory)}; the append remains committed: ${reason}`);
        }
      }
    } catch (error) {
      try {
        await this.rollbackAppend(checkpoint);
        this.failed = false;
      } catch (rollbackError) {
        this.failed = true;
        throw new AggregateError([error, rollbackError], 'Unable to recover after a Prometheus WAL append failed');
      }
      throw error;
    }
  }

  async sync(): Promise<void> {
    await this.persistCurrentPage();
    await this.handle.sync();
  }

  async createMemorySnapshot(path: string, data: MemorySnapshotData): Promise<void> {
    if (this.failed) {throw new Error('Prometheus WAL is unusable after an earlier write failure');}
    await this.sync();
    const offset = this.pageBaseOffset + this.pageUsed;
    const segmentBytes = await readFile(join(this.directory, segmentName(this.segmentIndex)));
    if (offset > segmentBytes.length) {throw new Error('Prometheus WAL snapshot position exceeds its segment size');}
    const series = [...this.seriesLabels].map(([ref, labels]) => Object.freeze({ ref: ref.toString(), labels }));
    const snapshot: MemorySnapshot = Object.freeze({
      version: 1,
      generation: this.generation,
      segmentIndex: this.segmentIndex,
      offset,
      segmentChecksum: createHash('sha256').update(segmentBytes.subarray(0, offset)).digest('hex'),
      nextSeriesRef: this.nextRef.value.toString(),
      series: Object.freeze(series),
      samples: Object.freeze([...data.samples]),
      exemplars: Object.freeze([...data.exemplars]),
      metadata: Object.freeze([...data.metadata]),
    });
    await writeMemorySnapshot(path, snapshot);
  }

  async close(): Promise<void> {
    const errors: unknown[] = [];
    if (!this.failed) {
      try {
        await this.sync();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this.handle.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) {throw errors[0];}
    if (errors.length > 1) {throw new AggregateError(errors, 'Unable to close Prometheus WAL cleanly');}
  }

  get filename(): string {
    return this.directory;
  }

  rebindDirectory(directory: string): void {
    this.directory = directory;
  }

  private async persistCurrentPage(): Promise<void> {
    if (this.pageUsed <= this.persistedPageUsed) {return;}
    const result = await this.handle.write(
      this.page,
      this.persistedPageUsed,
      this.pageUsed - this.persistedPageUsed,
      this.pageBaseOffset + this.persistedPageUsed,
    );
    if (result.bytesWritten !== this.pageUsed - this.persistedPageUsed) {throw new Error('Short write while persisting Prometheus WAL page');}
    this.persistedPageUsed = this.pageUsed;
  }

  private async rollbackAppend(checkpoint: Readonly<{
    segmentIndex: number;
    pageBaseOffset: number;
    pageUsed: number;
    page: Buffer;
    nextRef: bigint;
    seriesRefs: Map<string, bigint>;
    seriesLabels: Map<bigint, readonly Label[]>;
    metadata: StoredMetricMetadata[];
  }>): Promise<void> {
    await this.handle.close().catch(() => undefined);
    const entries = await readdir(this.directory, { withFileTypes: true });
    let removedSegment = false;
    for (const entry of entries) {
      if (!entry.isFile() || !/^\d{8}$/u.test(entry.name) || Number(entry.name) <= checkpoint.segmentIndex) {continue;}
      await rm(join(this.directory, entry.name), { force: true });
      removedSegment = true;
    }
    const restoredHandle = await open(join(this.directory, segmentName(checkpoint.segmentIndex)), 'r+');
    this.handle = restoredHandle;
    try {
      await restoredHandle.truncate(checkpoint.pageBaseOffset + checkpoint.pageUsed);
      await restoredHandle.sync();
    } catch (error) {
      await restoredHandle.close();
      throw error;
    }
    if (removedSegment) {await syncDirectory(this.directory);}
    this.segmentIndex = checkpoint.segmentIndex;
    this.pageBaseOffset = checkpoint.pageBaseOffset;
    this.pageUsed = checkpoint.pageUsed;
    this.persistedPageUsed = checkpoint.pageUsed;
    this.page.set(checkpoint.page);
    this.nextRef.value = checkpoint.nextRef;
    this.seriesRefs.clear();
    for (const [key, value] of checkpoint.seriesRefs) {this.seriesRefs.set(key, value);}
    this.seriesLabels.clear();
    for (const [key, value] of checkpoint.seriesLabels) {this.seriesLabels.set(key, value);}
    this.metadata = [...checkpoint.metadata];
  }

  private async flushFullPage(): Promise<void> {
    await this.persistCurrentPage();
    this.pageBaseOffset += pageSize;
    this.pageUsed = 0;
    this.persistedPageUsed = 0;
    this.page.fill(0);
  }

  private async writeBytes(bytes: Buffer): Promise<void> {
    let offset = 0;
    while (offset < bytes.length) {
      const available = pageSize - this.pageUsed;
      const length = Math.min(available, bytes.length - offset);
      bytes.copy(this.page, this.pageUsed, offset, offset + length);
      this.pageUsed += length;
      offset += length;
      if (this.pageUsed === pageSize) {await this.flushFullPage();}
    }
  }

  private async writeRecord(record: Buffer): Promise<void> {
    const segmentBytes = this.pageBaseOffset + this.pageUsed;
    const framedBytes = encodedFramedLength(record.length, this.pageUsed);
    if (segmentBytes > 0 && segmentBytes + framedBytes > defaultSegmentSize) {await this.rollSegment();}
    let offset = 0;
    let first = true;
    while (offset < record.length) {
      if (pageSize - this.pageUsed <= fragmentHeaderSize) {
        await this.writeBytes(Buffer.alloc(pageSize - this.pageUsed));
      }
      const available = pageSize - this.pageUsed;
      const payloadLength = Math.min(record.length - offset, available - fragmentHeaderSize);
      const last = offset + payloadLength === record.length;
      let fragmentType: number;
      if (first) {
        fragmentType = last ? 1 : 2;
      } else {
        fragmentType = last ? 4 : 3;
      }
      const fragment = record.subarray(offset, offset + payloadLength);
      const header = Buffer.allocUnsafe(fragmentHeaderSize);
      header[0] = fragmentType;
      header.writeUInt16BE(payloadLength, 1);
      header.writeUInt32BE(crc32c(fragment), 3);
      await this.writeBytes(header);
      await this.writeBytes(fragment);
      offset += payloadLength;
      first = false;
    }
  }

  private async rollSegment(): Promise<void> {
    const currentSize = this.pageBaseOffset + this.pageUsed;
    if (this.pageUsed > 0) {await this.writeBytes(Buffer.alloc(pageSize - this.pageUsed));}
    if (currentSize < defaultSegmentSize) {
      const zeroes = Buffer.alloc(Math.min(1024 * 1024, defaultSegmentSize));
      while (this.pageBaseOffset < defaultSegmentSize) {
        const remaining = defaultSegmentSize - this.pageBaseOffset;
        const length = Math.min(remaining, zeroes.length);
        const result = await this.handle.write(zeroes, 0, length, this.pageBaseOffset);
        if (result.bytesWritten !== length) {throw new Error('Short write while filling Prometheus WAL segment');}
        this.pageBaseOffset += length;
      }
      this.pageUsed = 0;
      this.persistedPageUsed = 0;
      this.page.fill(0);
    } else {
      await this.persistCurrentPage();
    }
    await this.handle.sync();
    await this.handle.close();
    this.segmentIndex += 1;
    const path = join(this.directory, segmentName(this.segmentIndex));
    this.handle = await open(path, 'wx+');
    this.pageBaseOffset = 0;
    this.pageUsed = 0;
    this.persistedPageUsed = 0;
    this.page.fill(0);
    await syncDirectory(this.directory);
  }
}

export async function readPrometheusWriteAheadLog(directory: string): Promise<NativeWalReplay> {
  const result = await readNativeWal(directory, false);
  return Object.freeze({ replay: result.replay, replayExemplars: result.replayExemplars, replayMetadata: result.replayMetadata });
}

export async function writePrometheusWriteAheadLog(
  directory: string,
  samples: readonly Sample[],
  exemplars: readonly Exemplar[] = [],
  metadata: readonly StoredMetricMetadata[] = [],
): Promise<void> {
  await mkdir(directory, { recursive: true });
  const opened = await PrometheusWriteAheadLog.open(directory);
  try {
    await opened.wal.append(samples, exemplars, metadata);
  } finally {
    await opened.wal.close();
  }
}

