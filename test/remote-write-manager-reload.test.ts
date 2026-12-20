import { afterEach, expect, test, vi } from 'vitest';
import {
  defaultRemoteWriteQueueConfig,
} from '../src/config/config-remote-write-parsers.js';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { RemoteWriteManager } from '../src/remote/write-manager-manager.js';

function config(name: string): RemoteWriteConfig {
  return {
    name, url: `http://localhost/${name}`, timeoutMs: 1_000,
    protobufMessage: 'io.prometheus.write.v2.Request', mode: 'none',
    sendExemplars: true, sendNativeHistograms: true, sendMetadata: true,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: defaultRemoteWriteQueueConfig,
  };
}

function queue() {
  return {
    config: config('old'),
    prepare: vi.fn(async () => undefined),
    start: vi.fn(), stop: vi.fn(async () => undefined),
    stopWorker: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    bootstrap: vi.fn(async () => undefined),
    append: vi.fn(async () => undefined),
  };
}

function setup() {
  const manager = new RemoteWriteManager([config('old')], {}, '/unused');
  const factory = manager as unknown as {
    createQueues(): ReturnType<typeof queue>[];
    validateConfigs(configs: readonly RemoteWriteConfig[]): Promise<void>;
  };
  return { manager, factory };
}

afterEach(() => vi.restoreAllMocks());

test('restores the previous queues after a new queue fails to prepare',
  async () => {
    const { manager, factory } = setup();
    const old = queue();
    const next = queue();
    const restored = queue();
    const failure = new Error('new journal failed');
    next.prepare.mockRejectedValueOnce(failure);
    vi.spyOn(factory, 'createQueues')
      .mockReturnValueOnce([old]).mockReturnValueOnce([next])
      .mockReturnValueOnce([restored]);
    await manager.start();
    await expect(manager.reload([config('new')], {})).rejects.toBe(failure);
    expect(old.stopWorker).toHaveBeenCalled();
    expect(old.close).toHaveBeenCalled();
    expect(next.close).toHaveBeenCalled();
    expect(restored.prepare).toHaveBeenCalledWith({
      cleanInterruptedCompactions: false,
    });
    expect(restored.start).toHaveBeenCalled();
    const data = { samples: [], exemplars: [], metadata: [] };
    await manager.append(data);
    expect(restored.append).toHaveBeenCalledWith(data);
    await manager.stop();
  });

test.each(['stopWorker', 'close'] as const)(
  'restores queues after the previous %s fails', async (method) => {
    const { manager, factory } = setup();
    const old = queue();
    const restored = queue();
    const failure = new Error(method);
    old[method].mockRejectedValueOnce(failure);
    vi.spyOn(factory, 'createQueues')
      .mockReturnValueOnce([old]).mockReturnValueOnce([restored]);
    await manager.start();
    await expect(manager.reload([config('new')], {})).rejects.toBe(failure);
    expect(restored.start).toHaveBeenCalled();
    await manager.stop();
  },
);

test('reports reload, cleanup and recovery failures together', async () => {
  const { manager, factory } = setup();
  const old = queue();
  const next = queue();
  const restored = queue();
  const failure = new Error('prepare');
  const cleanup = new Error('close');
  const recovery = new Error('restore');
  next.prepare.mockRejectedValueOnce(failure);
  next.close.mockRejectedValueOnce(cleanup);
  restored.prepare.mockRejectedValueOnce(recovery);
  vi.spyOn(factory, 'createQueues')
    .mockReturnValueOnce([old]).mockReturnValueOnce([next])
    .mockReturnValueOnce([restored]);
  await manager.prepare();
  await expect(manager.reload([config('new')], {})).rejects.toMatchObject({
    errors: [failure, recovery, cleanup],
  });
  await manager.stop();
});

test('keeps the original configuration after a first reload fails',
  async () => {
    const { manager, factory } = setup();
    const next = queue();
    const original = queue();
    const failure = new Error('prepare failed');
    next.prepare.mockRejectedValueOnce(failure);
    const create = vi.spyOn(factory, 'createQueues')
      .mockReturnValueOnce([next]).mockReturnValueOnce([original]);
    await expect(manager.reload([config('new')], {})).rejects.toBe(failure);
    await manager.prepare();
    expect(create.mock.calls[1]?.[0]).toEqual([config('old')]);
    expect(next.close).toHaveBeenCalledOnce();
    expect(original.prepare).toHaveBeenCalledOnce();
    await manager.stop();
  });

test('closes replacement queues when shutdown overlaps a reload', async () => {
  const { manager, factory } = setup();
  const old = queue();
  const next = queue();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  old.stopWorker.mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
  });
  vi.spyOn(factory, 'createQueues')
    .mockReturnValueOnce([old]).mockReturnValueOnce([next]);
  await manager.start();
  const stopping = manager.stop();
  await entered.promise;
  try {
    await manager.reload([config('new')], {});
    expect(next.start).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    await stopping;
  }
  expect(next.stopWorker).toHaveBeenCalledOnce();
  expect(next.close).toHaveBeenCalledOnce();
});

test('reports all shutdown errors', async () => {
  const { manager, factory } = setup();
  const old = queue();
  const stop = new Error('stop');
  const close = new Error('close');
  old.stopWorker.mockRejectedValueOnce(stop);
  old.close.mockRejectedValueOnce(close);
  vi.spyOn(factory, 'createQueues').mockReturnValueOnce([old]);
  await manager.prepare();
  await expect(manager.stop()).rejects.toMatchObject({ errors: [stop, close] });
});

test('releases appends after a reload fails validation', async () => {
  const { manager, factory } = setup();
  const old = queue();
  const validation = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const failure = new Error('invalid configuration');
  vi.spyOn(factory, 'createQueues').mockReturnValueOnce([old]);
  vi.spyOn(factory, 'validateConfigs').mockImplementation(async () => {
    started.resolve();
    await validation.promise;
    throw failure;
  });
  await manager.start();
  const reload = manager.reload([config('new')], {});
  const rejected = expect(reload).rejects.toBe(failure);
  await started.promise;
  const data = { samples: [], exemplars: [], metadata: [] };
  const append = manager.append(data);
  expect(old.append).not.toHaveBeenCalled();
  expect(manager.lowestSentTimestamp()).toBe(0);
  validation.resolve();
  await rejected;
  await append;
  expect(old.append).toHaveBeenCalledWith(data);
  expect(old.stopWorker).not.toHaveBeenCalled();
  await manager.stop();
});

test('replays data before starting replacement queues', async () => {
  const { manager, factory } = setup();
  const old = queue();
  const next = queue();
  const replay = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  next.bootstrap.mockImplementation(async () => {
    started.resolve();
    await replay.promise;
  });
  vi.spyOn(factory, 'createQueues')
    .mockReturnValueOnce([old]).mockReturnValueOnce([next]);
  vi.spyOn(factory, 'validateConfigs').mockResolvedValue(undefined);
  await manager.start();
  const data = { samples: [], exemplars: [], metadata: [] };
  const reload = manager.reload([config('new')], {}, data);
  await started.promise;
  const append = manager.append(data);
  expect(next.start).not.toHaveBeenCalled();
  expect(next.append).not.toHaveBeenCalled();
  replay.resolve();
  await reload;
  await append;
  expect(next.bootstrap).toHaveBeenCalledWith(data);
  expect(next.start).toHaveBeenCalledOnce();
  expect(next.append).toHaveBeenCalledWith(data);
  await manager.stop();
});

test('continues appends after persistence failures and limits logs', async () => {
  const { manager, factory } = setup();
  const failing = queue();
  const healthy = queue();
  failing.append.mockRejectedValue(new Error('disk unavailable'));
  failing.append.mockRejectedValueOnce('disk unavailable');
  const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.spyOn(factory, 'createQueues').mockReturnValueOnce([failing, healthy]);
  const data = { samples: [], exemplars: [], metadata: [] };
  for (let index = 0; index < 100; index += 1) {
    await manager.append(data);
  }
  expect(healthy.append).toHaveBeenCalledTimes(100);
  expect(output).toHaveBeenCalledTimes(4);
  expect(output.mock.calls[0]![0]).toContain('disk unavailable');
  await manager.stop();
});
