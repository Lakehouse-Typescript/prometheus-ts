import {
  DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES,
  DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES,
} from '../config/index.js';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { PendingRequest, QueuedRequest, RequestSettings } from './write-manager-types.js';
import { displayTarget, journalLine, queueMemoryItems, queuePath, responseResult, sendRequest, waitForRetry } from './write-manager-utils.js';
import { mergeRemoteWriteRequests } from './write-encode-protobuf.js';
import { RemoteWriteQueueJournal } from './write-manager-journal.js';
import { queuedRequestItemCount, RemoteWriteQueueScheduler } from './write-manager-scheduler.js';
import { open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { log } from '../util/logger.js';

type RemoteWriteJournalCompactionSnapshot = Readonly<{
  revision: number;
  references: readonly PendingRequest[];
  highestSentTimestamp: number;
  bootstrappedFingerprint: string | undefined;
}>;

type RemoteWriteJournalCompactionOutput = Readonly<{
  temporaryPath: string;
  rewritten: readonly PendingRequest[];
  size: number;
}>;

type TransientMemoryWaiter = {
  bytes: number;
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  abort: () => void;
};

const remoteWriteBatchMemoryMultiplier = 4;

export class RemoteWriteQueue extends RemoteWriteQueueJournal {
  private acknowledgementQueue: Promise<void> = Promise.resolve();
  private journalCompaction: Promise<void> | undefined;
  private journalCompactionRequested = false;
  private readonly scheduler = new RemoteWriteQueueScheduler();
  private readonly transientMemoryWaiters: TransientMemoryWaiter[] = [];
  private transientMemoryBytesReserved = 0;
  private maximumWorkerCount = 1;
  private activeWorkerCount = 1;

  protected onPendingReferenceEnqueued(queued: PendingRequest): void {
    this.scheduler.add(queued);
    this.updateActiveWorkerCount();
  }

  protected onPendingReferenceRemoved(queued: PendingRequest): void {
    this.scheduler.remove(queued, this.pending);
    this.updateActiveWorkerCount();
  }

  protected onPendingReferencesReplaced(_queued: readonly PendingRequest[]): void {
    this.scheduler.replaceAll(this.pending);
    this.updateActiveWorkerCount();
  }

  start(): void {
    if (this.running) {return;}
    if (!this.handle || !this.settings) {throw new Error('Remote write queue has not been prepared');}
    this.running = true;
    this.controller = new AbortController();
    this.worker = this.run(this.controller.signal);
  }

  protected async run(signal: AbortSignal): Promise<void> {
    this.maximumWorkerCount = Math.min(256, Math.max(1, this.config.queueConfig.maxShards ?? 1));
    this.activeWorkerCount = Math.min(
      this.maximumWorkerCount,
      Math.max(1, this.config.queueConfig.minShards ?? 1),
    );
    await Promise.all(Array.from(
      { length: this.maximumWorkerCount },
      (_unused, workerIndex) => this.runWorker(signal, workerIndex),
    ));
  }

  private async runWorker(signal: AbortSignal, workerIndex: number): Promise<void> {
    while (this.running && !signal.aborted) {
      this.updateActiveWorkerCount();
      if (workerIndex >= this.activeWorkerCount) {
        await this.waitForWorkerActivation(workerIndex, signal);
        continue;
      }
      const reference = this.scheduler.takeReady();
      if (!reference) {
        await this.waitForQueueRequest();
        continue;
      }
      const shard = reference.shard ?? 0;
      try {
        const references = await this.collectBatch(reference, signal);
        const releaseMemory = await this.acquireTransientMemory(
          this.transientMemoryReservationBytes(references),
          signal,
        );
        try {
          if (signal.aborted) {continue;}
          const queuedRequests: QueuedRequest[] = [];
          for (const queuedReference of references) {
            const queued = await this.readQueuedWithRetry(queuedReference, signal);
            if (!queued) {break;}
            queuedRequests.push(queued);
          }
          if (queuedRequests.length !== references.length) {continue;}
          const merged = queuedRequests.length > 1
            ? await this.mergeQueuedRequests(queuedRequests, signal)
            : queuedRequests[0];
          const inFlightBytes = queuedRequests.reduce((total, queued) => total + queued.body.length, 0)
            + (merged && !queuedRequests.some((queued) => queued.body === merged.body) ? merged.body.length : 0);
          this.inFlightRequestBytes += inFlightBytes;
          try {
            if (merged) {
              await this.sendQueuedWithRetry(merged, signal, queuedRequests);
            } else {
              for (const queued of queuedRequests) {
                await this.sendQueuedWithRetry(queued, signal, [queued]);
              }
            }
          } finally {
            this.inFlightRequestBytes = Math.max(0, this.inFlightRequestBytes - inFlightBytes);
          }
        } finally {
          releaseMemory();
        }
      } finally {
        this.scheduler.release(shard);
        this.updateActiveWorkerCount();
        this.wakeQueueWorkers();
      }
    }
  }

  private updateActiveWorkerCount(): void {
    const maximum = Math.max(1, this.maximumWorkerCount);
    const minimum = Math.min(maximum, Math.max(1, this.config.queueConfig.minShards ?? 1));
    const requested = Math.min(maximum, Math.max(minimum,
      this.scheduler.readyShardCount + this.scheduler.activeShardCount));
    if (requested === this.activeWorkerCount) {return;}
    this.activeWorkerCount = requested;
    this.wakeQueueWorkers();
  }

  private waitForWorkerActivation(workerIndex: number, signal: AbortSignal): Promise<void> {
    if (workerIndex < this.activeWorkerCount || signal.aborted) {return Promise.resolve();}
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        this.wakeWorkers.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      this.wakeWorkers.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      if (workerIndex < this.activeWorkerCount || signal.aborted) {wake();}
    });
  }

  private async collectBatch(first: PendingRequest, signal: AbortSignal): Promise<readonly PendingRequest[]> {
    const selected = [first];
    let itemCount = queuedRequestItemCount(first);
    const maximumItems = this.config.queueConfig.maxSamplesPerSend;
    const deadlineMs = this.config.queueConfig.batchSendDeadlineMs ?? 0;
    const maxInFlightBytes = this.config.queueConfig.maxInFlightBytes
      ?? DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES;
    const maximumBatchJournalBytes = Math.max(1, Math.floor(
      maxInFlightBytes / remoteWriteBatchMemoryMultiplier,
    ));
    if (deadlineMs <= 0 || itemCount === 0 || itemCount >= maximumItems
      || first.journalLength >= maximumBatchJournalBytes
      || first.decompressedBytes >= maximumBatchJournalBytes) {return selected;}
    const deadline = performance.now() + deadlineMs;
    const maximumRequests = 64;
    let batchJournalBytes = first.journalLength;
    let batchDecompressedBytes = first.decompressedBytes;
    while (!signal.aborted && itemCount < maximumItems && selected.length < maximumRequests) {
      const selection = this.scheduler.selectAdditionalBatchRequests(
        first.shard ?? 0,
        selected.length,
        maximumItems - itemCount,
        maximumBatchJournalBytes - batchJournalBytes,
        maximumBatchJournalBytes - batchDecompressedBytes,
        maximumRequests - selected.length,
      );
      if (selection.requests.length > 0) {
        selected.push(...selection.requests);
        itemCount += selection.requests.reduce((total, request) => total + queuedRequestItemCount(request), 0);
        batchJournalBytes += selection.requests.reduce((total, request) => total + request.journalLength, 0);
        batchDecompressedBytes += selection.requests.reduce((total, request) => total + request.decompressedBytes, 0);
        continue;
      }
      if (selection.blockedByLimit) {break;}
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {break;}
      await this.waitForQueueChange(remainingMs, signal);
    }
    return selected;
  }

  private transientMemoryReservationBytes(references: readonly PendingRequest[]): number {
    const journalBytes = references.reduce(
      (total, reference) => total + reference.journalLength,
      0,
    );
    if (references.length <= 1) {return journalBytes;}
    const decompressedBytes = references.reduce(
      (total, reference) => total + reference.decompressedBytes,
      0,
    );
    return Math.max(journalBytes, decompressedBytes) * remoteWriteBatchMemoryMultiplier;
  }

  private acquireTransientMemory(bytes: number, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve(() => undefined);
        return;
      }
      let waiter: TransientMemoryWaiter;
      const abort = (): void => {
        const index = this.transientMemoryWaiters.indexOf(waiter);
        if (index < 0) {return;}
        this.transientMemoryWaiters.splice(index, 1);
        signal.removeEventListener('abort', abort);
        resolve(() => undefined);
        this.grantTransientMemoryWaiters();
      };
      waiter = { bytes, signal, resolve, abort };
      this.transientMemoryWaiters.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      this.grantTransientMemoryWaiters();
    });
  }

  private grantTransientMemoryWaiters(): void {
    const maximumBytes = this.config.queueConfig.maxInFlightBytes
      ?? DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES;
    while (this.transientMemoryWaiters.length > 0) {
      const waiter = this.transientMemoryWaiters[0]!;
      if (waiter.signal.aborted) {
        this.transientMemoryWaiters.shift();
        waiter.signal.removeEventListener('abort', waiter.abort);
        waiter.resolve(() => undefined);
        continue;
      }
      const mayExceedLimitAlone = this.transientMemoryBytesReserved === 0
        && waiter.bytes > maximumBytes;
      if (!mayExceedLimitAlone
        && this.transientMemoryBytesReserved + waiter.bytes > maximumBytes) {return;}
      this.transientMemoryWaiters.shift();
      waiter.signal.removeEventListener('abort', waiter.abort);
      this.transientMemoryBytesReserved += waiter.bytes;
      let released = false;
      waiter.resolve(() => {
        if (released) {return;}
        released = true;
        this.transientMemoryBytesReserved = Math.max(0, this.transientMemoryBytesReserved - waiter.bytes);
        this.grantTransientMemoryWaiters();
      });
    }
  }

  private waitForQueueChange(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (milliseconds <= 0 || signal.aborted) {return Promise.resolve();}
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = (): void => {
        clearTimeout(timer);
        this.wakeWorkers.delete(finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      timer = setTimeout(finish, milliseconds);
      timer.unref();
      this.wakeWorkers.add(finish);
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) {finish();}
    });
  }

  private async mergeQueuedRequests(
    requests: readonly QueuedRequest[],
    signal: AbortSignal,
  ): Promise<QueuedRequest | undefined> {
    try {
      const encoded = await mergeRemoteWriteRequests(requests, () => {
        if (signal.aborted) {throw signal.reason ?? new Error('Remote write queue stopped');}
      }, Math.max(1, Math.floor(
        (this.config.queueConfig.maxInFlightBytes ?? DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES)
          / remoteWriteBatchMemoryMultiplier,
      )));
      if (!encoded) {return undefined;}
      const first = requests[0]!;
      return Object.freeze({
        id: first.id,
        ...(first.shard === undefined ? {} : { shard: first.shard }),
        body: encoded.body,
        samples: encoded.samples,
        histograms: encoded.histograms,
        exemplars: encoded.exemplars,
        ...(encoded.minTimestamp === undefined ? {} : { minTimestamp: encoded.minTimestamp }),
        ...(encoded.maxTimestamp === undefined ? {} : { maxTimestamp: encoded.maxTimestamp }),
        protobufMessage: first.protobufMessage,
        mode: first.mode,
      });
    } catch (error) {
      if (!signal.aborted) {
        log('warn', `Remote write queue for ${displayTarget(this.config)} could not combine queued requests; sending them separately: ${error instanceof Error ? error.message : String(error)}`);
      }
      return undefined;
    }
  }

  private waitForQueueRequest(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.wakeWorkers.add(resolve);
      if (this.scheduler.hasReady) {
        this.wakeWorkers.delete(resolve);
        resolve();
      }
    });
  }

  private async readQueuedWithRetry(reference: PendingRequest, signal: AbortSignal): Promise<QueuedRequest | undefined> {
    for (;;) {
      try {
        return await this.readPending(reference);
      } catch (error) {
        if (!this.running || signal.aborted) {return undefined;}
        this.retriedRequests += 1;
        if (this.shouldLogRetry()) {
          log('error', `Remote write queue for ${displayTarget(this.config)} could not read a queued request: ${error instanceof Error ? error.message : String(error)}`);
        }
        await waitForRetry(this.config.queueConfig.minBackoffMs, signal);
      }
    }
  }

  private shouldLogRetry(): boolean {
    return this.retriedRequests <= 3 || this.retriedRequests % 100 === 0;
  }

  private async sendQueuedWithRetry(
    queued: QueuedRequest,
    signal: AbortSignal,
    acknowledgedRequests: readonly QueuedRequest[] = [queued],
  ): Promise<void> {
    let backoff = this.config.queueConfig.minBackoffMs;
    while (this.running && !signal.aborted) {
      const retryDelay = await this.trySendQueued(queued, signal, backoff, acknowledgedRequests);
      if (retryDelay === undefined) {return;}
      await waitForRetry(retryDelay, signal);
      backoff = Math.min(this.config.queueConfig.maxBackoffMs, backoff * 2);
    }
  }

  private async trySendQueued(
    queued: QueuedRequest,
    signal: AbortSignal,
    backoff: number,
    acknowledgedRequests: readonly QueuedRequest[],
  ): Promise<number | undefined> {
    try {
      const response = await sendRequest(this.config, this.settings as RequestSettings, queued, signal);
      const result = responseResult(this.config, queued, response);
      if (result.success) {
        this.sentSamples += queued.samples + queued.histograms;
        if ((result.droppedExemplars ?? 0) > 0) {
          log('warn', `Remote write to ${displayTarget(this.config)} reported ${result.droppedExemplars} exemplars not written`);
        }
        await this.acknowledgeBatch(acknowledgedRequests, true);
        return undefined;
      }
      if (result.permanent) {
        this.failedSamples += queued.samples + queued.histograms;
        log('warn', `Remote write to ${displayTarget(this.config)} dropped a request: ${result.error.message}`);
        await this.acknowledgeBatch(acknowledgedRequests);
        return undefined;
      }
      this.retriedRequests += 1;
      const delay = Math.min(
        this.config.queueConfig.maxBackoffMs,
        Math.max(this.config.queueConfig.minBackoffMs, result.retryAfterMs ?? backoff),
      );
      if (this.shouldLogRetry()) {log('warn', `Remote write to ${displayTarget(this.config)} will retry: ${result.error.message}`);}
      return delay;
    } catch (error) {
      if (signal.aborted) {return undefined;}
      this.retriedRequests += 1;
      if (this.shouldLogRetry()) {
        log('warn', `Remote write to ${displayTarget(this.config)} will retry: ${error instanceof Error ? error.message : String(error)}`);
      }
      return Math.min(this.config.queueConfig.maxBackoffMs, Math.ceil(backoff * (0.8 + Math.random() * 0.4)));
    }
  }

  protected async acknowledge(queued: QueuedRequest, sent = false): Promise<void> {
    return this.acknowledgeBatch([queued], sent);
  }

  private async acknowledgeBatch(queued: readonly QueuedRequest[], sent = false): Promise<void> {
    const operation = this.acknowledgementQueue.then(() => this.acknowledgeBatchSerialized(queued, sent));
    this.acknowledgementQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async acknowledgeBatchSerialized(queued: readonly QueuedRequest[], sent: boolean): Promise<void> {
    await this.withJournalLock(async () => {
      const stillPending = queued.filter((request) => this.pendingIndexById.has(request.id));
      if (stillPending.length === 0) {return;}
      const records = stillPending.map((request) => journalLine({
        type: 'ack',
        id: request.id,
        ...(!sent || request.maxTimestamp === undefined ? {} : { sentTimestamp: request.maxTimestamp }),
      }));
      await this.writeJournalBytesUnlocked(Buffer.concat(records));
      for (const request of stillPending) {
        const position = this.pendingIndexById.get(request.id);
        const removed = position === undefined ? undefined : this.pending[position];
        if (position === undefined) {continue;}
        this.pending[position] = undefined;
        this.pendingIndexById.delete(request.id);
        this.pendingById.delete(request.id);
        this.pendingTombstones += 1;
        if (removed) {this.onPendingReferenceRemoved(removed);}
        if (removed?.body) {
          this.pendingMemorySamples = Math.max(
            0,
            this.pendingMemorySamples - removed.samples - removed.histograms,
          );
          this.pendingMemoryItems = Math.max(0, this.pendingMemoryItems - queueMemoryItems(removed));
          this.pendingMemoryBytes = Math.max(0, this.pendingMemoryBytes - removed.body.length);
        }
        if (removed) {
          this.pendingJournalBytes = Math.max(0, this.pendingJournalBytes - removed.journalLength);
          this.pendingSamples = Math.max(0, this.pendingSamples - removed.samples - removed.histograms);
        }
        if (sent && request.maxTimestamp !== undefined) {
          this.highestSentTimestamp = Math.max(this.highestSentTimestamp, request.maxTimestamp);
        }
      }
      this.compactPendingReferencesIfNeeded();
      this.finishRecoveredQueueDrainIfIdle();
    });
    if (this.shouldScheduleJournalCompaction()) {this.scheduleJournalCompaction();}
  }

  protected compactedJournalSize(): number {
    return this.pendingJournalBytes
      + (this.highestSentTimestamp > 0 ? journalLine({ type: 'sent', timestamp: this.highestSentTimestamp }).length : 0)
      + (this.bootstrappedFingerprint === undefined
        ? 0
        : journalLine({ type: 'bootstrap', fingerprint: this.bootstrappedFingerprint }).length);
  }

  protected async compactJournal(): Promise<void> {
    const current = this.journalCompaction;
    if (current) {return current;}
    const operation = this.compactJournalToStableSnapshot();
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
        if (succeeded && requested && this.shouldScheduleJournalCompaction()) {this.scheduleJournalCompaction();}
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
      log('error', [
        'Remote write queue for',
        displayTarget(this.config),
        'could not compact its journal:',
        reason,
      ].join(' '));
    });
  }

  private async compactJournalToStableSnapshot(): Promise<void> {
    for (;;) {
      const snapshot = await this.withJournalLock((): RemoteWriteJournalCompactionSnapshot => Object.freeze({
        revision: this.journalRevision,
        references: Object.freeze(this.pending.filter((queued): queued is PendingRequest => queued !== undefined)),
        highestSentTimestamp: this.highestSentTimestamp,
        bootstrappedFingerprint: this.bootstrappedFingerprint,
      }));
      const output = await this.createCompactedJournal(snapshot);
      if (!output) {return;}
      let applied = false;
      try {
        applied = await this.withJournalLock(async () => {
          if (this.journalRevision !== snapshot.revision) {return false;}
          await this.replaceJournalWithCompactedOutput(output);
          return true;
        });
      } finally {
        if (!applied) {await rm(output.temporaryPath, { force: true }).catch(() => undefined);}
      }
      if (applied) {return;}
    }
  }

  private async createCompactedJournal(
    snapshot: RemoteWriteJournalCompactionSnapshot,
  ): Promise<RemoteWriteJournalCompactionOutput | undefined> {
    if (!this.handle) {return undefined;}
    const path = queuePath(this.directory, this.config);
    const temporaryPath = `${path}.tmp-${randomUUID()}`;
    const replacement = await open(temporaryPath, 'wx');
    const rewritten: PendingRequest[] = [];
    let size = 0;
    try {
      for (const reference of snapshot.references) {
        const queued = await this.readPending(reference);
        const line = journalLine({
          type: 'enqueue',
          id: queued.id,
          ...(queued.shard === undefined ? {} : { shard: queued.shard }),
          body: queued.body.toString('base64'),
          samples: queued.samples,
          histograms: queued.histograms,
          exemplars: queued.exemplars,
          ...(queued.minTimestamp === undefined ? {} : { minTimestamp: queued.minTimestamp }),
          ...(queued.maxTimestamp === undefined ? {} : { maxTimestamp: queued.maxTimestamp }),
          protobufMessage: queued.protobufMessage,
          mode: queued.mode,
        });
        await replacement.writeFile(line);
        rewritten.push(Object.freeze({
          id: queued.id,
          ...(queued.shard === undefined ? {} : { shard: queued.shard }),
          ...(reference.body === undefined ? {} : { body: reference.body }),
          samples: queued.samples,
          histograms: queued.histograms,
          exemplars: queued.exemplars,
          ...(queued.minTimestamp === undefined ? {} : { minTimestamp: queued.minTimestamp }),
          ...(queued.maxTimestamp === undefined ? {} : { maxTimestamp: queued.maxTimestamp }),
          protobufMessage: queued.protobufMessage,
          mode: queued.mode,
          decompressedBytes: reference.decompressedBytes,
          journalOffset: size,
          journalLength: line.length,
        }));
        size += line.length;
      }
      if (snapshot.highestSentTimestamp > 0) {
        const line = journalLine({ type: 'sent', timestamp: snapshot.highestSentTimestamp });
        await replacement.writeFile(line);
        size += line.length;
      }
      if (snapshot.bootstrappedFingerprint !== undefined) {
        const line = journalLine({ type: 'bootstrap', fingerprint: snapshot.bootstrappedFingerprint });
        await replacement.writeFile(line);
        size += line.length;
      }
      await replacement.sync();
      await this.closeReplacementJournal(replacement);
      return Object.freeze({ temporaryPath, rewritten: Object.freeze(rewritten), size });
    } catch (error) {
      await this.closeReplacementJournal(replacement).catch(() => undefined);
      await this.reopenActiveJournalAfterCompactionFailure().catch(() => undefined);
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  protected closeReplacementJournal(handle: Awaited<ReturnType<typeof open>>): Promise<void> {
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
          if (!this.handle) {this.handle = await open(path, 'a+');}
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
    if (!currentHandle) {return;}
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
      this.pendingJournalBytes = output.rewritten.reduce((total, queued) => total + queued.journalLength, 0);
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
        this.pendingJournalBytes = output.rewritten.reduce((total, queued) => total + queued.journalLength, 0);
        this.journalSize = output.size;
      }
      this.handle = await open(path, 'a+');
      throw error;
    } finally {
      if (rewriteStarted) {this.endJournalRewrite();}
    }
  }

  protected replacePendingReferences(rewritten: readonly PendingRequest[]): void {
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

  private compactPendingReferencesIfNeeded(): void {
    if (this.pendingById.size === 0) {
      this.pending.length = 0;
      this.pendingTombstones = 0;
      this.onPendingReferencesReplaced([]);
      return;
    }
    if (this.pendingTombstones < 256 || this.pendingTombstones < this.pendingById.size) {return;}
    const retained = this.pending.filter((queued): queued is PendingRequest => queued !== undefined);
    this.replacePendingReferences(retained);
  }

  async stop(): Promise<void> {
    const stopped = await Promise.allSettled([this.stopWorker()]);
    const closed = await Promise.allSettled([this.close()]);
    const errors = [...stopped, ...closed]
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Remote write queue shutdown did not complete cleanly');
    }
  }

  async stopWorker(): Promise<void> {
    const worker = this.worker;
    const controller = this.controller;
    this.running = false;
    controller?.abort(new Error('Remote write queue stopped'));
    this.wakeQueueWorkers();
    try {
      await worker;
    } finally {
      if (this.worker === worker) {this.worker = undefined;}
      if (this.controller === controller) {this.controller = undefined;}
    }
  }

  async close(): Promise<void> {
    while (this.journalCompaction) {
      await this.journalCompaction.catch(() => undefined);
    }
    const errors: unknown[] = [];
    const handle = this.handle;
    this.handle = undefined;
    if (handle) {
      try {
        await handle.sync();
      } catch (error) {
        errors.push(error);
      }
      try {
        await handle.close();
      } catch (error) {
        errors.push(error);
      }
    }
    const settings = this.settings;
    this.settings = undefined;
    try {
      await settings?.client.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Unable to close remote write queue resources');
    }
  }

  metrics(): Readonly<{
    pendingSamples: number;
    pendingRequests: number;
    pendingMemoryItems: number;
    pendingMemorySamples: number;
    pendingMemoryBytes: number;
    inFlightRequestBytes: number;
    inFlightRequestBytesLimit: number;
    memoryBytesLimit: number;
    queueCapacity: number;
    metadataCatalogFamilies: number;
    metadataCatalogEntries: number;
    pendingJournalBytes: number;
    journalBytes: number;
    journalBytesLimit: number;
    sentSamples: number;
    failedSamples: number;
    droppedSamples: number;
    droppedExemplars: number;
    droppedRequests: number;
    enqueueBatches: number;
    enqueuedRequests: number;
    enqueueWriteDurationSecondsSum: number;
    enqueueWriteDurationCount: number;
    journalRecoveries: number;
    journalRecoveredRecords: number;
    journalCorruptRecords: number;
    retriedRequests: number;
    highestSentTimestamp: number;
  }> {
    let safeSentTimestamp = this.highestSentTimestamp;
    for (const queued of this.pending) {
      if (!queued) {continue;}
      if (queued.minTimestamp === undefined) {
        safeSentTimestamp = 0;
        break;
      }
      if (queued.minTimestamp !== undefined && queued.minTimestamp <= safeSentTimestamp) {
        safeSentTimestamp = queued.minTimestamp;
      }
    }
    return Object.freeze({
      pendingSamples: this.pendingSamples,
      pendingRequests: this.pendingById.size,
      pendingMemoryItems: this.pendingMemoryItems,
      pendingMemorySamples: this.pendingMemorySamples,
      pendingMemoryBytes: this.pendingMemoryBytes,
      inFlightRequestBytes: this.inFlightRequestBytes,
      inFlightRequestBytesLimit: this.config.queueConfig.maxInFlightBytes
        ?? DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES,
      memoryBytesLimit: this.config.queueConfig.maxMemoryBytes ?? DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES,
      queueCapacity: this.config.queueConfig.capacity,
      metadataCatalogFamilies: this.metadataCatalog.size,
      metadataCatalogEntries: this.metadataCatalogEntryCount,
      pendingJournalBytes: this.pendingJournalBytes,
      journalBytes: this.journalSize,
      journalBytesLimit: this.config.queueConfig.maxDiskBytes,
      sentSamples: this.sentSamples,
      failedSamples: this.failedSamples,
      droppedSamples: this.droppedSamples,
      droppedExemplars: this.droppedExemplars,
      droppedRequests: this.droppedRequests,
      enqueueBatches: this.enqueueBatches,
      enqueuedRequests: this.enqueuedRequests,
      enqueueWriteDurationSecondsSum: this.enqueueWriteDurationSecondsSum,
      enqueueWriteDurationCount: this.enqueueWriteDurationCount,
      journalRecoveries: this.journalRecoveries,
      journalRecoveredRecords: this.journalRecoveredRecords,
      journalCorruptRecords: this.journalCorruptRecords,
      retriedRequests: this.retriedRequests,
      highestSentTimestamp: safeSentTimestamp,
    });
  }
}
