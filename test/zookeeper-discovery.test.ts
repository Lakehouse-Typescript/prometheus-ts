import { afterEach, describe, expect, test, vi } from 'vitest';

const zkMock = vi.hoisted(() => ({
  clients: [] as Array<any>,
  children: new Map<string, string[]>(),
  data: new Map<string, unknown>(),
  missing: new Set<string>(),
  failures: new Map<string, unknown[]>(),
  gates: new Map<string, Promise<void>>(),
  initEvent: undefined as Readonly<{ name: string; args: unknown[] }> | undefined,
}));

vi.mock('zookeeper', () => {
  const constants = {
    ZOO_LOG_LEVEL_WARN: 2, ZOO_SESSION_EVENT: -1, ZOO_EXPIRED_SESSION_STATE: -112,
    ZOO_CONNECTED_STATE: 3, ZNONODE: -101,
  };
  const takeFailure = (operation: string, path: string): unknown => zkMock.failures.get(`${operation}:${path}`)?.shift();
  class FakeZooKeeper {
    static constants = constants;
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    readonly watchCallbacks = new Map<string, Array<(type: number, state: number, path: string) => void>>();
    options: unknown;
    closed = 0;
    loggerEnabled: boolean | undefined;
    constructor(options: unknown) { this.options = options; zkMock.clients.push(this); }
    setLogger(enabled: boolean): void { this.loggerEnabled = enabled; }
    on(name: string, callback: (...args: unknown[]) => void): this {
      const listeners = this.listeners.get(name) ?? [];
      listeners.push(callback);
      this.listeners.set(name, listeners);
      return this;
    }
    emit(name: string, ...args: unknown[]): void { for (const callback of this.listeners.get(name) ?? []) {callback(...args);} }
    init(_options: unknown): void {
      const event = zkMock.initEvent ?? { name: 'connect', args: [] };
      queueMicrotask(() => this.emit(event.name, ...event.args));
    }
    removeAllListeners(): this { this.listeners.clear(); return this; }
    close(): void { this.closed += 1; }
    async get_children(path: string, _watch: boolean): Promise<string[]> {
      await zkMock.gates.get(path);
      const failure = takeFailure('get_children', path);
      if (failure !== undefined) {throw failure;}
      if (zkMock.missing.has(path)) {throw new Error(constants.ZNONODE + ' no node');}
      return [...(zkMock.children.get(path) ?? [])];
    }
    async get(path: string, _watch: boolean): Promise<unknown[]> {
      const failure = takeFailure('get', path);
      if (failure !== undefined) {throw failure;}
      if (zkMock.missing.has(path) || !zkMock.data.has(path)) {throw new Error(constants.ZNONODE + ' no node');}
      return [null, zkMock.data.get(path)];
    }
    async w_get_children(path: string, callback: (type: number, state: number, path: string) => void): Promise<string[]> {
      this.addWatch(path, callback);
      return this.get_children(path, false);
    }
    async w_get(path: string, callback: (type: number, state: number, path: string) => void): Promise<unknown[]> {
      this.addWatch(path, callback);
      return this.get(path, false);
    }
    async w_exists(path: string, callback: (type: number, state: number, path: string) => void): Promise<unknown> {
      const failure = takeFailure('w_exists', path);
      if (failure !== undefined) {throw failure;}
      this.addWatch(path, callback);
      return {};
    }
    fireWatch(path: string): void {
      for (const callback of this.watchCallbacks.get(path) ?? []) {callback(1, constants.ZOO_CONNECTED_STATE, path);}
    }
    fireSession(path: string, state: number): void {
      for (const callback of this.watchCallbacks.get(path) ?? []) {callback(constants.ZOO_SESSION_EVENT, state, path);}
    }
    private addWatch(path: string, callback: (type: number, state: number, path: string) => void): void {
      const callbacks = this.watchCallbacks.get(path) ?? [];
      callbacks.push(callback);
      this.watchCallbacks.set(path, callbacks);
    }
  }
  return { __esModule: true, default: FakeZooKeeper };
});

import { NerveDiscovery, ServersetDiscovery } from '../src/discovery/zookeeper.js';

afterEach(() => {
  zkMock.clients.length = 0;
  zkMock.children.clear();
  zkMock.data.clear();
  zkMock.missing.clear();
  zkMock.failures.clear();
  zkMock.gates.clear();
  zkMock.initEvent = undefined;
});

function config(paths = ['/services']): any {
  return { servers: ['zk-a:2181', 'zk-b:2181'], paths, timeoutMs: 4_000 };
}

describe('ZooKeeper discovery', () => {
  test('recursively reads Nerve members, wraps IPv6, skips invalid data and closes the client', async () => {
    zkMock.children.set('/services', ['api', 'bad', 'empty', 'invalid-json', 'api']);
    zkMock.data.set('/services', Buffer.alloc(0));
    for (const child of ['api', 'bad', 'empty', 'invalid-json']) {zkMock.children.set('/services/' + child, []);}
    zkMock.data.set('/services/api', JSON.stringify({ host: '2001:db8::1', port: 8200, name: 'api' }));
    zkMock.data.set('/services/bad', JSON.stringify({ host: 'bad.example', port: 1.5 }));
    zkMock.data.set('/services/empty', Buffer.alloc(0));
    zkMock.data.set('/services/invalid-json', '{');
    const discovery = new NerveDiscovery(config(['/services///']));

    await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([
      {
        targets: ['[2001:db8::1]:8200'],
        labels: {
          __meta_nerve_path: '/services/api', __meta_nerve_endpoint_host: '2001:db8::1',
          __meta_nerve_endpoint_port: '8200', __meta_nerve_endpoint_name: 'api',
        },
      },
    ]);
    expect(zkMock.clients[0]).toMatchObject({
      options: { connect: 'zk-a:2181,zk-b:2181', timeout: 4_000, data_as_buffer: true },
      loggerEnabled: false, closed: 1,
    });
  });

  test('parses Serverset endpoints and labels additional endpoints and shard metadata', async () => {
    zkMock.children.set('/clusters', ['member-1', 'member-2']);
    zkMock.data.set('/clusters', Buffer.alloc(0));
    for (const child of ['member-1', 'member-2']) {zkMock.children.set('/clusters/' + child, []);}
    zkMock.data.set('/clusters/member-1', JSON.stringify({
      status: 'ALIVE', shard: 4,
      serviceEndpoint: { host: '[2001:db8::2]', port: 9090 },
      additionalEndpoints: { 'admin/http': { host: 'admin.example', port: 8080 }, ignored: {} },
    }));
    zkMock.data.set('/clusters/member-2', JSON.stringify({ serviceEndpoint: 'invalid' }));
    const discovery = new ServersetDiscovery(config(['/clusters']));

    await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([
      {
        targets: ['[2001:db8::2]:9090'],
        labels: {
          __meta_serverset_path: '/clusters/member-1', __meta_serverset_status: 'ALIVE',
          __meta_serverset_shard: '4', __meta_serverset_endpoint_host: '[2001:db8::2]',
          __meta_serverset_endpoint_host_admin_http: 'admin.example',
          __meta_serverset_endpoint_port_admin_http: '8080',
        },
      },
    ]);
  });

  test('ignores missing roots and aborts while waiting for an initial ZooKeeper connection', async () => {
    zkMock.missing.add('/not-created');
    const discovery = new NerveDiscovery(config(['/not-created']));
    await expect(discovery.read(new AbortController().signal)).resolves.toEqual([]);

    const controller = new AbortController();
    controller.abort(new Error('cancel discovery'));
    await expect(new NerveDiscovery(config()).read(controller.signal)).rejects.toThrow('cancel discovery');
    expect(zkMock.clients.at(-1)?.closed).toBe(1);
  });

  test('re-scans after a watch notification and releases the client after cancellation', async () => {
    zkMock.children.set('/watch', ['member']);
    zkMock.data.set('/watch', Buffer.alloc(0));
    zkMock.children.set('/watch/member', []);
    zkMock.data.set('/watch/member', JSON.stringify({ host: 'metrics.example', port: 9100, name: 'metrics' }));
    const discovery = new NerveDiscovery(config(['/watch']));
    const controller = new AbortController();
    const snapshots: readonly unknown[][] = [] as unknown as readonly unknown[][];
    let calls = 0;
    let client: any;

    const watching = discovery.watch(controller.signal, (groups) => {
      calls += 1;
      (snapshots as unknown as unknown[][]).push(groups);
      if (calls === 1) {
        client = zkMock.clients.at(-1);
        client.fireWatch('/watch/member');
      } else {
        controller.abort(new Error('stop watch'));
      }
    });

    await expect(watching).rejects.toThrow('stop watch');
    expect(calls).toBe(2);
    expect(snapshots).toHaveLength(2);
    expect(client.closed).toBe(1);
  });

  test('watches missing paths and handles ZooKeeper session transitions', async () => {
    zkMock.missing.add('/created');
    const discovery = new NerveDiscovery(config(['/created']));
    const controller = new AbortController();
    const snapshots: readonly unknown[][] = [] as unknown as readonly unknown[][];
    let client: any;

    const watching = discovery.watch(controller.signal, (groups) => {
      (snapshots as unknown as unknown[][]).push(groups);
      client ??= zkMock.clients.at(-1);
      if (snapshots.length === 1) {
        zkMock.missing.delete('/created');
        zkMock.children.set('/created', []);
        zkMock.data.set('/created', JSON.stringify({ host: 'created.example', port: 9100, name: 'created' }));
        client.fireWatch('/created');
      } else if (snapshots.length === 2) {
        client.fireSession('/created', 1);
      } else if (snapshots.length === 3) {
        client.fireSession('/created', 3);
      } else {
        client.fireSession('/created', -112);
      }
    });

    await expect(watching).rejects.toThrow('ZooKeeper session closed');
    expect(snapshots).toHaveLength(4);
    expect(snapshots[0]).toEqual([]);
    for (const groups of snapshots.slice(1)) {
      expect(groups).toMatchObject([expect.objectContaining({ targets: ['created.example:9100'] })]);
    }
    expect(client.closed).toBe(1);
  });

  test('converts initial connection errors and closed sessions into discovery errors', async () => {
    zkMock.initEvent = { name: 'error', args: ['connection refused'] };
    await expect(new NerveDiscovery(config()).read(new AbortController().signal)).rejects.toThrow('connection refused');
    expect(zkMock.clients[0]?.closed).toBe(1);

    zkMock.clients.length = 0;
    zkMock.initEvent = { name: 'close', args: [] };
    await expect(new NerveDiscovery(config()).read(new AbortController().signal))
      .rejects.toThrow('ZooKeeper connection closed before connecting');
    expect(zkMock.clients[0]?.closed).toBe(1);
  });

  test('normalizes root paths, skips duplicate members and sorts target groups', async () => {
    zkMock.children.set('/', ['z', 'a', 'a', 'bad']);
    zkMock.data.set('/', Buffer.alloc(0));
    for (const child of ['z', 'a', 'bad']) {zkMock.children.set('/' + child, []);}
    zkMock.data.set('/z', JSON.stringify({ host: 'z.example', port: 9 }));
    zkMock.data.set('/a', JSON.stringify({ host: 'a.example', port: 1 }));
    zkMock.data.set('/bad', JSON.stringify({ host: 42, port: 1 }));
    const discovery = new NerveDiscovery(config(['///', '/']));

    await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([
      { targets: ['a.example:1'] },
      { targets: ['z.example:9'] },
    ]);
  });

  test('handles absent and null Serverset endpoints and invalid member data', async () => {
    zkMock.children.set('/sets', ['defaults', 'null-endpoint', 'invalid-json']);
    zkMock.data.set('/sets', Buffer.alloc(0));
    for (const child of ['defaults', 'null-endpoint', 'invalid-json']) {zkMock.children.set('/sets/' + child, []);}
    zkMock.data.set('/sets/defaults', JSON.stringify({}));
    zkMock.data.set('/sets/null-endpoint', JSON.stringify({ serviceEndpoint: null, additionalEndpoints: null }));
    zkMock.data.set('/sets/invalid-json', '{');

    const groups = await new ServersetDiscovery(config(['/sets'])).read(new AbortController().signal);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.targets[0])).toEqual([':0', ':0']);
  });

  test('recovers from a watched missing data node and rejects invalid node formats', async () => {
    const controller = new AbortController();
    zkMock.children.set('/late', []);
    zkMock.data.set('/late', JSON.stringify({ host: 'late.example', port: 9100 }));
    zkMock.failures.set('get:/late', [new Error('-101 no node')]);
    const snapshots: readonly unknown[][] = [] as unknown as readonly unknown[][];
    const discovery = new NerveDiscovery(config(['/late']));
    await expect(discovery.watch(controller.signal, (groups) => {
      (snapshots as unknown as unknown[][]).push(groups);
      controller.abort(new Error('finished after recovery'));
    })).rejects.toThrow('finished after recovery');
    expect(snapshots).toMatchObject([[{ targets: ['late.example:9100'] }]]);

    zkMock.children.set('/no-data', []);
    await expect(new NerveDiscovery(config(['/no-data'])).read(new AbortController().signal)).resolves.toEqual([]);

    const absentDataController = new AbortController();
    zkMock.children.set('/absent-data', []);
    zkMock.failures.set('w_exists:/absent-data', [new Error('-101 no node')]);
    await expect(new NerveDiscovery(config(['/absent-data'])).watch(absentDataController.signal, () => {
      absentDataController.abort(new Error('absent node observed'));
    })).rejects.toThrow('absent node observed');

    zkMock.children.set('/unsupported', []);
    zkMock.data.set('/unsupported', 123);
    await expect(new NerveDiscovery(config(['/unsupported'])).read(new AbortController().signal))
      .rejects.toThrow('unsupported format');
  });

  test('propagates non-missing ZooKeeper read and existence errors', async () => {
    zkMock.failures.set('get_children:/children-error', [new Error('children read failed')]);
    await expect(new NerveDiscovery(config(['/children-error'])).read(new AbortController().signal))
      .rejects.toThrow('children read failed');

    zkMock.children.set('/data-error', []);
    zkMock.failures.set('get:/data-error', [new Error('data read failed')]);
    await expect(new NerveDiscovery(config(['/data-error'])).watch(new AbortController().signal, () => undefined))
      .rejects.toThrow('data read failed');

    for (const [path, error] of [
      ['/missing-watch', new Error('-101 no node')],
      ['/failed-watch', new Error('exists request failed')],
    ] as const) {
      zkMock.missing.add(path);
      zkMock.failures.set(`w_exists:${path}`, [error]);
      const controller = new AbortController();
      const result = new NerveDiscovery(config([path])).watch(controller.signal, () => {
        controller.abort(new Error('watch finished'));
      });
      if (path === '/missing-watch') {
        await expect(result).rejects.toThrow('watch finished');
      } else {
        await expect(result).rejects.toThrow('exists request failed');
      }
    }
  });

  test('aborts while reconnecting and converts non-Error reasons', async () => {
    zkMock.initEvent = { name: 'connecting', args: [] };
    const reconnecting = new AbortController();
    const pending = new NerveDiscovery(config()).read(reconnecting.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    reconnecting.abort(new Error('reconnect cancelled'));
    await expect(pending).rejects.toThrow('reconnect cancelled');

    const nonErrorAbort = new AbortController();
    nonErrorAbort.abort('cancelled');
    await expect(new NerveDiscovery(config()).read(nonErrorAbort.signal)).rejects.toThrow('Operation aborted');
  });

  test('releases a closed watch client only once and propagates watch errors', async () => {
    const discovery = new NerveDiscovery(config([]));
    const controller = new AbortController();
    let client: any;
    const watching = discovery.watch(controller.signal, () => {
      client = zkMock.clients.at(-1);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await discovery.close();
    expect(client.closed).toBe(1);
    controller.abort(new Error('watch stopped'));
    await expect(watching).rejects.toThrow('watch stopped');
    expect(client.closed).toBe(1);
    await discovery.close();

    const failingWatch = new NerveDiscovery(config([]));
    await expect(failingWatch.watch(new AbortController().signal, () => {
      zkMock.clients.at(-1)?.emit('error', new Error('watch connection failed'));
    })).rejects.toThrow('watch connection failed');
  });

  test('returns without a snapshot when abort arrives during an empty scan', async () => {
    const controller = new AbortController();
    const emptyPaths = new Proxy([] as string[], {
      get(target, property, receiver) {
        if (property === 'length') {controller.abort(new Error('abort empty scan'));}
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const onGroups = vi.fn();

    await expect(new NerveDiscovery({ ...config(), paths: emptyPaths }).watch(controller.signal, onGroups))
      .resolves.toBeUndefined();
    expect(onGroups).not.toHaveBeenCalled();
  });

  test('releases overlapping read clients independently', async () => {
    let releaseSlowRead!: () => void;
    const slowReadGate = new Promise<void>((resolve) => { releaseSlowRead = resolve; });
    zkMock.gates.set('/slow', slowReadGate);
    for (const path of ['/slow', '/fast']) {
      zkMock.children.set(path, []);
      zkMock.data.set(path, Buffer.alloc(0));
    }
    let pathRead = 0;
    const overlappingConfig = {
      ...config(),
      get paths() {
        pathRead += 1;
        return [pathRead === 1 ? '/slow' : '/fast'];
      },
    };
    const discovery = new NerveDiscovery(overlappingConfig);
    const slowRead = discovery.read(new AbortController().signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const slowClient = zkMock.clients[0];
    await expect(discovery.read(new AbortController().signal)).resolves.toEqual([]);
    const fastClient = zkMock.clients[1];
    expect(fastClient?.closed).toBe(1);

    releaseSlowRead();
    await expect(slowRead).resolves.toEqual([]);
    expect(slowClient?.closed).toBe(1);
  });
});
