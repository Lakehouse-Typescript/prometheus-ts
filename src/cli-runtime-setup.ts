import { dirname, join, resolve } from 'node:path';
import { log } from './util/logger.js';
import {
  loadPrometheusConfig,
  type PrometheusConfigOptions,
} from './config/index.js';
import {
  PromQLQueryConcurrencyLimiter,
  PromQLQueryCostMetrics,
  PromQLQueryEngine,
  PromQLQueryPreparationLimiter,
} from './promql/engine.js';
import { loadRuleGroups, resolveRuleFiles } from './rules/parser.js';
import { RuleManager } from './rules/manager.js';
import { ScrapeManager } from './scrape/manager.js';
import {
  closeHttpServer,
  createPrometheusHttpServer,
  listen,
  type PrometheusHttpServerOptions,
} from './server/http.js';
import {
  STARTING_UP_NOTIFICATION,
  StatusNotifications,
} from './server/notifications.js';
import { TimeSeriesDatabase } from './tsdb/database.js';
import { AlertmanagerNotifier } from './notifier/index.js';
import { RemoteReadManager, RemoteWriteManager } from './remote/index.js';
import { OtlpMetricsReceiver } from './otlp/index.js';
import { PrometheusWebConfigManager } from './server/web-config.js';
import { PrometheusQueryLog } from './server/query-log.js';
import { WalReplayStatus } from './tsdb/wal-replay-status.js';
import { PrometheusTracingManager } from './tracing/manager.js';
import { resolveExternalUrlForTls, type CliOptions } from './cli-options.js';
import type { CliRuntimeContext } from './cli-runtime-state.js';

export async function createCliRuntime(
  options: CliOptions,
): Promise<CliRuntimeContext> {
  const webConfigManager = await PrometheusWebConfigManager.open(
    options.webConfigFile,
  );
  const externalUrl = resolveExternalUrlForTls(
    options.externalUrl,
    options.externalUrlExplicit,
    webConfigManager.snapshot.config.tlsEnabled,
  );
  const statusFlags = Object.freeze({
    ...options.statusFlags,
    'web.external-url': externalUrl,
  });
  const statusNotifications = new StatusNotifications(
    options.webMaxNotificationSubscribers,
  );
  const preferStartTimestampProtocols =
    options.storeStartTimestamps ||
    options.createdTimestampZeroIngestion ||
    options.synthesizeStartTimestamps;
  const configOptions: PrometheusConfigOptions = {
    preferStartTimestampProtocols,
    enableOpenMetrics2: options.enableOpenMetrics2,
  };
  const config = await loadPrometheusConfig(options.configFile, configOptions);
  const queryLogger = new PrometheusQueryLog();
  const tracingManager = new PrometheusTracingManager((error) => {
    log('error', `Tracing exporter shutdown failed: ${error.message}`);
  });
  const configPath = resolve(options.configFile);
  const storagePath = options.agent
    ? options.agentStoragePath
    : options.storagePath;
  const ruleGroups = options.agent
    ? []
    : await loadInitialRuleGroups(options, configPath, config);
  const walReplayStatus = new WalReplayStatus();
  const runtime: CliRuntimeContext = {
    options,
    config,
    currentConfig: config,
    currentRuleGroups: ruleGroups,
    configOptions,
    configPath,
    storagePath,
    preferStartTimestampProtocols,
    queryConcurrencyLimiter: new PromQLQueryConcurrencyLimiter(
      options.queryMaxConcurrency,
    ),
    queryPreparationLimiter: new PromQLQueryPreparationLimiter(
      options.queryMaxInFlightSamples,
      options.queryMaxSamples,
    ),
    queryCostMetrics: new PromQLQueryCostMetrics(),
    queryLogger,
    tracingManager,
    webConfigManager,
    statusNotifications,
    walReplayStatus,
    serverOptions: undefined as unknown as PrometheusHttpServerOptions,
    server: undefined as unknown as ReturnType<
      typeof createPrometheusHttpServer
    >,
    shutdownSignal: Promise.resolve(),
    requestShutdown: () => undefined,
    beginShutdown: () => undefined,
    reloadConfiguration: async () => undefined,
    reloadQueue: Promise.resolve(),
    reloadConfigSuccess: true,
    lastConfigTime: new Date().toISOString(),
    databaseInitialized: false,
    runtimeReady: false,
    database: undefined as unknown as TimeSeriesDatabase,
    remoteReadManager: undefined as unknown as RemoteReadManager,
    otlpReceiver: undefined as unknown as OtlpMetricsReceiver,
    queryEngine: undefined as unknown as PromQLQueryEngine,
    scrapeManager: undefined as unknown as ScrapeManager,
    remoteWriteManager: undefined as unknown as RemoteWriteManager,
    removeRemoteWriteObserver: () => undefined,
    alertmanagerNotifier: undefined as AlertmanagerNotifier | undefined,
    ruleManager: undefined as RuleManager | undefined,
  };
  runtime.serverOptions = createServerOptions(
    runtime,
    externalUrl,
    statusFlags,
  );
  runtime.server = createPrometheusHttpServer(runtime.serverOptions);
  runtime.shutdownSignal = new Promise<void>((resolveShutdown) => {
    runtime.requestShutdown = resolveShutdown;
  });
  return runtime;
}

async function loadInitialRuleGroups(
  options: CliOptions,
  configPath: string,
  config: Awaited<ReturnType<typeof loadPrometheusConfig>>,
) {
  const ruleFiles = await resolveRuleFiles(
    dirname(configPath),
    config.ruleFiles,
    { allowMissing: true },
  );
  return loadRuleGroups(ruleFiles, config.evaluationIntervalMs, {
    allowUnquotedUTF8Names: options.enableUnquotedUTF8Names,
    enableExperimentalFunctions: options.enableExperimentalFunctions,
    enableBinopFillModifiers: options.enablePromQLBinopFillModifiers,
    defaultQueryOffsetMs: config.ruleQueryOffsetMs,
  });
}

function createServerOptions(
  runtime: CliRuntimeContext,
  externalUrl: string,
  statusFlags: Readonly<Record<string, string>>,
): PrometheusHttpServerOptions {
  const {
    options,
    config,
    queryLogger,
    tracingManager,
    walReplayStatus,
    webConfigManager,
    statusNotifications,
  } = runtime;
  return {
    database: undefined as unknown as TimeSeriesDatabase,
    queryEngine: undefined as unknown as PromQLQueryEngine,
    scrapeManager: undefined as unknown as ScrapeManager,
    config,
    agentMode: options.agent,
    listenAddresses: options.listenAddresses,
    externalUrl,
    routePrefix: options.routePrefix,
    consoleTemplatesPath: options.consoleTemplatesPath,
    consoleLibrariesPath: options.consoleLibrariesPath,
    userAssetsPath: options.userAssetsPath,
    remoteWriteManager: undefined as unknown as RemoteWriteManager,
    remoteReadManager: undefined as unknown as RemoteReadManager,
    otlpReceiver: undefined as unknown as OtlpMetricsReceiver,
    tracingManager,
    enableRemoteWriteReceiver: options.enableRemoteWriteReceiver,
    enableExemplarStorage: options.enableExemplarStorage,
    enableOpenMetrics2: options.enableOpenMetrics2,
    enableMetadataRelabeling: options.enableMetadataRelabeling,
    enableTypeAndUnitLabels: options.enableTypeAndUnitLabels,
    enableStartTimestampSynthesis: options.synthesizeStartTimestamps,
    enableAdminApi: options.enableAdminApi,
    flags: statusFlags,
    enableOtlpReceiver: options.enableOtlpReceiver,
    enableOtlpNativeDeltaIngestion: options.enableOtlpNativeDeltaIngestion,
    enableConcurrentRuleEval: options.enableConcurrentRuleEval,
    enableLifecycle: options.enableLifecycle,
    runtimeStatus: () =>
      Object.freeze({
        reloadConfigSuccess: runtime.reloadConfigSuccess,
        lastConfigTime: runtime.lastConfigTime,
      }),
    queryLogMetrics: () => queryLogger.getMetrics(),
    reloadConfig: () => runtime.reloadConfiguration(),
    requestShutdown: () => runtime.beginShutdown(),
    isReady: () => runtime.runtimeReady,
    isDatabaseInitialized: () => runtime.databaseInitialized,
    walReplayStatus,
    webCorsOrigin: options.webCorsOrigin,
    webConfigManager,
    webSearchMaxLimit: options.webSearchMaxLimit,
    remoteReadMaxRequestBytes: options.remoteReadMaxRequestBytes,
    notifications: statusNotifications,
    onWebConfigReloadError: (error: Error) => {
      log('warn', `Web configuration reload rejected: ${error.message}`);
    },
  };
}

export async function initializeCliRuntime(
  runtime: CliRuntimeContext,
): Promise<void> {
  runtime.statusNotifications.add(STARTING_UP_NOTIFICATION);
  try {
    await runtime.queryLogger.configure(runtime.config.queryLogFile);
    await runtime.tracingManager.configure(runtime.config.tracing);
    await listen(runtime.server, runtime.options.listenAddresses);
    await initializeDatabase(runtime);
    await initializeManagers(runtime);
    attachRuntimeManagers(runtime);
    runtime.databaseInitialized = true;
  } catch (error) {
    await cleanupFailedInitialization(runtime);
    throw error;
  }
}

async function initializeDatabase(runtime: CliRuntimeContext): Promise<void> {
  const { options, config, configPath, storagePath, walReplayStatus } = runtime;
  runtime.database = await TimeSeriesDatabase.open({
    directory: storagePath,
    outOfOrderTimeWindowMs:
      options.outOfOrderWindowMs ?? config.outOfOrderTimeWindowMs,
    retentionDurationMs: options.agent
      ? options.agentRetentionMaxMs
      : (options.retentionDurationMs ?? config.retentionTimeMs),
    retentionSizeBytes: options.agent
      ? 0
      : (options.retentionSizeBytes ?? config.retentionSizeBytes ?? 0),
    maxExemplars: options.enableExemplarStorage ? config.maxExemplars : 0,
    enableMemorySnapshotOnShutdown: options.enableMemorySnapshotOnShutdown,
    storeStartTimestamps: options.storeStartTimestamps,
    enableCreatedTimestampZeroIngestion: options.createdTimestampZeroIngestion,
    agentMode: options.agent,
    agentRetentionMinTimeMs: options.agentRetentionMinMs,
    walReplayStatus,
  });
  runtime.serverOptions.database = runtime.database;
  runtime.remoteReadManager = new RemoteReadManager(
    runtime.database,
    config.remoteReadConfigs,
    config.externalLabels,
    dirname(configPath),
  );
  await runtime.remoteReadManager.prepare();
  runtime.otlpReceiver = new OtlpMetricsReceiver(
    runtime.database,
    options.enableOtlpDeltaToCumulative,
    options.enableOtlpNativeDeltaIngestion,
    options.enableTypeAndUnitLabels,
    options.otlpMaxRequestBytes,
    options.otlpMaxConcurrentRequests,
  );
  runtime.queryEngine = createQueryEngine(runtime, config);
}

function createQueryEngine(
  runtime: CliRuntimeContext,
  config: Awaited<ReturnType<typeof loadPrometheusConfig>>,
): PromQLQueryEngine {
  const {
    options,
    queryLogger,
    tracingManager,
    queryConcurrencyLimiter,
    queryPreparationLimiter,
    queryCostMetrics,
  } = runtime;
  return new PromQLQueryEngine(runtime.remoteReadManager, {
    maxSamplesPerQuery: options.queryMaxSamples,
    queryConcurrencyLimiter,
    queryPreparationLimiter,
    queryTimeoutMs: options.queryTimeoutMs,
    enableExperimentalFunctions: options.enableExperimentalFunctions,
    enableUnquotedUTF8Names: options.enableUnquotedUTF8Names,
    enablePromQLBinopFillModifiers: options.enablePromQLBinopFillModifiers,
    enableDelayedNameRemoval: options.enableDelayedNameRemoval,
    enableTypeAndUnitLabels: options.enableTypeAndUnitLabels,
    enableNativeHistogramsAsClassic: options.enableNativeHistogramsAsClassic,
    enableQueryCost: options.enableQueryCost,
    enablePerStepStats: options.enablePerStepStats,
    enableSearchApi: options.enableSearchApi,
    queryMaxSeries: config.queryMaxSeries,
    queryMaxSamplesRead: config.queryMaxSamplesRead,
    ...(config.queryMaxDurationMs === undefined
      ? {}
      : { queryMaxDurationMs: config.queryMaxDurationMs }),
    queryCostMetrics,
    queryLogger,
    tracingManager,
    defaultSubqueryStepMs: config.evaluationIntervalMs,
    useStartTimestamps: options.useStartTimestamps,
  });
}

async function initializeManagers(runtime: CliRuntimeContext): Promise<void> {
  const { options, config, configPath, storagePath } = runtime;
  runtime.scrapeManager = new ScrapeManager(
    config,
    runtime.database,
    dirname(configPath),
    createScrapeManagerOptions(runtime),
  );
  runtime.remoteWriteManager = new RemoteWriteManager(
    config.remoteWriteConfigs,
    config.externalLabels,
    join(storagePath, 'remote-write'),
    options.enableTypeAndUnitLabels,
  );
  await runtime.remoteWriteManager.prepare();
  runtime.removeRemoteWriteObserver = runtime.database.onAppend((event) =>
    runtime.remoteWriteManager.append(event),
  );
  if (options.agent) {
    return;
  }
  runtime.alertmanagerNotifier = new AlertmanagerNotifier(
    config.alertmanagerConfigs,
    config.externalLabels,
    config.alertRelabelConfigs,
    config.evaluationIntervalMs,
    dirname(configPath),
    options.rulesAlertResendDelayMs,
  );
  runtime.ruleManager = new RuleManager(
    runtime.currentRuleGroups,
    runtime.queryEngine,
    runtime.database,
    config.externalLabels,
    async (alerts, timestamp, groupKey) => {
      if (groupKey !== undefined) {
        await runtime.alertmanagerNotifier?.updateGroupAsync(
          groupKey, alerts, timestamp,
        );
      }
    },
    runtime.serverOptions.externalUrl,
    {
      enableConcurrentRuleEval: options.enableConcurrentRuleEval,
      maxConcurrentEvals: options.rulesMaxConcurrentEvals,
      allowUnquotedUTF8Names: options.enableUnquotedUTF8Names,
      enableTypeAndUnitLabels: options.enableTypeAndUnitLabels,
      autoRecordingMetadata: options.enableAutoRecordingMetadata,
      notifyByGroup: true,
      restoreForState: true,
    },
  );
}

function createScrapeManagerOptions(runtime: CliRuntimeContext) {
  const { options } = runtime;
  return {
    parseStartTimestamps: runtime.preferStartTimestampProtocols,
    synthesizeStartTimestamps: options.synthesizeStartTimestamps,
    enableMetadataRelabeling: options.enableMetadataRelabeling,
    enableTypeAndUnitLabels: options.enableTypeAndUnitLabels,
    enableOpenMetrics2: options.enableOpenMetrics2,
    enableZstdScrape: options.enableZstdScrape,
  };
}

function attachRuntimeManagers(runtime: CliRuntimeContext): void {
  runtime.serverOptions.queryEngine = runtime.queryEngine;
  runtime.serverOptions.scrapeManager = runtime.scrapeManager;
  if (runtime.ruleManager) {
    runtime.serverOptions.ruleManager = runtime.ruleManager;
  }
  if (runtime.alertmanagerNotifier) {
    runtime.serverOptions.notifier = runtime.alertmanagerNotifier;
  }
  runtime.serverOptions.remoteWriteManager = runtime.remoteWriteManager;
  runtime.serverOptions.remoteReadManager = runtime.remoteReadManager;
  runtime.serverOptions.otlpReceiver = runtime.otlpReceiver;
}

async function cleanupFailedInitialization(
  runtime: CliRuntimeContext,
): Promise<void> {
  runtime.databaseInitialized = false;
  runtime.statusNotifications.delete(STARTING_UP_NOTIFICATION);
  await closeHttpServer(runtime.server);
  await runtime.tracingManager.shutdown();
  const cleanup: Promise<unknown>[] = [];
  if (runtime.ruleManager) {
    cleanup.push(runtime.ruleManager.stop());
  }
  if (runtime.alertmanagerNotifier) {
    cleanup.push(runtime.alertmanagerNotifier.stop());
  }
  if (runtime.scrapeManager) {
    cleanup.push(runtime.scrapeManager.stop());
  }
  if (runtime.remoteWriteManager) {
    cleanup.push(runtime.remoteWriteManager.stop());
  }
  if (runtime.remoteReadManager) {
    cleanup.push(runtime.remoteReadManager.stop());
  }
  if (runtime.removeRemoteWriteObserver) {
    runtime.removeRemoteWriteObserver();
  }
  if (runtime.database) {
    cleanup.push(runtime.database.close());
  }
  await Promise.allSettled(cleanup);
  await runtime.queryLogger.close().catch(() => undefined);
}
