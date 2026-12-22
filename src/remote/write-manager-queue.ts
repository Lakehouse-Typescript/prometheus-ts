import {
  RemoteWriteTransientMemory,
} from './write-manager-transient-memory.js';
import { DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES } from '../config/index.js';
import { performance } from 'node:perf_hooks';
import type {
  PendingRequest,
  QueuedRequest,
  RequestSettings,
} from './write-manager-types.js';
import {
  displayTarget,
  responseResult,
  sendRequest,
  waitForRetry,
} from './write-manager-utils.js';
import { mergeRemoteWriteRequests } from './write-encode-protobuf.js';
import {
  RemoteWriteQueueCompaction,
} from './write-manager-queue-compaction.js';
import {
  queuedRequestItemCount,
  RemoteWriteQueueScheduler,
} from './write-manager-scheduler.js';
import { log } from '../util/logger.js';
import { waitForRemoteWriteQueueChange } from './write-manager-wait.js';

const remoteWriteBatchMemoryMultiplier = 4;

export class RemoteWriteQueue extends RemoteWriteQueueCompaction {
  private readonly scheduler = new RemoteWriteQueueScheduler();
  private readonly transientMemory = new RemoteWriteTransientMemory(
    () =>
      this.config.queueConfig.maxInFlightBytes ??
      DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES,
  );
  private maximumWorkerCount = 1;
  private activeWorkerCount = 1;

  protected override onPendingReferenceEnqueued(queued: PendingRequest): void {
    this.scheduler.add(queued);
    this.updateActiveWorkerCount();
  }

  protected override onPendingReferenceRemoved(queued: PendingRequest): void {
    this.scheduler.remove(queued, this.pending);
    this.updateActiveWorkerCount();
  }

  protected override onPendingReferencesReplaced(
    _queued: readonly PendingRequest[],
  ): void {
    this.scheduler.replaceAll(this.pending);
    this.updateActiveWorkerCount();
  }

  start(): void {
    if (this.running) {
      return;
    }
    if (!this.handle || !this.settings) {
      throw new Error('Remote write queue has not been prepared');
    }
    this.running = true;
    this.controller = new AbortController();
    this.worker = this.run(this.controller.signal);
  }

  protected async run(signal: AbortSignal): Promise<void> {
    this.maximumWorkerCount = Math.min(
      256,
      Math.max(1, this.config.queueConfig.maxShards ?? 1),
    );
    this.activeWorkerCount = Math.min(
      this.maximumWorkerCount,
      Math.max(1, this.config.queueConfig.minShards ?? 1),
    );
    await Promise.all(
      Array.from({ length: this.maximumWorkerCount }, (_unused, workerIndex) =>
        this.runWorker(signal, workerIndex),
      ),
    );
  }

  private async runWorker(
    signal: AbortSignal,
    workerIndex: number,
  ): Promise<void> {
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
        await this.processWorkerReference(reference, signal);
      } finally {
        this.scheduler.release(shard);
        this.updateActiveWorkerCount();
        this.wakeQueueWorkers();
      }
    }
  }

  private async processWorkerReference(
    reference: PendingRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const references = await this.collectBatch(reference, signal);
    const releaseMemory = await this.transientMemory.acquire(
      this.transientMemoryReservationBytes(references),
      signal,
    );
    try {
      if (signal.aborted) {
        return;
      }
      const queuedRequests: QueuedRequest[] = [];
      for (const queuedReference of references) {
        const queued = await this.readQueuedWithRetry(queuedReference, signal);
        if (!queued) {
          break;
        }
        queuedRequests.push(queued);
      }
      if (queuedRequests.length !== references.length) {
        return;
      }
      const merged =
        queuedRequests.length > 1
          ? await this.mergeQueuedRequests(queuedRequests, signal)
          : queuedRequests[0];
      const inFlightBytes =
        queuedRequests.reduce(
          (total, queued) => total + queued.body.length,
          0,
        ) +
        (merged && !queuedRequests.some((queued) => queued.body === merged.body)
          ? merged.body.length
          : 0);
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
        this.inFlightRequestBytes = Math.max(
          0,
          this.inFlightRequestBytes - inFlightBytes,
        );
      }
    } finally {
      releaseMemory();
    }
  }

  private updateActiveWorkerCount(): void {
    const maximum = Math.max(1, this.maximumWorkerCount);
    const minimum = Math.min(
      maximum,
      Math.max(1, this.config.queueConfig.minShards ?? 1),
    );
    const requested = Math.min(
      maximum,
      Math.max(
        minimum,
        this.scheduler.readyShardCount + this.scheduler.activeShardCount,
      ),
    );
    if (requested === this.activeWorkerCount) {
      return;
    }
    this.activeWorkerCount = requested;
    this.wakeQueueWorkers();
  }

  private waitForWorkerActivation(
    workerIndex: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (workerIndex < this.activeWorkerCount || signal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        this.wakeWorkers.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      this.wakeWorkers.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      if (workerIndex < this.activeWorkerCount || signal.aborted) {
        wake();
      }
    });
  }

  private async collectBatch(
    first: PendingRequest,
    signal: AbortSignal,
  ): Promise<readonly PendingRequest[]> {
    const selected = [first];
    let itemCount = queuedRequestItemCount(first);
    const maximumItems = this.config.queueConfig.maxSamplesPerSend;
    const deadlineMs = this.config.queueConfig.batchSendDeadlineMs ?? 0;
    const maxInFlightBytes =
      this.config.queueConfig.maxInFlightBytes ??
      DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES;
    const maximumBatchJournalBytes = Math.max(
      1,
      Math.floor(maxInFlightBytes / remoteWriteBatchMemoryMultiplier),
    );
    if (
      deadlineMs <= 0 ||
      itemCount === 0 ||
      itemCount >= maximumItems ||
      first.journalLength >= maximumBatchJournalBytes ||
      first.decompressedBytes >= maximumBatchJournalBytes
    ) {
      return selected;
    }
    const deadline = performance.now() + deadlineMs;
    const maximumRequests = 64;
    let batchJournalBytes = first.journalLength;
    let batchDecompressedBytes = first.decompressedBytes;
    while (
      !signal.aborted &&
      itemCount < maximumItems &&
      selected.length < maximumRequests
    ) {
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
        itemCount += selection.requests.reduce(
          (total, request) => total + queuedRequestItemCount(request),
          0,
        );
        batchJournalBytes += selection.requests.reduce(
          (total, request) => total + request.journalLength,
          0,
        );
        batchDecompressedBytes += selection.requests.reduce(
          (total, request) => total + request.decompressedBytes,
          0,
        );
        continue;
      }
      if (selection.blockedByLimit) {
        break;
      }
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        break;
      }
      await waitForRemoteWriteQueueChange(
        this.wakeWorkers,
        remainingMs,
        signal,
      );
    }
    return selected;
  }

  private transientMemoryReservationBytes(
    references: readonly PendingRequest[],
  ): number {
    const journalBytes = references.reduce(
      (total, reference) => total + reference.journalLength,
      0,
    );
    if (references.length <= 1) {
      return journalBytes;
    }
    const decompressedBytes = references.reduce(
      (total, reference) => total + reference.decompressedBytes,
      0,
    );
    return (
      Math.max(journalBytes, decompressedBytes) *
      remoteWriteBatchMemoryMultiplier
    );
  }

  private async mergeQueuedRequests(
    requests: readonly QueuedRequest[],
    signal: AbortSignal,
  ): Promise<QueuedRequest | undefined> {
    try {
      const encoded = await mergeRemoteWriteRequests(
        requests,
        () => {
          if (signal.aborted) {
            throw signal.reason ?? new Error('Remote write queue stopped');
          }
        },
        Math.max(
          1,
          Math.floor(
            (this.config.queueConfig.maxInFlightBytes ??
              DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES) /
              remoteWriteBatchMemoryMultiplier,
          ),
        ),
      );
      if (!encoded) {
        return undefined;
      }
      const first = requests[0]!;
      return Object.freeze({
        id: first.id,
        ...(first.shard === undefined ? {} : { shard: first.shard }),
        body: encoded.body,
        samples: encoded.samples,
        histograms: encoded.histograms,
        exemplars: encoded.exemplars,
        ...(encoded.minTimestamp === undefined
          ? {}
          : { minTimestamp: encoded.minTimestamp }),
        ...(encoded.maxTimestamp === undefined
          ? {}
          : { maxTimestamp: encoded.maxTimestamp }),
        protobufMessage: first.protobufMessage,
        mode: first.mode,
      });
    } catch (error) {
      if (!signal.aborted) {
        log(
          'warn',
          `Remote write queue for ${displayTarget(this.config)} ` +
            'could not combine queued requests; sending them separately: ' +
            (error instanceof Error ? error.message : String(error)),
        );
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

  private async readQueuedWithRetry(
    reference: PendingRequest,
    signal: AbortSignal,
  ): Promise<QueuedRequest | undefined> {
    for (;;) {
      try {
        return await this.readPending(reference);
      } catch (error) {
        if (!this.running || signal.aborted) {
          return undefined;
        }
        this.retriedRequests += 1;
        if (this.shouldLogRetry()) {
          log(
            'error',
            `Remote write queue for ${displayTarget(this.config)} ` +
              'could not read a queued request: ' +
              (error instanceof Error ? error.message : String(error)),
          );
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
      const retryDelay = await this.trySendQueued(
        queued,
        signal,
        backoff,
        acknowledgedRequests,
      );
      if (retryDelay === undefined) {
        return;
      }
      await waitForRetry(retryDelay, signal);
      backoff = Math.min(this.config.queueConfig.maxBackoffMs, backoff * 2);
    }
  }

  private async acknowledgeWithRetry(
    requests: readonly QueuedRequest[],
    sent: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    let backoff = this.config.queueConfig.minBackoffMs;
    let failures = 0;
    for (;;) {
      try {
        await this.acknowledgeBatch(requests, sent);
        return;
      } catch (error) {
        if (!this.running || signal.aborted) {
          return;
        }
        failures += 1;
        if (failures <= 3 || failures % 100 === 0) {
          log(
            'error',
            `Remote write queue for ${displayTarget(this.config)} ` +
              'could not acknowledge a processed request: ' +
              (error instanceof Error ? error.message : String(error)),
          );
        }
        await waitForRetry(backoff, signal);
        if (!this.running || signal.aborted) {
          return;
        }
        backoff = Math.min(this.config.queueConfig.maxBackoffMs, backoff * 2);
      }
    }
  }

  private async trySendQueued(
    queued: QueuedRequest,
    signal: AbortSignal,
    backoff: number,
    acknowledgedRequests: readonly QueuedRequest[],
  ): Promise<number | undefined> {
    try {
      const response = await sendRequest(
        this.config,
        this.settings as RequestSettings,
        queued,
        signal,
      );
      const result = responseResult(this.config, queued, response);
      if (result.success) {
        const droppedSamples = result.droppedSamples ?? 0;
        this.sentSamples += queued.samples + queued.histograms - droppedSamples;
        this.droppedSamples += droppedSamples;
        if (droppedSamples > 0) {
          log('warn',
            `Remote write to ${displayTarget(this.config)} reported ` +
              `${droppedSamples} samples not written`);
        }
        if ((result.droppedExemplars ?? 0) > 0) {
          log(
            'warn',
            `Remote write to ${displayTarget(this.config)} reported ` +
              `${result.droppedExemplars} exemplars not written`,
          );
        }
        await this.acknowledgeWithRetry(acknowledgedRequests, true, signal);
        return undefined;
      }
      if (result.permanent) {
        this.failedSamples += queued.samples + queued.histograms;
        log(
          'warn',
          `Remote write to ${displayTarget(this.config)} dropped a request: ` +
            result.error.message,
        );
        await this.acknowledgeWithRetry(acknowledgedRequests, false, signal);
        return undefined;
      }
      this.retriedRequests += 1;
      const delay = result.retryAfterMs === undefined
        ? Math.min(this.config.queueConfig.maxBackoffMs, backoff)
        : Math.max(this.config.queueConfig.minBackoffMs, result.retryAfterMs);
      if (this.shouldLogRetry()) {
        log(
          'warn',
          `Remote write to ${displayTarget(this.config)} will retry: ` +
            result.error.message,
        );
      }
      return delay;
    } catch (error) {
      if (signal.aborted) {
        return undefined;
      }
      this.retriedRequests += 1;
      if (this.shouldLogRetry()) {
        log(
          'warn',
          `Remote write to ${displayTarget(this.config)} will retry: ` +
            (error instanceof Error ? error.message : String(error)),
        );
      }
      return Math.min(
        this.config.queueConfig.maxBackoffMs,
        Math.ceil(backoff * (0.8 + Math.random() * 0.4)),
      );
    }
  }

  async stop(): Promise<void> {
    const stopped = await Promise.allSettled([this.stopWorker()]);
    const closed = await Promise.allSettled([this.close()]);
    const errors = [...stopped, ...closed]
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      )
      .map((result) => result.reason);
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        'Remote write queue shutdown did not complete cleanly',
      );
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
      if (this.worker === worker) {
        this.worker = undefined;
      }
      if (this.controller === controller) {
        this.controller = undefined;
      }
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
      throw new AggregateError(
        errors,
        'Unable to close remote write queue resources',
      );
    }
  }
}
