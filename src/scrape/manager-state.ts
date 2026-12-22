import { resolve } from 'node:path';
import type { FSWatcher } from 'node:fs';
import {
  getScrapeConfigBaseDirectory,
  type PrometheusConfig,
  type ScrapeConfig,
} from '../config/index.js';
import { getLabel, type MetricMetadata, type Sample } from '../model/index.js';
import type { Appendable } from '../storage/interfaces.js';
import type { HttpClient } from '../util/http-client.js';
import { PrometheusScrapeFailureLog } from './failure-log.js';
import { createTargetLists, targetUrl as scrapeUrl, type DroppedTarget, type Target } from './targets.js';
import type { StartTimestampSynthesisState } from './start-timestamp-synthesis.js';
import type { FileTargetGroup } from '../discovery/file.js';
import type {
  ScrapeManagerOptions,
  TargetStatus,
  TargetWorker,
} from './manager-types.js';
import {
  providerDiscoveryDefinitions,
  type ProviderDiscoveryKey,
} from './manager-provider-registry.js';

export abstract class ScrapeManagerState {
  protected readonly parseStartTimestamps: boolean;
  protected readonly synthesizeStartTimestamps: boolean;
  protected readonly enableMetadataRelabeling: boolean;
  protected readonly enableTypeAndUnitLabels: boolean;
  protected readonly enableOpenMetrics2: boolean;
  protected readonly enableZstdScrape: boolean;
  protected readonly targets = new Map<string, Target>();
  protected readonly status = new Map<string, TargetStatus>();
  protected droppedTargets: readonly DroppedTarget[] = Object.freeze([]);
  protected readonly previousSamples = new Map<string, Map<string, Sample>>();
  protected readonly startTimestampSynthesisByTarget = new Map<string, Map<string, StartTimestampSynthesisState>>();
  protected readonly explicitTimestampSeriesByTarget = new Map<string, Set<string>>();
  protected readonly metadataByTarget = new Map<string, readonly MetricMetadata[]>();
  protected readonly targetWorkers = new Map<string, TargetWorker>();
  protected readonly fileGroups = new Map<string, Map<string, readonly FileTargetGroup[]>>();
  protected readonly providerGroups = new Map<
    ProviderDiscoveryKey,
    Map<string, readonly FileTargetGroup[]>
  >(providerDiscoveryDefinitions.map(({ key }) => [
    key,
    new Map<string, readonly FileTargetGroup[]>(),
  ] as const));
  protected readonly httpDiscoveryClients = new Map<string, HttpClient>();
  protected readonly consulDiscoveryClients = new Map<string, HttpClient>();
  protected readonly targetLimitErrors = new Map<string, string>();
  protected readonly scrapeHttpClients = new Map<string, HttpClient>();
  protected readonly fileWatchers = new Map<string, FSWatcher>();
  protected controller: AbortController | undefined;
  protected discoveryLoops: Promise<void>[] = [];
  protected watchRefreshTimer: NodeJS.Timeout | undefined;
  protected kubernetesRefreshTimer: NodeJS.Timeout | undefined;
  protected refreshQueue: Promise<void> = Promise.resolve();
  protected exceededTargetLimitTotal = 0;
  protected exceededNativeHistogramBucketLimitTotal = 0;
  protected scrapeIterationsMissedTotal = 0;
  protected startTimestampSynthesisOutOfOrderTotal = 0;
  protected readonly scrapeFailureLog = new PrometheusScrapeFailureLog();
  protected readonly discoveryOnly: boolean;
  protected readonly onDiscoveredGroups: ScrapeManagerOptions['onDiscoveredGroups'];

  constructor(
    protected config: PrometheusConfig,
    protected readonly storage: Appendable,
    protected readonly baseDirectory = process.cwd(),
    options: ScrapeManagerOptions = {},
  ) {
    this.parseStartTimestamps = options.parseStartTimestamps ?? false;
    this.synthesizeStartTimestamps = options.synthesizeStartTimestamps ?? false;
    this.enableMetadataRelabeling = options.enableMetadataRelabeling ?? false;
    this.enableTypeAndUnitLabels = options.enableTypeAndUnitLabels ?? false;
    this.enableOpenMetrics2 = options.enableOpenMetrics2 ?? false;
    this.enableZstdScrape = options.enableZstdScrape ?? false;
    this.discoveryOnly = options.discoveryOnly ?? false;
    this.onDiscoveredGroups = options.onDiscoveredGroups;
    const targetLists = createTargetLists(config);
    for (const target of targetLists.activeTargets) {this.addTarget(target);}
    this.retainDroppedTargets(targetLists.droppedTargets);
  }

  protected providerGroupsFor(
    provider: ProviderDiscoveryKey,
  ): Map<string, readonly FileTargetGroup[]> {
    const groups = this.providerGroups.get(provider);
    if (!groups) {
      throw new Error(`Missing discovery group state for ${provider}`);
    }
    return groups;
  }

  protected baseDirectoryForJob(job: ScrapeConfig): string {
    return getScrapeConfigBaseDirectory(this.config, job.jobName) ?? this.baseDirectory;
  }

  protected addTarget(target: Target): void {
    this.targets.set(target.id, target);
    this.status.set(target.id, {
      job: target.job.jobName,
      instance: getLabel(target.labels, 'instance') ?? target.address,
      discoveredLabels: target.discoveredLabels,
      labels: target.labels,
      scrapeUrl: scrapeUrl(target).toString(),
      scrapeTimeoutMs: target.job.scrapeTimeoutMs,
      health: 'unknown',
      lastScrape: undefined,
      lastScrapeDurationSeconds: undefined,
      lastError: 'Waiting for the first scrape',
      scrapeIntervalMs: target.job.scrapeIntervalMs,
    });
    if (this.controller && !this.controller.signal.aborted) {this.startTarget(target, this.controller.signal);}
  }

  protected scrapeFailureLogPaths(config: PrometheusConfig): readonly string[] {
    return config.scrapeConfigs.flatMap((job) => {
      const path = job.scrapeFailureLogFile ?? config.scrapeFailureLogFile;
      return path === undefined ? [] : [resolve(this.baseDirectoryForJob(job), path)];
    });
  }

  protected scrapeFailureLogPath(job: ScrapeConfig): string | undefined {
    const path = job.scrapeFailureLogFile ?? this.config.scrapeFailureLogFile;
    return path === undefined ? undefined : resolve(this.baseDirectoryForJob(job), path);
  }

  protected retainDroppedTargets(targets: readonly DroppedTarget[]): void {
    const counts = new Map<string, number>();
    this.droppedTargets = Object.freeze(targets.filter(({ jobName }) => {
      const limit = this.config.scrapeConfigs.find(({ jobName: name }) => name === jobName)?.keepDroppedTargets ?? 0;
      const count = counts.get(jobName) ?? 0;
      if (limit > 0 && count >= limit) {return false;}
      counts.set(jobName, count + 1);
      return true;
    }));
  }


  protected abstract startTarget(target: Target, parentSignal: AbortSignal): void;
  protected abstract runTarget(target: Target, signal: AbortSignal): Promise<void>;
  protected abstract reconcileTargets(): Promise<void>;
  protected abstract scheduleKubernetesRefresh(): void;
}
