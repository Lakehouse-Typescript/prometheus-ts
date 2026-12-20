import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('zookeeper');
  vi.resetModules();
});

function failLoadingConstants(failure: unknown) {
  vi.doMock('zookeeper', () => ({
    default: { get constants() {throw failure;} },
  }));
}

test.each([
  new Error('No native build was found'),
  Object.assign(new Error('Cannot load native module'), {
    code: 'ERR_DLOPEN_FAILED',
  }),
  new Error("Cannot find package 'zookeeper'"),
  new Error("Cannot find module 'zookeeper'"),
  Object.assign(new Error('Module unavailable'), {
    code: 'ERR_MODULE_NOT_FOUND',
  }),
])('explains an unavailable optional ZooKeeper dependency', async (failure) => {
  failLoadingConstants(failure);
  const { NerveDiscovery } = await import('../src/discovery/zookeeper.js');
  const discovery = new NerveDiscovery({
    servers: ['localhost:2181'], paths: ['/services'], timeoutMs: 4_000,
  });
  await expect(discovery.read(new AbortController().signal))
    .rejects.toMatchObject({
      message: expect.stringContaining('requires the optional zookeeper'),
      cause: failure,
    });
});

test.each([new Error('initialization failed'), 'initialization failed'])(
  'preserves unexpected ZooKeeper loading failures', async (failure) => {
    failLoadingConstants(failure);
    const { NerveDiscovery } = await import('../src/discovery/zookeeper.js');
    const discovery = new NerveDiscovery({
      servers: ['localhost:2181'], paths: ['/services'], timeoutMs: 4_000,
    });
    await expect(discovery.read(new AbortController().signal))
      .rejects.toBe(failure);
  },
);
