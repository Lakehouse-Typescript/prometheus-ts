import { decodeRemoteWriteJournalBody } from './write-manager-utils.js';
import { snappyBlockDecompressedLength } from './write-v1-snappy.js';
import { createHash } from 'node:crypto';
import type { open } from 'node:fs/promises';
import {
  DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES,
  DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES,
  type RemoteWriteConfig,
} from '../config/index.js';
import type { MetricMetadata } from '../model/metadata.js';
import type { RemoteWriteNHCBConversionState } from './write-encode.js';
import type {
  JournalEntry,
  PendingRequest,
  QueuedRequest,
  RequestSettings,
} from './write-manager-types.js';

export abstract class RemoteWriteQueueState {
  protected handle: Awaited<ReturnType<typeof open>> | undefined;
  protected readonly pending: Array<PendingRequest | undefined> = [];
  protected readonly pendingById = new Map<string, PendingRequest>();
  protected readonly pendingIndexById = new Map<string, number>();
  protected pendingTombstones = 0;
  protected bootstrappedFingerprint: string | undefined;
  protected settings: RequestSettings | undefined;
  protected controller: AbortController | undefined;
  protected worker: Promise<void> | undefined;
  protected readonly wakeWorkers = new Set<() => void>();
  protected serializeNewRequestsUntilDrain = false;
  protected activeAppendOperations = 0;
  private journalRewriteActive = false;
  private activeJournalReaders = 0;
  private readonly journalReaderWaiters = new Set<() => void>();
  private journalReadersDrained: (() => void) | undefined;
  protected running = false;
  protected journalSize = 0;
  protected pendingSamples = 0;
  protected pendingMemorySamples = 0;
  protected pendingMemoryItems = 0;
  protected pendingMemoryBytes = 0;
  protected inFlightRequestBytes = 0;
  protected pendingJournalBytes = 0;
  protected journalQueue: Promise<void> = Promise.resolve();
  protected journalRevision = 0;
  protected journalFailure: Error | undefined;
  protected highestSentTimestamp = 0;
  protected pendingBootstrapFingerprint: string | undefined;
  protected sentSamples = 0;
  protected failedSamples = 0;
  protected droppedSamples = 0;
  protected droppedExemplars = 0;
  protected droppedRequests = 0;
  protected readonly metadataCatalog = new Map<string, MetricMetadata[]>();
  protected metadataCatalogEntryCount = 0;
  protected enqueueBatches = 0;
  protected enqueuedRequests = 0;
  protected enqueueWriteDurationSecondsSum = 0;
  protected enqueueWriteDurationCount = 0;
  protected journalRecoveries = 0;
  protected journalRecoveredRecords = 0;
  protected journalCorruptRecords = 0;
  protected retriedRequests = 0;
  protected readonly nhcbConversionState: RemoteWriteNHCBConversionState =
    new Map();

  protected onPendingReferenceEnqueued(_queued: PendingRequest): void {}
  protected onPendingReferenceRemoved(_queued: PendingRequest): void {}
  protected onPendingReferencesReplaced(
    _queued: readonly PendingRequest[],
  ): void {}

  constructor(
    readonly config: RemoteWriteConfig,
    protected readonly externalLabels: Readonly<Record<string, string>>,
    protected readonly directory: string,
    protected readonly enableTypeAndUnitLabels = false,
  ) {}

  protected usesStatelessV2(): boolean {
    return (
      this.config.protobufMessage === 'io.prometheus.write.v2.Request' &&
      this.config.mode !== 'none'
    );
  }

  protected rememberMetadata(entries: readonly MetricMetadata[]): void {
    if (!this.usesStatelessV2()) {
      return;
    }
    for (const entry of entries) {
      const variants = this.metadataCatalog.get(entry.metricFamilyName) ?? [];
      if (
        variants.some(
          (candidate) =>
            candidate.type === entry.type &&
            candidate.help === entry.help &&
            candidate.unit === entry.unit,
        )
      ) {
        continue;
      }
      variants.push(entry);
      this.metadataCatalog.set(entry.metricFamilyName, variants);
      this.metadataCatalogEntryCount += 1;
    }
  }

  protected wakeQueueWorkers(): void {
    for (const wake of this.wakeWorkers) {
      wake();
    }
    this.wakeWorkers.clear();
  }

  protected async withJournalRead<T>(
    operation: (handle: Awaited<ReturnType<typeof open>>) => Promise<T>,
  ): Promise<T> {
    while (this.journalRewriteActive) {
      await new Promise<void>((resolve) =>
        this.journalReaderWaiters.add(resolve),
      );
    }
    const handle = this.handle;
    if (!handle) {
      throw new Error('Remote write queue has not been prepared');
    }
    this.activeJournalReaders += 1;
    try {
      return await operation(handle);
    } finally {
      this.activeJournalReaders -= 1;
      if (this.activeJournalReaders === 0) {
        this.journalReadersDrained?.();
        this.journalReadersDrained = undefined;
      }
    }
  }

  protected async beginJournalRewrite(): Promise<void> {
    this.journalRewriteActive = true;
    if (this.activeJournalReaders === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.journalReadersDrained = resolve;
    });
  }

  protected endJournalRewrite(): void {
    this.journalRewriteActive = false;
    for (const resolve of this.journalReaderWaiters) {
      resolve();
    }
    this.journalReaderWaiters.clear();
  }

  protected bootstrapFingerprint(): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          url: this.config.url,
          protobufMessage: this.config.protobufMessage,
          mode: this.config.mode,
          sendExemplars: this.config.sendExemplars,
          sendNativeHistograms: this.config.sendNativeHistograms,
          convertNHCBToClassic: this.config.convertNHCBToClassic ?? false,
          sendMetadata: this.config.sendMetadata,
          enableTypeAndUnitLabels: this.enableTypeAndUnitLabels,
          writeRelabelConfigs: this.config.writeRelabelConfigs,
          externalLabels: this.externalLabels,
        }),
      )
      .digest('hex');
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
      if (!queued) {
        continue;
      }
      if (queued.minTimestamp === undefined) {
        safeSentTimestamp = 0;
        break;
      }
      if (
        queued.minTimestamp !== undefined &&
        queued.minTimestamp <= safeSentTimestamp
      ) {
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
      inFlightRequestBytesLimit:
        this.config.queueConfig.maxInFlightBytes ??
        DEFAULT_REMOTE_WRITE_MAX_IN_FLIGHT_BYTES,
      memoryBytesLimit:
        this.config.queueConfig.maxMemoryBytes ??
        DEFAULT_REMOTE_WRITE_MAX_MEMORY_BYTES,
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
  protected async readPending(
    reference: PendingRequest,
  ): Promise<QueuedRequest> {
    const current = this.pendingById.get(reference.id) ?? reference;
    if (current.body) {
      return Object.freeze({
        id: current.id,
        ...(current.shard === undefined ? {} : { shard: current.shard }),
        body: current.body,
        samples: current.samples,
        histograms: current.histograms,
        exemplars: current.exemplars,
        ...(current.minTimestamp === undefined
          ? {}
          : { minTimestamp: current.minTimestamp }),
        ...(current.maxTimestamp === undefined
          ? {}
          : { maxTimestamp: current.maxTimestamp }),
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
          ...(latest.minTimestamp === undefined
            ? {}
            : { minTimestamp: latest.minTimestamp }),
          ...(latest.maxTimestamp === undefined
            ? {}
            : { maxTimestamp: latest.maxTimestamp }),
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
        if (bytesRead === 0) {
          throw new TypeError(
            `Remote write queue record ${latest.id} is truncated`,
          );
        }
        offset += bytesRead;
      }
      const raw = JSON.parse(bytes.toString('utf8')) as Partial<JournalEntry>;
      if (
        raw.type !== 'enqueue' ||
        raw.id !== latest.id ||
        typeof raw.body !== 'string'
      ) {
        throw new TypeError(
          `Remote write queue record ${latest.id} is invalid`,
        );
      }
      const body = decodeRemoteWriteJournalBody(raw.body);
      if (
        snappyBlockDecompressedLength(body, Number.MAX_SAFE_INTEGER) !==
        latest.decompressedBytes
      ) {
        throw new TypeError(
          `Remote write queue record ${latest.id} has changed size metadata`,
        );
      }
      return Object.freeze({
        id: latest.id,
        ...(latest.shard === undefined ? {} : { shard: latest.shard }),
        body,
        samples: latest.samples,
        histograms: latest.histograms,
        exemplars: latest.exemplars,
        ...(latest.minTimestamp === undefined
          ? {}
          : { minTimestamp: latest.minTimestamp }),
        ...(latest.maxTimestamp === undefined
          ? {}
          : { maxTimestamp: latest.maxTimestamp }),
        protobufMessage: latest.protobufMessage,
        mode: latest.mode,
      });
    });
  }
}
