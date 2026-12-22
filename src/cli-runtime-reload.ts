import { dirname, join } from 'node:path';
import { getScrapeConfigBaseDirectory, loadPrometheusConfig } from './config/index.js';
import { PromQLQueryEngine } from './promql/engine.js';
import { loadRuleGroups, resolveRuleFiles } from './rules/parser.js';
import { ScrapeManager } from './scrape/manager.js';
import { AlertmanagerNotifier } from './notifier/index.js';
import { RemoteReadManager, RemoteWriteManager } from './remote/index.js';
import type { PrometheusConfig } from './config/index.js';
import type { RuleGroup } from './rules/parser.js';
import type { PromQLQueryEngineOptions } from './promql/engine.js';
import { CONFIGURATION_UNSUCCESSFUL_NOTIFICATION } from './server/notifications.js';
import type { CliRuntimeContext } from './cli-runtime-state.js';

type ReloadCandidate = Readonly<{
  config: PrometheusConfig;
  ruleGroups: readonly RuleGroup[];
  queryEngine: PromQLQueryEngine;
}>;

type ReloadAttempts = {
  scrape: boolean;
  notifier: boolean;
  remoteWrite: boolean;
  remoteRead: boolean;
  rules: boolean;
  tracing: boolean;
};

export function configureCliReload(runtime: CliRuntimeContext): void {
  runtime.reloadConfiguration = () => enqueueReload(runtime);
}

function enqueueReload(runtime: CliRuntimeContext): Promise<void> {
  const operation = runtime.reloadQueue.then(() => performReload(runtime));
  const tracked = operation.then(
    () => {
      runtime.reloadConfigSuccess = true;
      runtime.lastConfigTime = new Date().toISOString();
      runtime.statusNotifications.delete(CONFIGURATION_UNSUCCESSFUL_NOTIFICATION);
    },
    (error: unknown) => {
      runtime.reloadConfigSuccess = false;
      runtime.statusNotifications.add(CONFIGURATION_UNSUCCESSFUL_NOTIFICATION);
      throw error;
    },
  );
  runtime.reloadQueue = tracked.catch(() => undefined);
  return tracked;
}

async function performReload(runtime: CliRuntimeContext): Promise<void> {
  const candidate = await prepareReloadCandidate(runtime);
  await applyReloadCandidate(runtime, candidate);
}

async function prepareReloadCandidate(runtime: CliRuntimeContext): Promise<ReloadCandidate> {
  const { options, configPath, database, storagePath } = runtime;
  const config = await loadPrometheusConfig(options.configFile, runtime.configOptions);
  const ruleFiles = options.agent ? [] : await resolveRuleFiles(
    dirname(configPath), config.ruleFiles, { allowMissing: true },
  );
  const ruleGroups = options.agent ? [] : await loadRuleGroups(ruleFiles, config.evaluationIntervalMs, {
    allowUnquotedUTF8Names: options.enableUnquotedUTF8Names,
    enableExperimentalFunctions: options.enableExperimentalFunctions,
    enableBinopFillModifiers: options.enablePromQLBinopFillModifiers,
    defaultQueryOffsetMs: config.ruleQueryOffsetMs,
  });
  const queryEngine = createReloadQueryEngine(runtime, config);
  const candidateScrapeManager = new ScrapeManager(config, database, dirname(configPath), {
    parseStartTimestamps: runtime.preferStartTimestampProtocols,
    synthesizeStartTimestamps: options.synthesizeStartTimestamps,
    enableMetadataRelabeling: options.enableMetadataRelabeling,
    enableTypeAndUnitLabels: options.enableTypeAndUnitLabels,
    enableOpenMetrics2: options.enableOpenMetrics2,
    enableZstdScrape: options.enableZstdScrape,
  });
  await candidateScrapeManager.validate();
  await validateRemoteManagers(runtime, config, storagePath);
  if (!options.agent) {await validateNotifier(runtime, config);}
  return { config, ruleGroups, queryEngine };
}

function createReloadQueryEngine(runtime: CliRuntimeContext, config: PrometheusConfig): PromQLQueryEngine {
  const { options, remoteReadManager, queryLogger, tracingManager, queryConcurrencyLimiter, queryPreparationLimiter, queryCostMetrics } = runtime;
  const engineOptions: PromQLQueryEngineOptions = {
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
    ...(config.queryMaxDurationMs === undefined ? {} : { queryMaxDurationMs: config.queryMaxDurationMs }),
    queryCostMetrics,
    queryLogger,
    tracingManager,
    defaultSubqueryStepMs: config.evaluationIntervalMs,
    useStartTimestamps: options.useStartTimestamps,
  };
  return new PromQLQueryEngine(remoteReadManager, engineOptions);
}

async function validateRemoteManagers(
  runtime: CliRuntimeContext,
  config: PrometheusConfig,
  storagePath: string,
): Promise<void> {
  // Only validate settings here: preparing a second manager would open the live
  // queue journals and could delete a compaction the running queue is writing.
  const remoteWrite = new RemoteWriteManager(
    config.remoteWriteConfigs,
    config.externalLabels,
    join(storagePath, 'remote-write'),
    runtime.options.enableTypeAndUnitLabels,
  );
  await remoteWrite.validate();
  const remoteRead = new RemoteReadManager(runtime.database, config.remoteReadConfigs, config.externalLabels, dirname(runtime.configPath));
  await remoteRead.prepare();
  await remoteRead.stop();
}

async function validateNotifier(runtime: CliRuntimeContext, config: PrometheusConfig): Promise<void> {
  const notifier = new AlertmanagerNotifier(
    config.alertmanagerConfigs,
    config.externalLabels,
    config.alertRelabelConfigs,
    config.evaluationIntervalMs,
    dirname(runtime.configPath),
  );
  await notifier.prepare();
  await notifier.stop();
}

async function applyReloadCandidate(runtime: CliRuntimeContext, candidate: ReloadCandidate): Promise<void> {
  const previous = {
    config: runtime.currentConfig,
    ruleGroups: runtime.currentRuleGroups,
    queryEngine: runtime.serverOptions.queryEngine,
  };
  const changed = getReloadChanges(previous.config, previous.ruleGroups, candidate.config, candidate.ruleGroups);
  const attempts: ReloadAttempts = { scrape: false, notifier: false, remoteWrite: false, remoteRead: false, rules: false, tracing: false };
  try {
    await applyReloadSteps(runtime, candidate, changed, attempts);
    runtime.currentConfig = candidate.config;
    runtime.currentRuleGroups = candidate.ruleGroups;
    runtime.serverOptions.config = candidate.config;
    runtime.serverOptions.queryEngine = candidate.queryEngine;
  } catch (error) {
    await rollbackReload(runtime, previous, attempts, error);
    throw error;
  }
}

function getReloadChanges(
  previousConfig: PrometheusConfig,
  previousRuleGroups: readonly RuleGroup[],
  nextConfig: PrometheusConfig,
  nextRuleGroups: readonly RuleGroup[],
): Readonly<{ scrape: boolean; rules: boolean }> {
  const scrape = JSON.stringify([
    previousConfig.scrapeConfigs,
    previousConfig.scrapeConfigFiles,
    previousConfig.scrapeFailureLogFile,
    previousConfig.scrapeConfigs.map(({ jobName }) => getScrapeConfigBaseDirectory(previousConfig, jobName)),
  ]) !== JSON.stringify([
    nextConfig.scrapeConfigs,
    nextConfig.scrapeConfigFiles,
    nextConfig.scrapeFailureLogFile,
    nextConfig.scrapeConfigs.map(({ jobName }) => getScrapeConfigBaseDirectory(nextConfig, jobName)),
  ]);
  const rules = JSON.stringify([previousRuleGroups, previousConfig.externalLabels, previousConfig.evaluationIntervalMs])
    !== JSON.stringify([nextRuleGroups, nextConfig.externalLabels, nextConfig.evaluationIntervalMs]);
  return { scrape, rules };
}

async function applyReloadSteps(
  runtime: CliRuntimeContext,
  candidate: ReloadCandidate,
  changed: Readonly<{ scrape: boolean; rules: boolean }>,
  attempts: ReloadAttempts,
): Promise<void> {
  if (changed.scrape) {
    attempts.scrape = true;
    await runtime.scrapeManager.reload(candidate.config);
  }
  if (runtime.alertmanagerNotifier) {
    attempts.notifier = true;
    await runtime.alertmanagerNotifier.reload(
      candidate.config.alertmanagerConfigs,
      candidate.config.externalLabels,
      candidate.config.alertRelabelConfigs,
      candidate.config.evaluationIntervalMs,
    );
  }
  attempts.remoteRead = true;
  await runtime.remoteReadManager.reload(candidate.config.remoteReadConfigs, candidate.config.externalLabels);
  if (changed.rules && runtime.ruleManager) {
    attempts.rules = true;
    await runtime.ruleManager.reload(candidate.ruleGroups, candidate.queryEngine, candidate.config.externalLabels);
  }
  attempts.remoteWrite = true;
  await runtime.database.withRemoteWriteReplay((replayData) => runtime.remoteWriteManager.reload(
    candidate.config.remoteWriteConfigs,
    candidate.config.externalLabels,
    replayData,
  ));
  await runtime.database.reconfigure(runtimeDatabaseOptions(runtime, candidate.config));
  attempts.tracing = true;
  await runtime.tracingManager.configure(candidate.config.tracing);
  await runtime.queryLogger.configure(candidate.config.queryLogFile);
}

async function rollbackReload(
  runtime: CliRuntimeContext,
  previous: Readonly<{ config: PrometheusConfig; ruleGroups: readonly RuleGroup[]; queryEngine: PromQLQueryEngine | undefined }>,
  attempts: ReloadAttempts,
  cause: unknown,
): Promise<void> {
  const errors: unknown[] = [];
  if (attempts.rules && runtime.ruleManager) {
    await attemptRollback(errors, () => runtime.ruleManager!.reload(previous.ruleGroups, previous.queryEngine!, previous.config.externalLabels));
  }
  if (attempts.notifier && runtime.alertmanagerNotifier) {
    await attemptRollback(errors, () => runtime.alertmanagerNotifier!.reload(
      previous.config.alertmanagerConfigs,
      previous.config.externalLabels,
      previous.config.alertRelabelConfigs,
      previous.config.evaluationIntervalMs,
    ));
  }
  if (attempts.remoteWrite) {
    await attemptRollback(errors, () => runtime.database.withRemoteWriteReplay((replayData) => runtime.remoteWriteManager.reload(
      previous.config.remoteWriteConfigs,
      previous.config.externalLabels,
      replayData,
    )));
  }
  if (attempts.remoteRead) {
    await attemptRollback(errors, () => runtime.remoteReadManager.reload(previous.config.remoteReadConfigs, previous.config.externalLabels));
  }
  if (attempts.scrape) {await attemptRollback(errors, () => runtime.scrapeManager.reload(previous.config));}
  await attemptRollback(errors, () => runtime.database.reconfigure(runtimeDatabaseOptions(runtime, previous.config)));
  if (attempts.tracing) {await attemptRollback(errors, () => runtime.tracingManager.configure(previous.config.tracing));}
  if (errors.length > 0) {
    throw new AggregateError([cause, ...errors], 'Configuration reload failed and runtime rollback was incomplete');
  }
}

async function attemptRollback(errors: unknown[], operation: () => void | Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    errors.push(error);
  }
}

function runtimeDatabaseOptions(runtime: CliRuntimeContext, config: PrometheusConfig) {
  const { options } = runtime;
  return {
    outOfOrderTimeWindowMs: options.outOfOrderWindowMs ?? config.outOfOrderTimeWindowMs,
    retentionDurationMs: options.agent ? options.agentRetentionMaxMs : options.retentionDurationMs ?? config.retentionTimeMs,
    retentionSizeBytes: options.agent ? 0 : options.retentionSizeBytes ?? config.retentionSizeBytes ?? 0,
    maxExemplars: options.enableExemplarStorage ? config.maxExemplars : 0,
  };
}
