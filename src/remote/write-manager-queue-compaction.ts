import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { RemoteWriteQueueJournal } from './write-manager-journal.js';
import type { PendingRequest, QueuedRequest } from './write-manager-types.js';
import {
  displayTarget,
  journalLine,
  queueMemoryItems,
  queuePath,
} from './write-manager-utils.js';
import { log } from '../util/logger.js';

type RemoteWriteJournalCompactionSnapshot = Readonly<{
  journalSize: number;
  references: readonly PendingRequest[];
  highestSentTimestamp: number;
  bootstrappedFingerprint: string | undefined;
}>;

type RemoteWriteJournalCompactionOutput = Readonly<{
  temporaryPath: string;
  rewritten: readonly PendingRequest[];
  size: number;
}>;

function enqueueLine(queued: QueuedRequest): Buffer {
  return journalLine({
    type: 'enqueue',
    id: queued.id,
    ...(queued.shard === undefined ? {} : { shard: queued.shard }),
    body: queued.body.toString('base64'),
    samples: queued.samples,
    histograms: queued.histograms,
    exemplars: queued.exemplars,
    ...(queued.minTimestamp === undefined
      ? {}
      : { minTimestamp: queued.minTimestamp }),
    ...(queued.maxTimestamp === undefined
      ? {}
      : { maxTimestamp: queued.maxTimestamp }),
    protobufMessage: queued.protobufMessage,
    mode: queued.mode,
  });
}

export abstract class RemoteWriteQueueCompaction
  extends RemoteWriteQueueJournal
{
  protected journalCompaction: Promise<void> | undefined;
  private journalCompactionRequested = false;

  private acknowledgementQueue: Promise<void> = Promise.resolve();

  protected async acknowledge(
    queued: QueuedRequest,
    sent = false,
  ): Promise<void> {
    return this.acknowledgeBatch([queued], sent);
  }

  protected async acknowledgeBatch(
    queued: readonly QueuedRequest[],
    sent = false,
  ): Promise<void> {
    const operation = this.acknowledgementQueue.then(() =>
      this.acknowledgeBatchSerialized(queued, sent),
    );
    this.acknowledgementQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async acknowledgeBatchSerialized(
    queued: readonly QueuedRequest[],
    sent: boolean,
  ): Promise<void> {
    await this.withJournalLock(async () => {
      const stillPending = queued.filter((request) =>
        this.pendingIndexById.has(request.id),
      );
      if (stillPending.length === 0) {
        return;
      }
      const records = stillPending.map((request) =>
        journalLine({
          type: 'ack',
          id: request.id,
          ...(!sent || request.maxTimestamp === undefined
            ? {}
            : { sentTimestamp: request.maxTimestamp }),
        }),
      );
      await this.writeJournalBytesUnlocked(Buffer.concat(records));
      for (const request of stillPending) {
        const position = this.pendingIndexById.get(request.id);
        const removed =
          position === undefined ? undefined : this.pending[position];
        if (position === undefined) {
          continue;
        }
        this.pending[position] = undefined;
        this.pendingIndexById.delete(request.id);
        this.pendingById.delete(request.id);
        this.pendingTombstones += 1;
        if (removed) {
          this.onPendingReferenceRemoved(removed);
        }
        if (removed?.body) {
          this.pendingMemorySamples = Math.max(
            0,
            this.pendingMemorySamples - removed.samples - removed.histograms,
          );
          this.pendingMemoryItems = Math.max(
            0,
            this.pendingMemoryItems - queueMemoryItems(removed),
          );
          this.pendingMemoryBytes = Math.max(
            0,
            this.pendingMemoryBytes - removed.body.length,
          );
        }
        if (removed) {
          this.pendingJournalBytes = Math.max(
            0,
            this.pendingJournalBytes - removed.journalLength,
          );
          this.pendingSamples = Math.max(
            0,
            this.pendingSamples - removed.samples - removed.histograms,
          );
        }
        if (sent && request.maxTimestamp !== undefined) {
          this.highestSentTimestamp = Math.max(
            this.highestSentTimestamp,
            request.maxTimestamp,
          );
        }
      }
      this.compactPendingReferencesIfNeeded();
      this.finishRecoveredQueueDrainIfIdle();
    });
    if (this.shouldScheduleJournalCompaction()) {
      this.scheduleJournalCompaction();
    }
  }

  protected compactedJournalSize(): number {
    return (
      this.pendingJournalBytes +
      (this.highestSentTimestamp > 0
        ? journalLine({ type: 'sent', timestamp: this.highestSentTimestamp })
            .length
        : 0) +
      (this.bootstrappedFingerprint === undefined
        ? 0
        : journalLine({
            type: 'bootstrap',
            fingerprint: this.bootstrappedFingerprint,
          }).length)
    );
  }

  protected async compactJournal(): Promise<void> {
    const current = this.journalCompaction;
    if (current) {
      return current;
    }
    const operation = this.compactJournalFromSnapshot();
    this.journalCompaction = operation;
    let succeeded = false;
    try {
      await operation;
      succeeded = true;
    } finally {
      if (this.journalCompaction === operation) {
        this.journalCompaction = undefined;
        const requested = this.journalCompactionRequested;
        this.journalCompactionRequested = false;
        if (succeeded && requested && this.shouldScheduleJournalCompaction()) {
          this.scheduleJournalCompaction();
        }
      }
    }
  }

  protected scheduleJournalCompaction(): void {
    if (this.journalCompaction) {
      this.journalCompactionRequested = true;
      return;
    }
    void this.compactJournal().catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      log(
        'error',
        [
          'Remote write queue for',
          displayTarget(this.config),
          'could not compact its journal:',
          reason,
        ].join(' '),
      );
    });
  }

  private async compactJournalFromSnapshot(): Promise<void> {
    const snapshot = await this.withJournalLock(
      async (): Promise<RemoteWriteJournalCompactionSnapshot> =>
        Object.freeze({
          journalSize: this.journalSize,
          references: Object.freeze(
            this.pending.filter(
              (queued): queued is PendingRequest => queued !== undefined,
            ),
          ),
          highestSentTimestamp: this.highestSentTimestamp,
          bootstrappedFingerprint: this.bootstrappedFingerprint,
        }),
    );
    const output = await this.createCompactedJournal(snapshot);
    if (!output) {
      return;
    }
    let applied = false;
    try {
      // Copy the journal tail while writers continue appending. Only the
      // remaining tail needs the journal lock during the final swap.
      const copiedThrough = await this.withJournalLock(
        async () => this.journalSize,
      );
      await this.copyJournalTail(
        output.temporaryPath,
        snapshot.journalSize,
        copiedThrough,
      );
      applied = await this.withJournalLock(async () => {
        const current = await this.reconcileCompactedJournal(
          output,
          snapshot,
          copiedThrough,
        );
        await this.replaceJournalWithCompactedOutput(current);
        return true;
      });
    } finally {
      if (!applied) {
        await rm(output.temporaryPath, { force: true }).catch(() => undefined);
      }
    }
    if (applied) {
      return;
    }
  }

  private async reconcileCompactedJournal(
    output: RemoteWriteJournalCompactionOutput,
    snapshot: RemoteWriteJournalCompactionSnapshot,
    copiedThrough: number,
  ): Promise<RemoteWriteJournalCompactionOutput> {
    const current = this.pending.filter(
      (entry): entry is PendingRequest => entry !== undefined,
    );
    const rewrittenById = new Map(
      output.rewritten.map((entry) => [entry.id, entry]),
    );
    await this.copyJournalTail(
      output.temporaryPath,
      copiedThrough,
      this.journalSize,
      true,
    );
    const rewritten = current.map((reference) => {
      const existing = rewrittenById.get(reference.id);
      if (existing) {
        return existing;
      }
      if (reference.journalOffset < snapshot.journalSize) {
        throw new Error('Remote write queue journal changed during compaction');
      }
      return Object.freeze({
        ...reference,
        journalOffset:
          output.size + reference.journalOffset - snapshot.journalSize,
      });
    });
    return Object.freeze({
      ...output,
      size: output.size + this.journalSize - snapshot.journalSize,
      rewritten: Object.freeze(rewritten),
    });
  }

  private async copyJournalTail(
    path: string,
    start: number,
    end: number,
    sync = false,
  ): Promise<void> {
    if (end < start) {
      throw new Error('Remote write queue journal shrank during compaction');
    }
    const destination = await open(path, 'a');
    try {
      if (end > start) {
        await this.withJournalRead(async (source) => {
          const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end - start));
          for (let offset = start; offset < end;) {
            const { bytesRead } = await source.read(
              buffer,
              0,
              Math.min(buffer.length, end - offset),
              offset,
            );
            if (bytesRead === 0) {
              throw new Error('Remote write queue journal tail is truncated');
            }
            await destination.writeFile(buffer.subarray(0, bytesRead));
            offset += bytesRead;
          }
        });
      }
      if (sync) {
        await destination.sync();
      }
    } finally {
      await destination.close();
    }
  }

  private async createCompactedJournal(
    snapshot: RemoteWriteJournalCompactionSnapshot,
  ): Promise<RemoteWriteJournalCompactionOutput | undefined> {
    if (!this.handle) {
      return undefined;
    }
    const path = queuePath(this.directory, this.config);
    const temporaryPath = `${path}.tmp-${randomUUID()}`;
    const replacement = await open(temporaryPath, 'wx');
    const rewritten: PendingRequest[] = [];
    let size = 0;
    try {
      for (const reference of snapshot.references) {
        const queued = await this.readPending(reference);
        const line = enqueueLine(queued);
        await replacement.writeFile(line);
        rewritten.push(
          Object.freeze({
            id: queued.id,
            ...(queued.shard === undefined ? {} : { shard: queued.shard }),
            ...(reference.body === undefined ? {} : { body: reference.body }),
            samples: queued.samples,
            histograms: queued.histograms,
            exemplars: queued.exemplars,
            ...(queued.minTimestamp === undefined
              ? {}
              : { minTimestamp: queued.minTimestamp }),
            ...(queued.maxTimestamp === undefined
              ? {}
              : { maxTimestamp: queued.maxTimestamp }),
            protobufMessage: queued.protobufMessage,
            mode: queued.mode,
            decompressedBytes: reference.decompressedBytes,
            journalOffset: size,
            journalLength: line.length,
          }),
        );
        size += line.length;
      }
      if (snapshot.highestSentTimestamp > 0) {
        const line = journalLine({
          type: 'sent',
          timestamp: snapshot.highestSentTimestamp,
        });
        await replacement.writeFile(line);
        size += line.length;
      }
      if (snapshot.bootstrappedFingerprint !== undefined) {
        const line = journalLine({
          type: 'bootstrap',
          fingerprint: snapshot.bootstrappedFingerprint,
        });
        await replacement.writeFile(line);
        size += line.length;
      }
      await replacement.sync();
      await this.closeReplacementJournal(replacement);
      return Object.freeze({
        temporaryPath,
        rewritten: Object.freeze(rewritten),
        size,
      });
    } catch (error) {
      await this.closeReplacementJournal(replacement).catch(() => undefined);
      await this.reopenActiveJournalAfterCompactionFailure().catch(
        () => undefined,
      );
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  protected closeReplacementJournal(
    handle: Awaited<ReturnType<typeof open>>,
  ): Promise<void> {
    return handle.close();
  }

  private async reopenActiveJournalAfterCompactionFailure(): Promise<void> {
    const path = queuePath(this.directory, this.config);
    await this.withJournalLock(async () => {
      await this.beginJournalRewrite();
      try {
        const activeHandle = this.handle;
        this.handle = undefined;
        await activeHandle?.close();
        this.handle = await open(path, 'a+');
      } finally {
        try {
          if (!this.handle) {
            this.handle = await open(path, 'a+');
          }
        } finally {
          this.endJournalRewrite();
        }
      }
    });
  }

  private async replaceJournalWithCompactedOutput(
    output: RemoteWriteJournalCompactionOutput,
  ): Promise<void> {
    const currentHandle = this.handle;
    if (!currentHandle) {
      return;
    }
    const path = queuePath(this.directory, this.config);
    let renamed = false;
    let rewriteStarted = false;
    try {
      await this.beginJournalRewrite();
      rewriteStarted = true;
      await currentHandle.close();
      this.handle = undefined;
      await rename(output.temporaryPath, path);
      renamed = true;
      this.replacePendingReferences(output.rewritten);
      this.pendingJournalBytes = output.rewritten.reduce(
        (total, queued) => total + queued.journalLength,
        0,
      );
      const directoryHandle = await open(dirname(path), 'r');
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
      this.handle = await open(path, 'a+');
      this.journalSize = output.size;
    } catch (error) {
      const activeHandle = this.handle;
      this.handle = undefined;
      await activeHandle?.close().catch(() => undefined);
      await rm(output.temporaryPath, { force: true }).catch(() => undefined);
      if (renamed) {
        this.replacePendingReferences(output.rewritten);
        this.pendingJournalBytes = output.rewritten.reduce(
          (total, queued) => total + queued.journalLength,
          0,
        );
        this.journalSize = output.size;
      }
      this.handle = await open(path, 'a+');
      throw error;
    } finally {
      if (rewriteStarted) {
        this.endJournalRewrite();
      }
    }
  }

  protected replacePendingReferences(
    rewritten: readonly PendingRequest[],
  ): void {
    this.pending.length = 0;
    this.pendingById.clear();
    this.pendingIndexById.clear();
    this.pendingTombstones = 0;
    for (const queued of rewritten) {
      const index = this.pending.length;
      this.pending.push(queued);
      this.pendingById.set(queued.id, queued);
      this.pendingIndexById.set(queued.id, index);
    }
    this.onPendingReferencesReplaced(rewritten);
  }

  protected compactPendingReferencesIfNeeded(): void {
    if (this.pendingById.size === 0) {
      this.pending.length = 0;
      this.pendingTombstones = 0;
      this.onPendingReferencesReplaced([]);
      return;
    }
    if (
      this.pendingTombstones < 256 ||
      this.pendingTombstones < this.pendingById.size
    ) {
      return;
    }
    const retained = this.pending.filter(
      (queued): queued is PendingRequest => queued !== undefined,
    );
    this.replacePendingReferences(retained);
  }
}
