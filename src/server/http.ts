import type { Server } from 'node:http';
import type { Http2SecureServer } from 'node:http2';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsToObject } from '../model/index.js';
import type { PrometheusConfig } from '../config/index.js';
import type { TimeSeriesDatabase } from '../tsdb/database.js';
import type { ScrapeManager, TargetStatus } from '../scrape/manager.js';
import type { DroppedTarget } from '../scrape/targets.js';
import type { PromQLQueryEngine } from '../promql/engine.js';
import type { RuleManager } from '../rules/manager.js';
import type { AlertmanagerNotifier } from '../notifier/index.js';
import type { RemoteReadManager } from '../remote/read-manager.js';
import type { RemoteWriteManager } from '../remote/write-manager.js';
import type { OtlpMetricsReceiver } from '../otlp/index.js';
import type { PrometheusWebConfigManager } from './web-config.js';
import type { StatusNotifications } from './notifications.js';
import type { WalReplayStatus } from '../tsdb/wal-replay-status.js';
import type { PrometheusTracingManager } from '../tracing/manager.js';
import { formatDuration } from '../util/duration.js';

export { handleQueryApiRoute } from './http-query-api.js';
export {
  handleSeriesSelectionApiRoute,
  handleMetadataAndRulesApiRoute,
} from './http-metadata-api.js';
export { handleStatusApiRoute } from './http-status-api.js';
export { createPrometheusHttpServer } from './http-create-server.js';

export type ListenAddress = Readonly<{
  host: string;
  port: number;
}>;

export type PrometheusHttpServer = Server | Http2SecureServer;

export const serverGroups = new WeakMap<
  PrometheusHttpServer,
  readonly PrometheusHttpServer[]
>();
export const serverStatusNotifications = new WeakMap<
  PrometheusHttpServer,
  StatusNotifications
>();

export type PrometheusHttpServerOptions = {
  agentMode?: boolean;
  externalUrl?: string;
  routePrefix?: string;
  consoleTemplatesPath?: string;
  consoleLibrariesPath?: string;
  userAssetsPath?: string | undefined;
  listenAddresses?: readonly ListenAddress[];
  maxConnections?: number;
  database: TimeSeriesDatabase;
  queryEngine: PromQLQueryEngine;
  scrapeManager: ScrapeManager;
  config: PrometheusConfig;
  enableRemoteWriteReceiver?: boolean;
  enableExemplarStorage?: boolean;
  enableOpenMetrics2?: boolean;
  enableMetadataRelabeling?: boolean;
  enableTypeAndUnitLabels?: boolean;
  enableStartTimestampSynthesis?: boolean;
  enableAdminApi?: boolean;
  flags?: Readonly<Record<string, string>>;
  ruleManager?: RuleManager;
  notifier?: AlertmanagerNotifier;
  remoteWriteManager?: RemoteWriteManager;
  remoteReadManager?: RemoteReadManager;
  otlpReceiver?: OtlpMetricsReceiver;
  remoteReadMaxRequestBytes?: number;
  tracingManager?: PrometheusTracingManager;
  enableOtlpReceiver?: boolean;
  enableOtlpNativeDeltaIngestion?: boolean;
  enableConcurrentRuleEval?: boolean;
  version?: string;
  enableLifecycle?: boolean;
  runtimeStatus?: () => Readonly<{
    reloadConfigSuccess: boolean;
    lastConfigTime: string;
  }>;
  queryLogMetrics?: () => Readonly<{ enabled: boolean; failures: number }>;
  webSearchMaxLimit?: number;
  webCorsOrigin?: string;
  reloadConfig?: () => Promise<void>;
  requestShutdown?: () => void;
  isReady?: () => boolean;
  webConfigManager?: PrometheusWebConfigManager;
  onWebConfigReloadError?: (error: Error) => void;
  notifications?: StatusNotifications;
  walReplayStatus?: WalReplayStatus;
  isDatabaseInitialized?: () => boolean;
};

export const agentEndpoints = new Set([
  '/',
  '/targets',
  '/metrics',
  '/api/v1/openapi.yaml',
  '/api/v1/features',
  '/api/v1/notifications',
  '/api/v1/notifications/live',
  '/api/v1/scrape_pools',
  '/api/v1/scrape_pools/config',
  '/api/v1/targets',
  '/api/v1/targets/metadata',
  '/api/v1/targets/relabel_steps',
  '/api/v1/status/buildinfo',
  '/api/v1/status/config',
  '/api/v1/status/flags',
  '/api/v1/status/runtimeinfo',
  '/api/v1/status/self_metrics',
]);

export async function targetsDataAsync(
  targets: readonly TargetStatus[],
  droppedTargets: readonly DroppedTarget[],
  signal: AbortSignal,
): Promise<
  Readonly<{
    activeTargets: readonly unknown[];
    droppedTargets: readonly unknown[];
  }>
> {
  const activeTargets: unknown[] = [];
  const formattedDroppedTargets: unknown[] = [];
  let processed = 0;
  for (const target of targets) {
    activeTargets.push({
      discoveredLabels: labelsToObject(target.discoveredLabels),
      labels: labelsToObject(target.labels),
      scrapePool: target.job,
      scrapeUrl: target.scrapeUrl,
      globalUrl: target.scrapeUrl,
      lastError: target.lastError ?? '',
      lastScrape:
        target.lastScrape === undefined
          ? '0001-01-01T00:00:00Z'
          : new Date(target.lastScrape).toISOString(),
      lastScrapeDuration: target.lastScrapeDurationSeconds ?? 0,
      health: target.health,
      scrapeInterval: formatDuration(target.scrapeIntervalMs),
      scrapeTimeout: formatDuration(target.scrapeTimeoutMs),
    });
    processed += 1;
    if (processed % 1_024 === 0) {
      signal.throwIfAborted();
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
  }
  for (const target of droppedTargets) {
    formattedDroppedTargets.push({
      discoveredLabels: labelsToObject(target.discoveredLabels),
      scrapePool: target.jobName,
      ...(target.error === undefined ? {} : { lastError: target.error }),
    });
    processed += 1;
    if (processed % 1_024 === 0) {
      signal.throwIfAborted();
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
  }
  signal.throwIfAborted();
  return {
    activeTargets,
    droppedTargets: formattedDroppedTargets,
  };
}

export async function listen(
  server: PrometheusHttpServer,
  address: ListenAddress | readonly ListenAddress[],
): Promise<void> {
  const servers = serverGroups.get(server) ?? [server];
  const addresses = Array.isArray(address) ? address : [address];
  if (addresses.length !== servers.length) {
    throw new RangeError(
      'The server has ' +
        `${servers.length}` +
        ' listener(s), but ' +
        `${addresses.length}` +
        ' address(es) were supplied',
    );
  }
  const attempts = await Promise.allSettled(
    servers.map((listener, index) =>
      listenOneHttpServer(listener, addresses[index]!),
    ),
  );
  const failure = attempts.find(
    (attempt): attempt is PromiseRejectedResult =>
      attempt.status === 'rejected',
  );
  if (failure) {
    await closeOneHttpServer(server);
    throw failure.reason;
  }
}

async function listenOneHttpServer(
  server: PrometheusHttpServer,
  address: ListenAddress,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(address.port, address.host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

async function closeOneHttpServer(server: PrometheusHttpServer): Promise<void> {
  const servers = serverGroups.get(server) ?? [server];
  if (!servers.some((listener) => listener.listening)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export async function closeHttpServer(
  server: PrometheusHttpServer,
): Promise<void> {
  serverStatusNotifications.get(server)?.close();
  await closeOneHttpServer(server);
}
