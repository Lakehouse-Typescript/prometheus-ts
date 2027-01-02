import type { PrometheusConfig } from '../config/index.js';
import type { TimeSeriesDatabase } from '../tsdb/database.js';
import type { ScrapeManager } from '../scrape/manager.js';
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
import { type PrometheusHttpServer, serverGroups, serverStatusNotifications } from './http-state.js';
export {
  type PrometheusHttpServer,
  serverGroups,
  serverStatusNotifications,
  agentEndpoints,
  targetsDataAsync,
} from './http-state.js';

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
