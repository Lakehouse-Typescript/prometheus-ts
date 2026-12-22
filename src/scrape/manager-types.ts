import type { ScrapeConfig } from '../config/index.js';
import type { Label, MetricMetadata } from '../model/index.js';
import type { DiscoveredGroup } from './targets.js';
import type { FileTargetGroup } from '../discovery/file.js';

export type TargetStatus = Readonly<{
  job: string;
  instance: string;
  discoveredLabels: readonly Label[];
  labels: readonly Label[];
  scrapeUrl: string;
  scrapeTimeoutMs: number;
  health: 'up' | 'down' | 'unknown';
  lastScrape: number | undefined;
  lastScrapeDurationSeconds: number | undefined;
  lastError: string | undefined;
  scrapeIntervalMs: number;
}>;

export type TargetMetricMetadataSet = Readonly<{
  targetLabels: readonly Label[];
  metadata: readonly MetricMetadata[];
}>;

export type ScrapeManagerMetrics = Readonly<{
  pools: readonly Readonly<{
    jobName: string;
    targetLimit: number;
    targets: number;
  }>[];
  exceededTargetLimitTotal: number;
  exceededNativeHistogramBucketLimitTotal: number;
  scrapeIterationsMissedTotal: number;
  startTimestampSynthesisOutOfOrderTotal: number;
  scrapeFailureLogEnabled: boolean;
  scrapeFailureLogFailuresTotal: number;
}>;

export type ScrapeManagerOptions = Readonly<{
  parseStartTimestamps?: boolean;
  synthesizeStartTimestamps?: boolean;
  enableMetadataRelabeling?: boolean;
  enableTypeAndUnitLabels?: boolean;
  enableOpenMetrics2?: boolean;
  enableZstdScrape?: boolean;
  discoveryOnly?: boolean;
  onDiscoveredGroups?: (groups: readonly DiscoveredGroup[]) => void | Promise<void>;
}>;

export type TargetWorker = {
  controller: AbortController;
  promise: Promise<void>;
};

export type ProviderDiscovery = Readonly<{
  read: (signal: AbortSignal) => Promise<readonly FileTargetGroup[]>;
  close?: () => Promise<void> | void;
}>;

export type ProviderDiscoveryLoopOptions = Readonly<{
  provider: string;
  job: ScrapeConfig;
  index: number;
  refreshIntervalMs: number;
  signal: AbortSignal;
  groupsByConfig: Map<string, readonly FileTargetGroup[]>;
  createDiscovery: () => Promise<ProviderDiscovery>;
}>;

