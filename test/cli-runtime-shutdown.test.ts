import { afterEach, expect, test, vi } from 'vitest';
import { runCliLifetime } from '../src/cli-runtime-lifecycle.js';
import type { CliRuntimeContext } from '../src/cli-runtime-state.js';
import { closeHttpServer } from '../src/server/http.js';
import { StatusNotifications } from '../src/server/notifications.js';

vi.mock('../src/server/http.js', () => ({ closeHttpServer: vi.fn() }));
vi.mock('../src/util/logger.js', () => ({ log: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(closeHttpServer).mockReset();
});

function makeRuntime() {
  let shutdown!: () => void;
  const shutdownSignal = new Promise<void>((resolve) => {shutdown = resolve;});
  const runtime = {
    shutdownSignal, requestShutdown: vi.fn(shutdown),
    statusNotifications: new StatusNotifications(),
    reloadQueue: Promise.resolve(), reloadConfiguration: vi.fn(),
    options: { listenAddresses: [] },
    webConfigManager: { snapshot: { config: { tlsEnabled: false } } },
    database: {
      compact: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      metricMetadata: vi.fn(() => []),
    },
    remoteWriteManager: {
      lowestSentTimestamp: vi.fn(() => undefined), needsBootstrap: () => false,
      start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined),
      bootstrap: vi.fn(async () => undefined),
    },
    remoteReadManager: { stop: vi.fn(async () => undefined) },
    scrapeManager: {
      start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined),
    },
    tracingManager: { shutdown: vi.fn(async () => undefined) },
    queryLogger: { close: vi.fn(async () => undefined) },
    removeRemoteWriteObserver: vi.fn(), runtimeReady: false,
    beginShutdown: () => undefined,
  };
  return runtime;
}

test('serializes maintenance while allowing graceful shutdown', async () => {
  vi.useFakeTimers();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const runtime = makeRuntime();
  let finishMaintenance!: () => void;
  const maintenance = new Promise<void>((resolve) => {
    finishMaintenance = resolve;
  });
  runtime.database.compact.mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(maintenance);
  const lifetime = runCliLifetime(runtime as unknown as CliRuntimeContext);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(runtime.runtimeReady).toBe(true);
  expect(runtime.database.compact).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(runtime.database.compact).toHaveBeenCalledTimes(2);
  finishMaintenance();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(runtime.database.compact).toHaveBeenCalledTimes(3);
  runtime.beginShutdown();
  await lifetime;
  expect(runtime.runtimeReady).toBe(false);
  expect(runtime.database.close).toHaveBeenCalledOnce();
});

test('reports all cleanup failures after a startup failure', async () => {
  const runtime = makeRuntime();
  const startup = new Error('startup failed');
  const cleanup = new Error('cleanup failed');
  runtime.scrapeManager.start.mockRejectedValueOnce(startup);
  runtime.scrapeManager.stop.mockRejectedValueOnce(cleanup);
  runtime.database.close.mockRejectedValueOnce(cleanup);
  const result = await runCliLifetime(runtime as unknown as CliRuntimeContext)
    .catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  expect((result as AggregateError).errors).toMatchObject([
    startup, { cause: cleanup }, { cause: cleanup },
  ]);
  expect(runtime.remoteWriteManager.stop).toHaveBeenCalledOnce();
  expect(runtime.remoteReadManager.stop).toHaveBeenCalledOnce();
});

test('reports cleanup failures after a successful startup', async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const runtime = makeRuntime();
  vi.mocked(closeHttpServer).mockRejectedValueOnce(new Error('close failed'));
  runtime.requestShutdown();
  await expect(runCliLifetime(runtime as unknown as CliRuntimeContext))
    .rejects.toMatchObject({
      message: 'Server shutdown cleanup failed',
      errors: [{ message: 'Unable to close the HTTP server' }],
    });
  expect(runtime.database.close).toHaveBeenCalledOnce();
});
