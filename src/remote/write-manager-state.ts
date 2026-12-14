import { createHash } from 'node:crypto';
import type { open } from 'node:fs/promises';
import type { RemoteWriteConfig } from '../config/index.js';
import type { MetricMetadata } from '../model/metadata.js';
import type { RemoteWriteNHCBConversionState } from './write-encode.js';
import type { PendingRequest, RequestSettings } from './write-manager-types.js';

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
  protected readonly nhcbConversionState: RemoteWriteNHCBConversionState = new Map();

  protected onPendingReferenceEnqueued(_queued: PendingRequest): void {}
  protected onPendingReferenceRemoved(_queued: PendingRequest): void {}
  protected onPendingReferencesReplaced(_queued: readonly PendingRequest[]): void {}

  constructor(
    readonly config: RemoteWriteConfig,
    protected readonly externalLabels: Readonly<Record<string, string>>,
    protected readonly directory: string,
    protected readonly enableTypeAndUnitLabels = false,
  ) {}

  protected usesStatelessV2(): boolean {
    return this.config.protobufMessage === 'io.prometheus.write.v2.Request' && this.config.mode !== 'none';
  }

  protected rememberMetadata(entries: readonly MetricMetadata[]): void {
    if (!this.usesStatelessV2()) {return;}
    for (const entry of entries) {
      const variants = this.metadataCatalog.get(entry.metricFamilyName) ?? [];
      if (variants.some((candidate) => candidate.type === entry.type
        && candidate.help === entry.help
        && candidate.unit === entry.unit)) {continue;}
      variants.push(entry);
      this.metadataCatalog.set(entry.metricFamilyName, variants);
      this.metadataCatalogEntryCount += 1;
    }
  }

  protected wakeQueueWorkers(): void {
    for (const wake of this.wakeWorkers) {wake();}
    this.wakeWorkers.clear();
  }

  protected async withJournalRead<T>(
    operation: (handle: Awaited<ReturnType<typeof open>>) => Promise<T>,
  ): Promise<T> {
    while (this.journalRewriteActive) {
      await new Promise<void>((resolve) => this.journalReaderWaiters.add(resolve));
    }
    const handle = this.handle;
    if (!handle) {throw new Error('Remote write queue has not been prepared');}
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
    if (this.activeJournalReaders === 0) {return;}
    await new Promise<void>((resolve) => {
      this.journalReadersDrained = resolve;
    });
  }

  protected endJournalRewrite(): void {
    this.journalRewriteActive = false;
    for (const resolve of this.journalReaderWaiters) {resolve();}
    this.journalReaderWaiters.clear();
  }

  protected bootstrapFingerprint(): string {
    return createHash('sha256').update(JSON.stringify({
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
    })).digest('hex');
  }
}
