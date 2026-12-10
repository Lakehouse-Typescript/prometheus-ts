import type { AlertmanagerNotifier } from './notifier/index.js';
import type { PrometheusConfig, PrometheusConfigOptions } from './config/index.js';
import type {
  PromQLQueryConcurrencyLimiter,
  PromQLQueryCostMetrics,
  PromQLQueryEngine,
  PromQLQueryPreparationLimiter,
} from './promql/engine.js';
import type { RuleManager } from './rules/manager.js';
import type { RuleGroup } from './rules/parser.js';
import type { ScrapeManager } from './scrape/manager.js';
import type { PrometheusHttpServerOptions, createPrometheusHttpServer } from './server/http.js';
import type { StatusNotifications } from './server/notifications.js';
import type { PrometheusQueryLog } from './server/query-log.js';
import type { PrometheusWebConfigManager } from './server/web-config.js';
import type { TimeSeriesDatabase } from './tsdb/database.js';
import type { WalReplayStatus } from './tsdb/wal-replay-status.js';
import type { PrometheusTracingManager } from './tracing/manager.js';
import type { CliOptions } from './cli-options.js';
import type { RemoteReadManager, RemoteWriteManager } from './remote/index.js';
import type { OtlpMetricsReceiver } from './otlp/index.js';

export type CliRuntimeContext = {
  options: CliOptions;
  config: PrometheusConfig;
  currentConfig: PrometheusConfig;
  currentRuleGroups: readonly RuleGroup[];
  configOptions: PrometheusConfigOptions;
  configPath: string;
  storagePath: string;
  preferStartTimestampProtocols: boolean;
  queryConcurrencyLimiter: PromQLQueryConcurrencyLimiter;
  queryPreparationLimiter: PromQLQueryPreparationLimiter;
  queryCostMetrics: PromQLQueryCostMetrics;
  queryLogger: PrometheusQueryLog;
  tracingManager: PrometheusTracingManager;
  webConfigManager: PrometheusWebConfigManager;
  statusNotifications: StatusNotifications;
  walReplayStatus: WalReplayStatus;
  serverOptions: PrometheusHttpServerOptions;
  server: ReturnType<typeof createPrometheusHttpServer>;
  shutdownSignal: Promise<void>;
  requestShutdown: () => void;
  beginShutdown: () => void;
  reloadConfiguration: () => Promise<void>;
  reloadQueue: Promise<void>;
  reloadConfigSuccess: boolean;
  lastConfigTime: string;
  databaseInitialized: boolean;
  runtimeReady: boolean;
  database: TimeSeriesDatabase;
  remoteReadManager: RemoteReadManager;
  otlpReceiver: OtlpMetricsReceiver;
  queryEngine: PromQLQueryEngine;
  scrapeManager: ScrapeManager;
  remoteWriteManager: RemoteWriteManager;
  removeRemoteWriteObserver: () => void;
  alertmanagerNotifier: AlertmanagerNotifier | undefined;
  ruleManager: RuleManager | undefined;
};
