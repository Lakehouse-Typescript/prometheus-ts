import { DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES } from '../config/index.js';
import { randomUUID } from 'node:crypto';
import type { PendingRequest, QueuedRequest, RequestSettings } from './write-manager-types.js';
import { displayTarget, journalLine, queueMemoryItems, queuePath, responseResult, sendRequest, waitForRetry } from './write-manager-utils.js';
import { RemoteWriteQueueJournal } from './write-manager-journal.js';
import { open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { log } from '../util/logger.js';

export class RemoteWriteQueue extends RemoteWriteQueueJournal {
  start(): void {
    if (this.running) {return;}
    if (!this.handle || !this.settings) {throw new Error('Remote write queue has not been prepared');}
    this.running = true;
    this.controller = new AbortController();
    this.worker = this.run(this.controller.signal);
  }

  protected async run(signal: AbortSignal): Promise<void> {
    while (this.running && !signal.aborted) {
      const reference = this.pending[0];
      if (!reference) {
        await this.waitForQueueRequest();
        continue;
      }
      const queued = await this.readQueuedWithRetry(reference, signal);
      if (!queued) {continue;}
      this.inFlightRequestBytes = queued.body.length;
      try {
        await this.sendQueuedWithRetry(queued, signal);
      } finally {
        this.inFlightRequestBytes = 0;
      }
    }
  }

  private waitForQueueRequest(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.wakeWorker = resolve;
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

  private async sendQueuedWithRetry(queued: QueuedRequest, signal: AbortSignal): Promise<void> {
    let backoff = this.config.queueConfig.minBackoffMs;
    while (this.running && !signal.aborted) {
      const retryDelay = await this.trySendQueued(queued, signal, backoff);
      if (retryDelay === undefined) {return;}
      await waitForRetry(retryDelay, signal);
      backoff = Math.min(this.config.queueConfig.maxBackoffMs, backoff * 2);
    }
  }

  private async trySendQueued(
    queued: QueuedRequest,
    signal: AbortSignal,
    backoff: number,
  ): Promise<number | undefined> {
    try {
      const response = await sendRequest(this.config, this.settings as RequestSettings, queued, signal);
      const result = responseResult(this.config, queued, response);
      if (result.success) {
        this.sentSamples += queued.samples + queued.histograms;
        if ((result.droppedExemplars ?? 0) > 0) {
          log('warn', `Remote write to ${displayTarget(this.config)} reported ${result.droppedExemplars} exemplars not written`);
        }
        await this.acknowledge(queued, true);
        return undefined;
      }
      if (result.permanent) {
        this.failedSamples += queued.samples + queued.histograms;
        log('warn', `Remote write to ${displayTarget(this.config)} dropped a request: ${result.error.message}`);
        await this.acknowledge(queued);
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
    await this.writeJournal({
      type: 'ack',
      id: queued.id,
      ...(!sent || queued.maxTimestamp === undefined ? {} : { sentTimestamp: queued.maxTimestamp }),
    });
    const position = this.pending.findIndex((candidate) => candidate.id === queued.id);
    if (position >= 0) {
      const [removed] = this.pending.splice(position, 1);
      if (removed?.body) {
        this.pendingMemorySamples = Math.max(
          0,
          this.pendingMemorySamples - removed.samples - removed.histograms,
        );
        this.pendingMemoryItems = Math.max(0, this.pendingMemoryItems - queueMemoryItems(removed));
        this.pendingMemoryBytes = Math.max(0, this.pendingMemoryBytes - removed.body.length);
      }
      if (removed) {this.pendingJournalBytes = Math.max(0, this.pendingJournalBytes - removed.journalLength);}
    }
    this.pendingById.delete(queued.id);
    this.pendingSamples = Math.max(0, this.pendingSamples - queued.samples - queued.histograms);
    if (sent && queued.maxTimestamp !== undefined) {
      this.highestSentTimestamp = Math.max(this.highestSentTimestamp, queued.maxTimestamp);
    }
    if (this.journalSize > this.config.queueConfig.maxDiskBytes
      || this.journalSize - this.pendingJournalBytes >= 8 * 1024 * 1024) {
      await this.compactJournal();
    }
  }

  protected compactedJournalSize(): number {
    return this.pendingJournalBytes
      + (this.highestSentTimestamp > 0 ? journalLine({ type: 'sent', timestamp: this.highestSentTimestamp }).length : 0)
      + (this.bootstrappedFingerprint === undefined
        ? 0
        : journalLine({ type: 'bootstrap', fingerprint: this.bootstrappedFingerprint }).length);
  }

  protected compactJournal(): Promise<void> {
    return this.withJournalLock(() => this.compactJournalUnlocked());
  }

  protected replacePendingReferences(rewritten: readonly PendingRequest[]): void {
    this.pending.length = 0;
    this.pendingById.clear();
    for (const queued of rewritten) {
      this.pending.push(queued);
      this.pendingById.set(queued.id, queued);
    }
  }

  protected async compactJournalUnlocked(): Promise<void> {
    const currentHandle = this.handle;
    if (!currentHandle) {return;}
    const path = queuePath(this.directory, this.config);
    const temporaryPath = `${path}.tmp-${randomUUID()}`;
    const replacement = await open(temporaryPath, 'wx');
    const rewritten: PendingRequest[] = [];
    let size = 0;
    let renamed = false;
    try {
      for (const reference of this.pending) {
        const queued = await this.readPending(reference);
        const line = journalLine({
          type: 'enqueue',
          id: queued.id,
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
          ...(reference.body === undefined ? {} : { body: reference.body }),
          samples: queued.samples,
          histograms: queued.histograms,
          exemplars: queued.exemplars,
          ...(queued.minTimestamp === undefined ? {} : { minTimestamp: queued.minTimestamp }),
          ...(queued.maxTimestamp === undefined ? {} : { maxTimestamp: queued.maxTimestamp }),
          protobufMessage: queued.protobufMessage,
          mode: queued.mode,
          journalOffset: size,
          journalLength: line.length,
        }));
        size += line.length;
      }
      if (this.highestSentTimestamp > 0) {
        const line = journalLine({ type: 'sent', timestamp: this.highestSentTimestamp });
        await replacement.writeFile(line);
        size += line.length;
      }
      if (this.bootstrappedFingerprint !== undefined) {
        const line = journalLine({ type: 'bootstrap', fingerprint: this.bootstrappedFingerprint });
        await replacement.writeFile(line);
        size += line.length;
      }
      await replacement.sync();
      await this.closeReplacementJournal(replacement);
      await currentHandle.close();
      this.handle = undefined;
      await rename(temporaryPath, path);
      renamed = true;
      this.replacePendingReferences(rewritten);
      this.pendingJournalBytes = rewritten.reduce((total, queued) => total + queued.journalLength, 0);
      const directoryHandle = await open(dirname(path), 'r');
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
      this.handle = await open(path, 'a+');
      this.journalSize = size;
    } catch (error) {
      await this.closeReplacementJournal(replacement).catch(() => undefined);
      const activeHandle = this.handle;
      this.handle = undefined;
      await activeHandle?.close().catch(() => undefined);
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      if (renamed) {
        this.replacePendingReferences(rewritten);
        this.pendingJournalBytes = rewritten.reduce((total, queued) => total + queued.journalLength, 0);
        this.journalSize = size;
      }
      this.handle = await open(path, 'a+');
      throw error;
    }
  }

  protected closeReplacementJournal(handle: Awaited<ReturnType<typeof open>>): Promise<void> {
    return handle.close();
  }

  async stop(): Promise<void> {
    await this.stopWorker();
    await this.close();
  }

  async stopWorker(): Promise<void> {
    this.running = false;
    this.controller?.abort(new Error('Remote write queue stopped'));
    this.wakeWorker?.();
    this.wakeWorker = undefined;
    await this.worker;
    this.worker = undefined;
    this.controller = undefined;
  }

  async close(): Promise<void> {
    if (this.handle) {
      await this.handle.sync();
      await this.handle.close();
      this.handle = undefined;
    }
    const settings = this.settings;
    await settings?.client.close();
    this.settings = undefined;
  }

  metrics(): Readonly<{
    pendingSamples: number;
    pendingRequests: number;
    pendingMemoryItems: number;
    pendingMemorySamples: number;
    pendingMemoryBytes: number;
    inFlightRequestBytes: number;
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
      pendingRequests: this.pending.length,
      pendingMemoryItems: this.pendingMemoryItems,
      pendingMemorySamples: this.pendingMemorySamples,
      pendingMemoryBytes: this.pendingMemoryBytes,
      inFlightRequestBytes: this.inFlightRequestBytes,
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
