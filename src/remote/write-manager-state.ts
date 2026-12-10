import { createHash } from 'node:crypto';
import type { open } from 'node:fs/promises';
import type { RemoteWriteConfig } from '../config/index.js';
import type { MetricMetadata } from '../model/metadata.js';
import type { RemoteWriteNHCBConversionState } from './write-encode.js';
import type { PendingRequest, RequestSettings } from './write-manager-types.js';

export abstract class RemoteWriteQueueState {

  protected handle: Awaited<ReturnType<typeof open>> | undefined;
  protected readonly pending: PendingRequest[] = [];
  protected readonly pendingById = new Map<string, PendingRequest>();
  protected bootstrappedFingerprint: string | undefined;
  protected settings: RequestSettings | undefined;
  protected controller: AbortController | undefined;
  protected worker: Promise<void> | undefined;
  protected wakeWorker: (() => void) | undefined;
  protected running = false;
  protected journalSize = 0;
  protected pendingSamples = 0;
  protected pendingMemorySamples = 0;
  protected pendingMemoryItems = 0;
  protected pendingMemoryBytes = 0;
  protected inFlightRequestBytes = 0;
  protected pendingJournalBytes = 0;
  protected journalQueue: Promise<void> = Promise.resolve();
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
