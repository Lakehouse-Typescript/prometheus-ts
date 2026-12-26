import { cliName } from './cli-name.js';
import { closeHttpServer } from './server/http.js';
import { SHUTTING_DOWN_NOTIFICATION, STARTING_UP_NOTIFICATION } from './server/notifications.js';
import { formatListenAddress } from './cli-options.js';
import { log } from './util/logger.js';
import type { CliRuntimeContext } from './cli-runtime-state.js';

type RuntimeHandlers = Readonly<{ onSignal: () => void; onHangup: () => void }>;

export async function runCliLifetime(runtime: CliRuntimeContext): Promise<void> {
  runtime.beginShutdown = () => {
    runtime.statusNotifications.add(SHUTTING_DOWN_NOTIFICATION);
    runtime.requestShutdown();
  };
  const handlers = registerRuntimeHandlers(runtime);
  let maintenanceTimer: NodeJS.Timeout | undefined;
  let runtimeFailure: { error: unknown } | undefined;
  try {
    await startRuntime(runtime, (timer) => { maintenanceTimer = timer; });
  } catch (error) {
    runtimeFailure = { error };
  }
  await finishRuntime(runtime, handlers, maintenanceTimer, runtimeFailure);
}

function registerRuntimeHandlers(runtime: CliRuntimeContext): RuntimeHandlers {
  const onSignal = (): void => runtime.beginShutdown();
  const onHangup = (): void => {
    void runtime.reloadConfiguration().then(() => {
      log('info', 'Prometheus configuration reloaded.');
    }).catch((error: unknown) => {
      log('warn', `Prometheus configuration reload failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.on('SIGHUP', onHangup);
  return { onSignal, onHangup };
}

async function startRuntime(runtime: CliRuntimeContext, setMaintenanceTimer: (timer: NodeJS.Timeout) => void): Promise<void> {
  const compact = createMaintenanceCompactor(runtime);
  await runtime.database.compact(runtime.remoteWriteManager.lowestSentTimestamp(), { includeSeries: false }).catch((error: unknown) => {
    log('error', `TSDB startup maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  await runtime.remoteWriteManager.start();
  await bootstrapRemoteWrite(runtime);
  await runtime.scrapeManager.start();
  await runtime.alertmanagerNotifier?.start();
  runtime.ruleManager?.start();
  runtime.runtimeReady = true;
  runtime.statusNotifications.delete(STARTING_UP_NOTIFICATION);
  const maintenanceTimer = setInterval(compact, 60_000);
  maintenanceTimer.unref();
  setMaintenanceTimer(maintenanceTimer);
  printListeningAddresses(runtime);
  await runtime.shutdownSignal;
}

function createMaintenanceCompactor(runtime: CliRuntimeContext): () => void {
  let maintenanceInProgress = false;
  return () => {
    if (maintenanceInProgress) {return;}
    maintenanceInProgress = true;
    void runtime.database.compact(runtime.remoteWriteManager.lowestSentTimestamp(), { includeSeries: false })
      .catch((error: unknown) => {
        log('error', `TSDB maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => { maintenanceInProgress = false; });
  };
}

async function bootstrapRemoteWrite(runtime: CliRuntimeContext): Promise<void> {
  const replayData = runtime.remoteWriteManager.needsBootstrap()
    ? await runtime.database.remoteWriteReplayData()
    : Object.freeze({
      samples: Object.freeze([]),
      exemplars: Object.freeze([]),
      metadata: runtime.database.metricMetadata(),
    });
  void runtime.remoteWriteManager.bootstrap(replayData).catch((error: unknown) => {
    log('warn', `Remote write startup replay failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function printListeningAddresses(runtime: CliRuntimeContext): void {
  const scheme = runtime.webConfigManager.snapshot.config.tlsEnabled ? 'https' : 'http';
  const addresses = runtime.options.listenAddresses
    .map((address) => `${scheme}://${formatListenAddress(address)}`)
    .join(', ');
  process.stdout.write(`${cliName} listening on ${addresses}\n`);
}

async function finishRuntime(
  runtime: CliRuntimeContext,
  handlers: RuntimeHandlers,
  maintenanceTimer: NodeJS.Timeout | undefined,
  runtimeFailure: { error: unknown } | undefined,
): Promise<void> {
  runtime.runtimeReady = false;
  runtime.statusNotifications.delete(STARTING_UP_NOTIFICATION);
  if (!runtime.statusNotifications.get().some(({ text }) => text === SHUTTING_DOWN_NOTIFICATION)) {
    runtime.statusNotifications.add(SHUTTING_DOWN_NOTIFICATION);
  }
  process.removeListener('SIGINT', handlers.onSignal);
  process.removeListener('SIGTERM', handlers.onSignal);
  process.removeListener('SIGHUP', handlers.onHangup);
  if (maintenanceTimer) {clearInterval(maintenanceTimer);}
  const errors: Error[] = [];
  await runShutdownSteps(runtime, errors);
  throwShutdownErrors(runtimeFailure, errors);
}

async function runShutdownSteps(runtime: CliRuntimeContext, errors: Error[]): Promise<void> {
  await runShutdownStep(errors, 'finish the pending configuration reload', () => runtime.reloadQueue);
  await runShutdownStep(errors, 'stop the rule manager', async () => { await runtime.ruleManager?.stop(); });
  await runShutdownStep(errors, 'stop the Alertmanager notifier', async () => { await runtime.alertmanagerNotifier?.stop(); });
  await runShutdownStep(errors, 'stop the scrape manager', () => runtime.scrapeManager.stop());
  await runShutdownStep(errors, 'close the HTTP server', () => closeHttpServer(runtime.server));
  await runShutdownStep(errors, 'shut down tracing', () => runtime.tracingManager.shutdown());
  await runShutdownStep(errors, 'close the query log', () => runtime.queryLogger.close());
  await runShutdownStep(errors, 'remove the remote-write observer', () => { runtime.removeRemoteWriteObserver(); });
  await runShutdownStep(errors, 'stop the remote-write manager', () => runtime.remoteWriteManager.stop());
  await runShutdownStep(errors, 'stop the remote-read manager', () => runtime.remoteReadManager.stop());
  await runShutdownStep(errors, 'close the TSDB', () => runtime.database.close());
}

async function runShutdownStep(
  errors: Error[],
  name: string,
  operation: () => void | Promise<void>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    errors.push(new Error(`Unable to ${name}`, { cause: error }));
  }
}

function throwShutdownErrors(runtimeFailure: { error: unknown } | undefined, errors: Error[]): void {
  if (runtimeFailure) {
    if (errors.length > 0) {
      throw new AggregateError(
        [runtimeFailure.error, ...errors],
        'Server failed and shutdown cleanup reported errors',
        { cause: runtimeFailure.error },
      );
    }
    throw runtimeFailure.error;
  }
  if (errors.length > 0) {throw new AggregateError(errors, 'Server shutdown cleanup failed');}
}
