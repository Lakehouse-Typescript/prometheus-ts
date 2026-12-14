import { DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES } from '../config/index.js';
import { log } from '../util/logger.js';
import { iterateRemoteWriteRequests } from './write-encode.js';
import type { AppendData, JournalEntry, PendingEnqueue, PendingRequest, QueuedRequest } from './write-manager-types.js';
import { maxJournalEnqueueBatchBytes, maxJournalEnqueueBatchRecords } from './write-manager-types.js';
import {
  cleanInterruptedJournalCompactions,
  decodeRemoteWriteJournalBody,
  displayTarget,
  journalLine,
  preserveRemoteWriteJournalRecovery,
  queuePath,
  queueMemoryItems,
  requestSettings,
  syncDirectory,
  validateEnqueueJournalEntry,
} from './write-manager-utils.js';
import { snappyBlockDecompressedLength } from './write-v1-snappy.js';
import { RemoteWriteQueueState } from './write-manager-state.js';
import { scanRemoteWriteJournal } from './write-manager-journal-reader.js';
import { randomUUID } from 'node:crypto';
import { mkdir, open, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';

export abstract class RemoteWriteQueueJournal extends RemoteWriteQueueState {
  protected abstract compactedJournalSize(): number;
  protected abstract compactJournal(): Promise<void>;
  protected abstract scheduleJournalCompaction(): void;

  async prepare(options: Readonly<{ cleanInterruptedCompactions?: boolean }> = {}): Promise<void> {
    this.settings = await requestSettings(this.config);
    const path = queuePath(this.directory, this.config);
    await mkdir(dirname(path), { recursive: true });
    if (options.cleanInterruptedCompactions ?? true) {await cleanInterruptedJournalCompactions(path);}
    let fileSize = 0;
    let journalExisted = false;
    try {
      fileSize = (await stat(path)).size;
      journalExisted = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
    }
    const enqueued = new Map<string, PendingRequest>();
    const scan = await scanRemoteWriteJournal(path, fileSize, enqueued, (entry, offset, length) => {
      this.applyJournalEntry(entry, enqueued, offset, length);
    });
    const {
      needsTerminator,
      corruptions,
      corruptionCount,
      validRecordCount,
      firstCorruptionError,
    } = scan;
    if (needsTerminator && corruptionCount === 0) {
      const file = await open(path, 'a');
      await file.writeFile('\n');
      await file.sync();
      await file.close();
    }
    const recoveredRequests = [...enqueued.values()];
    this.serializeNewRequestsUntilDrain = recoveredRequests.length > 0;
    for (const queued of recoveredRequests) {
      this.enqueueReference(Object.freeze({ ...queued, shard: 0 }));
    }
    this.journalSize = fileSize + (needsTerminator && corruptionCount === 0 ? 1 : 0);
    this.handle = await open(path, 'a+');
    if (corruptionCount > 0) {
      const archive = await preserveRemoteWriteJournalRecovery(
        path,
        fileSize,
        corruptionCount,
        corruptions,
        validRecordCount,
      );
      if (validRecordCount === 0) {
        await this.handle.close();
        this.handle = undefined;
        throw firstCorruptionError ?? new TypeError('Remote write queue journal contains no valid records');
      }
      await this.compactJournal();
      this.journalRecoveries += 1;
      this.journalRecoveredRecords += validRecordCount;
      this.journalCorruptRecords += corruptionCount;
      const recordLabel = corruptionCount === 1 ? 'record' : 'records';
      log('warn', `Recovered ${corruptionCount} damaged journal ${recordLabel} from remote write queue ${displayTarget(this.config)}; original archived at ${basename(archive)}`);
    }
    if (!journalExisted) {
      await this.handle.sync();
      const journalDirectory = dirname(path);
      await syncDirectory(journalDirectory);
      const parentDirectory = dirname(journalDirectory);
      if (parentDirectory !== journalDirectory) {await syncDirectory(parentDirectory);}
    }
    const fingerprint = this.bootstrapFingerprint();
    if (this.bootstrappedFingerprint !== undefined && this.bootstrappedFingerprint !== fingerprint) {
      this.highestSentTimestamp = 0;
      this.pendingBootstrapFingerprint = fingerprint;
      await this.writeJournal({ type: 'sent', timestamp: 0 });
    }
  }

  protected applyJournalEntry(
    entry: JournalEntry,
    enqueued: Map<string, PendingRequest>,
    journalOffset: number,
    journalLength: number,
  ): void {
    if (!entry || typeof entry !== 'object') {throw new TypeError('Invalid remote write queue journal entry');}
    switch (entry.type) {
      case 'bootstrap':
        this.applyBootstrapEntry(entry);
        return;
      case 'ack':
        this.applyAcknowledgementEntry(entry, enqueued);
        return;
      case 'sent':
        this.applySentEntry(entry);
        return;
      case 'enqueue':
        this.applyEnqueueEntry(entry, enqueued, journalOffset, journalLength);
        return;
      default:
        throw new TypeError('Invalid remote write queue journal entry');
    }
  }

  protected applyBootstrapEntry(entry: Extract<JournalEntry, { type: 'bootstrap' }>): void {
    if (typeof entry.fingerprint !== 'string') {throw new TypeError('Invalid remote write queue bootstrap marker');}
    this.bootstrappedFingerprint = entry.fingerprint;
  }

  protected applyAcknowledgementEntry(
    entry: Extract<JournalEntry, { type: 'ack' }>,
    enqueued: Map<string, PendingRequest>,
  ): void {
    if (typeof entry.id !== 'string') {throw new TypeError('Invalid remote write queue acknowledgement');}
    if (entry.sentTimestamp !== undefined && !Number.isSafeInteger(entry.sentTimestamp)) {
      throw new TypeError('Invalid remote write queue sent timestamp');
    }
    if (entry.sentTimestamp !== undefined) {
      this.highestSentTimestamp = Math.max(this.highestSentTimestamp, entry.sentTimestamp);
    }
    enqueued.delete(entry.id);
  }

  protected applySentEntry(entry: Extract<JournalEntry, { type: 'sent' }>): void {
    if (!Number.isSafeInteger(entry.timestamp)) {throw new TypeError('Invalid remote write queue sent timestamp');}
    this.highestSentTimestamp = entry.timestamp;
  }

  protected applyEnqueueEntry(
    entry: Extract<JournalEntry, { type: 'enqueue' }>,
    enqueued: Map<string, PendingRequest>,
    journalOffset: number,
    journalLength: number,
  ): void {
    const decompressedBytes = validateEnqueueJournalEntry(entry);
    const protobufMessage = entry.protobufMessage === undefined ? 'prometheus.WriteRequest' : entry.protobufMessage;
    const mode = entry.mode === undefined ? 'none' : entry.mode;
    enqueued.set(entry.id, Object.freeze({
      id: entry.id,
      samples: entry.samples,
      histograms: entry.histograms,
      exemplars: entry.exemplars,
      shard: entry.shard ?? 0,
      ...(entry.minTimestamp === undefined ? {} : { minTimestamp: entry.minTimestamp }),
      ...(entry.maxTimestamp === undefined ? {} : { maxTimestamp: entry.maxTimestamp }),
      protobufMessage,
      mode,
      decompressedBytes,
      journalOffset,
      journalLength,
    }));
  }

  protected enqueueReference(queued: PendingRequest): void {
    if (this.pendingById.has(queued.id)) {return;}
    const index = this.pending.length;
    this.pending.push(queued);
    this.pendingById.set(queued.id, queued);
    this.pendingIndexById.set(queued.id, index);
    this.pendingSamples += queued.samples + queued.histograms;
    this.pendingJournalBytes += queued.journalLength;
    if (queued.body) {
      this.pendingMemorySamples += queued.samples + queued.histograms;
      this.pendingMemoryItems += queueMemoryItems(queued);
      this.pendingMemoryBytes += queued.body.length;
    }
    this.onPendingReferenceEnqueued(queued);
  }

  async append(data: AppendData): Promise<void> {
    this.activeAppendOperations += 1;
    try {
      await this.enqueueAppend(data);
    } finally {
      this.activeAppendOperations -= 1;
      this.finishRecoveredQueueDrainIfIdle();
    }
  }

  private async enqueueAppend(data: AppendData): Promise<void> {
    this.rememberMetadata(data.metadata);
    const sampleAgeLimitMs = this.config.queueConfig.sampleAgeLimitMs ?? 0;
    const ageFilteredData = sampleAgeLimitMs <= 0
      ? data
      : (() => {
        const oldestTimestamp = Date.now() - sampleAgeLimitMs;
        const samples = data.samples.filter((sample) => sample.timestamp >= oldestTimestamp);
        const exemplars = data.exemplars.filter((exemplar) => exemplar.timestamp >= oldestTimestamp);
        this.droppedSamples += data.samples.length - samples.length;
        this.droppedExemplars += data.exemplars.length - exemplars.length;
        return Object.freeze({
          samples: Object.freeze(samples),
          exemplars: Object.freeze(exemplars),
          metadata: data.metadata,
        });
      })();
    const metadataCatalog = this.usesStatelessV2()
      ? this.metadataCatalog
      : undefined;
    const batch: PendingEnqueue[] = [];
    let batchBytes = 0;
    const flushBatch = async (): Promise<void> => {
      if (batch.length === 0) {return;}
      const enqueued = await this.enqueueJournaledBatch(batch);
      batch.length = 0;
      batchBytes = 0;
      if (enqueued) {
        this.wakeQueueWorkers();
      }
    };
    for (const request of iterateRemoteWriteRequests(
      ageFilteredData,
      this.config,
      this.externalLabels,
      this.enableTypeAndUnitLabels,
      this.nhcbConversionState,
      (count) => { this.droppedExemplars += count; },
      (count) => {
        this.droppedSamples += count;
        if (this.droppedSamples === count || this.droppedSamples % 1_000 === 0) {
          log('warn', `Remote write to ${displayTarget(this.config)} dropped ${count} cumulative samples without start timestamps for stateless-st mode`);
        }
      },
      metadataCatalog,
      this.serializeNewRequestsUntilDrain ? 1 : undefined,
    )) {
      const queued: QueuedRequest = Object.freeze({
        id: randomUUID(),
        ...(request.shard === undefined ? {} : { shard: request.shard }),
        body: request.body,
        samples: request.samples,
        histograms: request.histograms,
        exemplars: request.exemplars,
        ...(request.minTimestamp === undefined ? {} : { minTimestamp: request.minTimestamp }),
        ...(request.maxTimestamp === undefined ? {} : { maxTimestamp: request.maxTimestamp }),
        protobufMessage: this.config.protobufMessage,
        mode: this.config.mode,
      });
      const entry: JournalEntry = {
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
      };
      const pending = Object.freeze({
        queued,
        line: journalLine(entry),
        decompressedBytes: snappyBlockDecompressedLength(queued.body, Number.MAX_SAFE_INTEGER),
      });
      if (batch.length > 0 && (batch.length >= maxJournalEnqueueBatchRecords
        || batchBytes + pending.line.length > maxJournalEnqueueBatchBytes)) {await flushBatch();}
      batch.push(pending);
      batchBytes += pending.line.length;
      if (batch.length >= maxJournalEnqueueBatchRecords || batchBytes >= maxJournalEnqueueBatchBytes) {await flushBatch();}
    }
    await flushBatch();
  }

  protected finishRecoveredQueueDrainIfIdle(): void {
    if (this.pendingById.size === 0 && this.activeAppendOperations === 0) {
      this.serializeNewRequestsUntilDrain = false;
    }
  }

  async bootstrap(data: AppendData): Promise<void> {
    this.rememberMetadata(data.metadata);
    const fingerprint = this.bootstrapFingerprint();
    if (this.bootstrappedFingerprint === fingerprint) {return;}
    if (this.bootstrappedFingerprint !== undefined && this.pendingBootstrapFingerprint !== fingerprint) {
      await this.writeJournal({ type: 'sent', timestamp: 0 }, () => {this.highestSentTimestamp = 0;});
    }
    if (this.config.mode === 'none' || data.samples.length > 0) {await this.append(data);}
    await this.writeJournal({ type: 'bootstrap', fingerprint }, () => {
      this.bootstrappedFingerprint = fingerprint;
      this.pendingBootstrapFingerprint = undefined;
    });
  }

  needsBootstrap(): boolean {
    return this.bootstrappedFingerprint !== this.bootstrapFingerprint();
  }

  protected async writeJournal(entry: JournalEntry, afterWrite?: () => void): Promise<void> {
    await this.withJournalLock(async () => {
      await this.writeJournalUnlocked(entry);
      afterWrite?.();
    });
  }

  protected withJournalLock<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.journalQueue.then(operation);
    this.journalQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  protected async writeJournalUnlocked(entry: JournalEntry): Promise<number> {
    return this.writeJournalBytesUnlocked(journalLine(entry));
  }

  protected async writeJournalBytesUnlocked(bytes: Buffer): Promise<number> {
    if (!this.handle) {throw new Error('Remote write queue has not been prepared');}
    if (this.journalFailure) {throw this.journalFailure;}
    const offset = this.journalSize;
    try {
      await this.handle.writeFile(bytes);
      await this.handle.sync();
      this.journalSize = offset + bytes.length;
      this.journalRevision += 1;
      return offset;
    } catch (error) {
      try {
        const actualSize = (await this.handle.stat()).size;
        if (actualSize < offset) {throw new Error('Remote write queue journal is shorter than its tracked offset');}
        if (actualSize > offset) {
          await this.handle.truncate(offset);
          await this.handle.sync();
        }
        this.journalSize = offset;
      } catch (rollbackError) {
        const actualSize = await this.handle.stat().then((result) => result.size).catch(() => this.journalSize);
        this.journalSize = actualSize;
        this.journalFailure = new AggregateError(
          [error, rollbackError],
          'Unable to roll back a failed remote write queue journal append',
        );
        this.running = false;
        this.controller?.abort(this.journalFailure);
        this.wakeQueueWorkers();
        throw this.journalFailure;
      }
      throw error;
    }
  }

  protected async enqueueJournaledBatch(entries: readonly PendingEnqueue[]): Promise<boolean> {
    if (entries.length === 0) {return false;}
    const requestedBytes = entries.reduce((total, { line }) => total + line.length, 0);
    for (;;) {
      let compactionNeeded = false;
      let scheduleCompaction = false;
      const enqueued = await this.withJournalLock(async () => {
        const compactedSize = this.compactedJournalSize();
        const canFitAfterCompaction = entries.some(({ line }) =>
          compactedSize + line.length <= this.config.queueConfig.maxDiskBytes);
        if (
          this.journalSize + requestedBytes > this.config.queueConfig.maxDiskBytes
          && compactedSize < this.journalSize
          && canFitAfterCompaction
        ) {
          compactionNeeded = true;
          return false;
        }

        const accepted: PendingEnqueue[] = [];
        let acceptedBytes = 0;
        for (const entry of entries) {
          if (this.journalSize + acceptedBytes + entry.line.length > this.config.queueConfig.maxDiskBytes) {
            this.droppedRequests += 1;
            this.droppedSamples += entry.queued.samples + entry.queued.histograms;
            this.droppedExemplars += entry.queued.exemplars;
            continue;
          }
          accepted.push(entry);
          acceptedBytes += entry.line.length;
        }
        if (accepted.length === 0) {return false;}

        const bytes = Buffer.concat(accepted.map(({ line }) => line), acceptedBytes);
        const writeStartedAt = performance.now();
        let journalOffset: number;
        try {
          journalOffset = await this.writeJournalBytesUnlocked(bytes);
          this.enqueueBatches += 1;
        } finally {
          this.enqueueWriteDurationSecondsSum += (performance.now() - writeStartedAt) / 1_000;
          this.enqueueWriteDurationCount += 1;
        }
        let offset = journalOffset;
        for (const { queued, line, decompressedBytes } of accepted) {
          const maxMemoryBytes = this.config.queueConfig.maxMemoryBytes ?? DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES;
          this.enqueueReference(Object.freeze({
            id: queued.id,
            ...(queued.shard === undefined ? {} : { shard: queued.shard }),
            ...(this.pendingMemorySamples + queued.samples + queued.histograms <= this.config.queueConfig.capacity
              && this.pendingMemoryBytes + queued.body.length <= maxMemoryBytes
              ? { body: queued.body }
              : {}),
            samples: queued.samples,
            histograms: queued.histograms,
            exemplars: queued.exemplars,
            ...(queued.minTimestamp === undefined ? {} : { minTimestamp: queued.minTimestamp }),
            ...(queued.maxTimestamp === undefined ? {} : { maxTimestamp: queued.maxTimestamp }),
            protobufMessage: queued.protobufMessage,
            mode: queued.mode,
            decompressedBytes,
            journalOffset: offset,
            journalLength: line.length,
          }));
          offset += line.length;
        }
        this.enqueuedRequests += accepted.length;
        scheduleCompaction = this.shouldScheduleJournalCompaction();
        return true;
      });
      if (compactionNeeded) {
        await this.compactJournal();
        continue;
      }
      if (scheduleCompaction) {this.scheduleJournalCompaction();}
      return enqueued;
    }
  }

  protected shouldScheduleJournalCompaction(): boolean {
    const maxDiskBytes = this.config.queueConfig.maxDiskBytes;
    const journalWasteBytes = Math.max(0, this.journalSize - this.compactedJournalSize());
    const proactiveWasteThreshold = Math.min(
      8 * 1024 * 1024,
      Math.max(64 * 1024, maxDiskBytes * 0.01),
    );
    return journalWasteBytes > 0
      && (this.journalSize > maxDiskBytes
        || journalWasteBytes >= Math.max(8 * 1024 * 1024, this.pendingJournalBytes)
        || (this.journalSize >= maxDiskBytes * 0.75 && journalWasteBytes >= proactiveWasteThreshold));
  }

  protected async readPending(reference: PendingRequest): Promise<QueuedRequest> {
    const current = this.pendingById.get(reference.id) ?? reference;
    if (current.body) {
      return Object.freeze({
        id: current.id,
        ...(current.shard === undefined ? {} : { shard: current.shard }),
        body: current.body,
        samples: current.samples,
        histograms: current.histograms,
        exemplars: current.exemplars,
        ...(current.minTimestamp === undefined ? {} : { minTimestamp: current.minTimestamp }),
        ...(current.maxTimestamp === undefined ? {} : { maxTimestamp: current.maxTimestamp }),
        protobufMessage: current.protobufMessage,
        mode: current.mode,
      });
    }
    return this.withJournalRead(async (handle) => {
      const latest = this.pendingById.get(reference.id) ?? reference;
      if (latest.body) {
        return Object.freeze({
          id: latest.id,
          ...(latest.shard === undefined ? {} : { shard: latest.shard }),
          body: latest.body,
          samples: latest.samples,
          histograms: latest.histograms,
          exemplars: latest.exemplars,
          ...(latest.minTimestamp === undefined ? {} : { minTimestamp: latest.minTimestamp }),
          ...(latest.maxTimestamp === undefined ? {} : { maxTimestamp: latest.maxTimestamp }),
          protobufMessage: latest.protobufMessage,
          mode: latest.mode,
        });
      }
      const bytes = Buffer.allocUnsafe(latest.journalLength);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          latest.journalOffset + offset,
        );
        if (bytesRead === 0) {throw new TypeError(`Remote write queue record ${latest.id} is truncated`);}
        offset += bytesRead;
      }
      const raw = JSON.parse(bytes.toString('utf8')) as Partial<JournalEntry>;
      if (raw.type !== 'enqueue' || raw.id !== latest.id || typeof raw.body !== 'string') {
        throw new TypeError(`Remote write queue record ${latest.id} is invalid`);
      }
      const body = decodeRemoteWriteJournalBody(raw.body);
      if (snappyBlockDecompressedLength(body, Number.MAX_SAFE_INTEGER) !== latest.decompressedBytes) {
        throw new TypeError(`Remote write queue record ${latest.id} has changed size metadata`);
      }
      return Object.freeze({
        id: latest.id,
        ...(latest.shard === undefined ? {} : { shard: latest.shard }),
        body,
        samples: latest.samples,
        histograms: latest.histograms,
        exemplars: latest.exemplars,
        ...(latest.minTimestamp === undefined ? {} : { minTimestamp: latest.minTimestamp }),
        ...(latest.maxTimestamp === undefined ? {} : { maxTimestamp: latest.maxTimestamp }),
        protobufMessage: latest.protobufMessage,
        mode: latest.mode,
      });
    });
  }
}
