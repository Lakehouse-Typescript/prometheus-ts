import type { RemoteWriteConfig } from '../config/index.js';
import type { AppendData, RemoteWriteMetrics } from './write-manager-types.js';
import { displayTarget, queueIdentity, requestSettings } from './write-manager-utils.js';
import { RemoteWriteQueue } from './write-manager-queue.js';
import { log } from '../util/logger.js';

export class RemoteWriteManager {
  private queues: RemoteWriteQueue[] = [];
  private configs: readonly RemoteWriteConfig[];
  private externalLabels: Readonly<Record<string, string>>;
  private prepared = false;
  private running = false;
  private appendQueue: Promise<void> = Promise.resolve();
  private enqueueFailures = 0;
  private reloadsInProgress = 0;

  constructor(
    configs: readonly RemoteWriteConfig[],
    externalLabels: Readonly<Record<string, string>>,
    private readonly directory: string,
    private readonly enableTypeAndUnitLabels = false,
  ) {
    this.configs = configs;
    this.externalLabels = externalLabels;
    this.assertUniqueQueueIds(configs);
  }

  private assertUniqueQueueIds(configs: readonly RemoteWriteConfig[]): void {
    const identities = new Set<string>();
    for (const config of configs) {
      const identity = queueIdentity(config);
      if (identities.has(identity)) {throw new TypeError(`Remote write queue identity ${JSON.stringify(identity)} must be unique`);}
      identities.add(identity);
    }
  }

  private createQueues(configs: readonly RemoteWriteConfig[], externalLabels: Readonly<Record<string, string>>): RemoteWriteQueue[] {
    return configs.map((config) => new RemoteWriteQueue(
      config,
      externalLabels,
      this.directory,
      this.enableTypeAndUnitLabels,
    ));
  }

  /**
   * Checks that every queue's HTTP settings load (TLS files, credentials) without
   * opening any queue journal. Safe to call while another manager owns the same
   * directory, which is what config-reload validation needs.
   */
  async validate(): Promise<void> {
    for (const config of this.configs) {
      const settings = await requestSettings(config);
      await settings.client.close();
    }
  }

  async prepare(): Promise<void> {
    if (this.prepared) {return;}
    const queues = this.createQueues(this.configs, this.externalLabels);
    try {
      for (const queue of queues) {await queue.prepare();}
    } catch (error) {
      await Promise.allSettled(queues.map((queue) => queue.stop()));
      throw error;
    }
    this.queues = queues;
    this.prepared = true;
  }

  async start(): Promise<void> {
    await this.prepare();
    if (this.running) {return;}
    this.running = true;
    for (const queue of this.queues) {queue.start();}
  }

  async bootstrap(data: AppendData): Promise<void> {
    const operation = this.appendQueue.then(async () => {
      await this.prepare();
      await Promise.all(this.queues.map((queue) => queue.bootstrap(data)));
    });
    this.appendQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  needsBootstrap(): boolean {
    return this.queues.some((queue) => queue.needsBootstrap());
  }

  append(data: AppendData): Promise<void> {
    const operation = this.appendQueue.then(async () => {
      if (!this.prepared) {await this.prepare();}
      const results = await Promise.allSettled(this.queues.map((queue) => queue.append(data)));
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled') {continue;}
        const queue = this.queues[index];
        this.enqueueFailures += 1;
        if (this.enqueueFailures <= 3 || this.enqueueFailures % 100 === 0) {
          log('error', `Remote write queue for ${queue ? displayTarget(queue.config) : 'an endpoint'} could not persist an append; local samples were stored: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
        }
      }
    });
    this.appendQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async reload(
    configs: readonly RemoteWriteConfig[],
    externalLabels: Readonly<Record<string, string>>,
    replayData?: AppendData,
  ): Promise<void> {
    this.assertUniqueQueueIds(configs);
    this.reloadsInProgress += 1;
    const previousAppends = this.appendQueue;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    this.appendQueue = previousAppends.then(() => gate);
    let nextQueues: RemoteWriteQueue[] = [];
    try {
      await previousAppends;
      nextQueues = this.createQueues(configs, externalLabels);
      for (const queue of nextQueues) {await queue.prepare({ cleanInterruptedCompactions: false });}
      await Promise.all(this.queues.map((queue) => queue.stop()));
      if (this.running) {
        for (const queue of nextQueues) { queue.start(); }
      }
      if (replayData) {await Promise.all(nextQueues.map((queue) => queue.bootstrap(replayData)));}
      this.queues = nextQueues;
      this.configs = configs;
      this.externalLabels = externalLabels;
      this.prepared = true;
    } catch (error) {
      await Promise.allSettled(nextQueues.map((queue) => queue.stop()));
      throw error;
    } finally {
      releaseGate();
      this.reloadsInProgress -= 1;
    }
  }

  getMetrics(): RemoteWriteMetrics {
    const queues = this.queues.map((queue) => queue.metrics());
    return Object.freeze({
      endpoints: queues.length,
      pendingSamples: queues.reduce((total, metrics) => total + metrics.pendingSamples, 0),
      pendingRequests: queues.reduce((total, metrics) => total + metrics.pendingRequests, 0),
      pendingMemoryItems: queues.reduce((total, metrics) => total + metrics.pendingMemoryItems, 0),
      pendingMemorySamples: queues.reduce((total, metrics) => total + metrics.pendingMemorySamples, 0),
      pendingMemoryBytes: queues.reduce((total, metrics) => total + metrics.pendingMemoryBytes, 0),
      inFlightRequestBytes: queues.reduce((total, metrics) => total + metrics.inFlightRequestBytes, 0),
      memoryBytesLimit: queues.reduce((total, metrics) => total + metrics.memoryBytesLimit, 0),
      queueCapacity: queues.reduce((total, metrics) => total + metrics.queueCapacity, 0),
      metadataCatalogFamilies: queues.reduce((total, metrics) => total + metrics.metadataCatalogFamilies, 0),
      metadataCatalogEntries: queues.reduce((total, metrics) => total + metrics.metadataCatalogEntries, 0),
      pendingJournalBytes: queues.reduce((total, metrics) => total + metrics.pendingJournalBytes, 0),
      journalBytes: queues.reduce((total, metrics) => total + metrics.journalBytes, 0),
      journalBytesLimit: queues.reduce((total, metrics) => total + metrics.journalBytesLimit, 0),
      sentSamples: queues.reduce((total, metrics) => total + metrics.sentSamples, 0),
      failedSamples: queues.reduce((total, metrics) => total + metrics.failedSamples, 0),
      droppedSamples: queues.reduce((total, metrics) => total + metrics.droppedSamples, 0),
      droppedExemplars: queues.reduce((total, metrics) => total + metrics.droppedExemplars, 0),
      droppedRequests: queues.reduce((total, metrics) => total + metrics.droppedRequests, 0),
      enqueueFailures: this.enqueueFailures,
      enqueueBatches: queues.reduce((total, metrics) => total + metrics.enqueueBatches, 0),
      enqueuedRequests: queues.reduce((total, metrics) => total + metrics.enqueuedRequests, 0),
      enqueueWriteDurationSecondsSum: queues.reduce((total, metrics) => total + metrics.enqueueWriteDurationSecondsSum, 0),
      enqueueWriteDurationCount: queues.reduce((total, metrics) => total + metrics.enqueueWriteDurationCount, 0),
      journalRecoveries: queues.reduce((total, metrics) => total + metrics.journalRecoveries, 0),
      journalRecoveredRecords: queues.reduce((total, metrics) => total + metrics.journalRecoveredRecords, 0),
      journalCorruptRecords: queues.reduce((total, metrics) => total + metrics.journalCorruptRecords, 0),
      retriedRequests: queues.reduce((total, metrics) => total + metrics.retriedRequests, 0),
    });
  }

  lowestSentTimestamp(): number {
    if (this.reloadsInProgress > 0) {return 0;}
    if (this.queues.length === 0) {return 0;}
    let lowest = Number.POSITIVE_INFINITY;
    for (const queue of this.queues) {lowest = Math.min(lowest, queue.metrics().highestSentTimestamp);}
    return lowest;
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.all(this.queues.map((queue) => queue.stopWorker()));
    await this.appendQueue;
    await Promise.all(this.queues.map((queue) => queue.close()));
    this.prepared = false;
  }
}
