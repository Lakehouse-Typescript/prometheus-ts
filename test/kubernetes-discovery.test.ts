import { afterEach, describe, expect, test, vi } from 'vitest';
import { readFile } from 'node:fs/promises';

const kubeMock = vi.hoisted(() => ({
  watchInstances: [] as any[],
  kubeConfigs: [] as any[],
  noCluster: false,
  dispatcherOptions: undefined as any,
  contextNamespace: 'current-ns' as string | undefined,
  contextExists: true,
  serviceAccountContents: 'service-account-ns\n',
  watchStartResolves: false,
  watchStartRejects: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    readFile: async (...args: any[]) => {
      if (String(args[0]) === '/var/run/secrets/kubernetes.io/serviceaccount/namespace') {
        return kubeMock.serviceAccountContents;
      }
      return original.readFile(...args);
    },
  };
});

vi.mock('@kubernetes/client-node', () => {
  class FakeKubeConfig {
    currentCluster: any;
    loadedFile: string | undefined;
    context = { namespace: kubeMock.contextNamespace };

    constructor() {
      kubeMock.kubeConfigs.push(this);
    }

    loadFromClusterAndUser(cluster: unknown): void {
      if (!kubeMock.noCluster) {this.currentCluster = cluster;}
    }

    loadFromFile(path: string): void {
      this.loadedFile = path;
      this.currentCluster = kubeMock.noCluster ? undefined : { name: 'from-file', server: 'https://file.kube.example' };
    }

    loadFromCluster(): void {
      this.currentCluster = kubeMock.noCluster ? undefined : {
        name: 'in-cluster', server: `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`,
      };
    }

    getCurrentCluster(): unknown {
      return this.currentCluster;
    }

    getCurrentContext(): string {
      return 'current-context';
    }

    getContextObject(): { namespace: string | undefined } | undefined {
      return kubeMock.contextExists ? this.context : undefined;
    }

    createDispatcherOptions(_cluster: unknown, agentOptions: unknown): unknown {
      return kubeMock.dispatcherOptions ?? { type: 'agent', connect: agentOptions };
    }

    makeApiClient(): object {
      return new Proxy({}, {
        get: (_target, _name) => (..._args: unknown[]) => Promise.resolve({ items: [] }),
      });
    }

    async applySecurityAuthentication(_context: unknown): Promise<void> {}
  }
  class FakeListWatch {
    private readonly listeners = new Map<string, Set<(value?: unknown) => void>>();
    private resolveStart: (() => void) | undefined;

    constructor(..._args: unknown[]) {
      kubeMock.watchInstances.push(this);
    }

    on(event: string, listener: (value?: unknown) => void): void {
      const listeners = this.listeners.get(event) ?? new Set();
      listeners.add(listener);
      this.listeners.set(event, listeners);
    }

    off(event: string, listener: (value?: unknown) => void): void {
      this.listeners.get(event)?.delete(listener);
    }

    emit(event: string, value?: unknown): void {
      for (const listener of this.listeners.get(event) ?? []) {listener(value);}
    }

    start(): Promise<void> {
      if (kubeMock.watchStartRejects) {return Promise.reject(new Error('watch start rejected'));}
      if (kubeMock.watchStartResolves) {return Promise.resolve();}
      return new Promise((resolve) => { this.resolveStart = resolve; });
    }

    async stop(): Promise<void> {
      this.resolveStart?.();
    }
  }
  return {
    ADD: 'ADDED',
    UPDATE: 'MODIFIED',
    DELETE: 'DELETED',
    ERROR: 'ERROR',
    AppsV1Api: class {},
    BatchV1Api: class {},
    CoreV1Api: class {},
    DiscoveryV1Api: class {},
    KubeConfig: FakeKubeConfig,
    ListWatch: FakeListWatch,
    NetworkingV1Api: class {},
    Watch: class {},
  };
});

import { KubernetesDiscovery } from '../src/discovery/kubernetes.js';

type Resource = Record<string, any>;

const allMetadata = Object.freeze({ node: true, namespace: true, deployment: true, job: true, cronjob: true });

function makeDiscovery(role: string, options: { attachMetadata?: Partial<typeof allMetadata>; namespaces?: string[]; ownNamespace?: boolean; selectors?: unknown[] } = {}): any {
  const clientCalls: string[] = [];
  const kubeConfig = {
    makeApiClient: () => new Proxy({}, {
      get: (_target, name) => (..._args: unknown[]) => {
        clientCalls.push(String(name));
        return Promise.resolve({ items: [] });
      },
    }),
    getContextObject: () => ({ namespace: 'current-ns' }),
    getCurrentContext: () => 'current-context',
  };
  const config = {
    role,
    namespaces: { names: options.namespaces ?? [], ownNamespace: options.ownNamespace ?? false },
    attachMetadata: { node: false, namespace: false, deployment: false, job: false, cronjob: false, ...options.attachMetadata },
    selectors: options.selectors ?? [],
  };
  const sdk = {
    ADD: 'ADDED',
    UPDATE: 'MODIFIED',
    DELETE: 'DELETED',
    ERROR: 'ERROR',
    AppsV1Api: class {},
    BatchV1Api: class {},
    CoreV1Api: class {},
    DiscoveryV1Api: class {},
    ListWatch: class {
      readonly listeners = new Map<string, Set<(value?: unknown) => void>>();
      private resolveStart: (() => void) | undefined;

      constructor(..._args: unknown[]) {
        kubeMock.watchInstances.push(this);
      }

      on(event: string, listener: (value?: unknown) => void): void {
        const listeners = this.listeners.get(event) ?? new Set();
        listeners.add(listener);
        this.listeners.set(event, listeners);
      }

      off(event: string, listener: (value?: unknown) => void): void {
        this.listeners.get(event)?.delete(listener);
      }

      emit(event: string, value?: unknown): void {
        for (const listener of this.listeners.get(event) ?? []) {listener(value);}
      }

      start(): Promise<void> {
        if (kubeMock.watchStartRejects) {return Promise.reject(new Error('watch start rejected'));}
        if (kubeMock.watchStartResolves) {return Promise.resolve();}
        return new Promise((resolve) => { this.resolveStart = resolve; });
      }

      async stop(): Promise<void> {
        this.resolveStart?.();
      }
    },
    NetworkingV1Api: class {},
    Watch: class {},
  };
  const discovery = new (KubernetesDiscovery as any)(config, kubeConfig, { dispatchers: new Set() }, sdk);
  return { discovery, clientCalls };
}

function insert(discovery: any, kind: string, value: Resource): void {
  const namespace = typeof value.metadata?.namespace === 'string' ? value.metadata.namespace : '';
  const name = typeof value.metadata?.name === 'string' ? value.metadata.name : '';
  discovery.objects.get(kind).set(`${namespace}/${name}`, value);
}

describe('Kubernetes discovery target construction', () => {
  test('loads API, kubeconfig-file, and in-cluster configuration and builds cached dispatchers', async () => {
    kubeMock.kubeConfigs.length = 0;
    kubeMock.noCluster = false;
    kubeMock.dispatcherOptions = undefined;
    const apiConfig = {
      role: 'pod', apiServer: 'https://api.kube.example/',
      namespaces: { names: [], ownNamespace: true }, attachMetadata: allMetadata, selectors: [],
    };
    const apiDiscovery = await KubernetesDiscovery.create(apiConfig as any, '/tmp');
    const apiKubeConfig = kubeMock.kubeConfigs.at(-1);
    expect(apiKubeConfig.currentCluster).toMatchObject({ server: 'https://api.kube.example', skipTLSVerify: false });
    const dispatcherA = apiKubeConfig.createDispatcher(null, {});
    expect(apiKubeConfig.createDispatcher(null, {})).toBe(dispatcherA);
    await apiDiscovery.close();

    const fileDiscovery = await KubernetesDiscovery.create({
      ...apiConfig, apiServer: undefined, kubeconfigFile: 'cluster.yml', namespaces: { names: [], ownNamespace: false },
    } as any, '/tmp/prometheus');
    expect(kubeMock.kubeConfigs.at(-1).loadedFile).toBe('/tmp/prometheus/cluster.yml');
    await fileDiscovery.close();

    vi.stubEnv('KUBERNETES_SERVICE_HOST', '10.96.0.1');
    vi.stubEnv('KUBERNETES_SERVICE_PORT', '443');
    const inClusterDiscovery = await KubernetesDiscovery.create({
      ...apiConfig, apiServer: undefined, kubeconfigFile: undefined, namespaces: { names: [], ownNamespace: false },
    } as any, '/tmp');
    expect(kubeMock.kubeConfigs.at(-1).currentCluster.server).toBe('https://10.96.0.1:443');
    await inClusterDiscovery.close();
  });

  test('validates missing cluster sources, TLS protocol requirements, proxies, and auth headers', async () => {
    kubeMock.noCluster = false;
    const base = {
      role: 'pod', namespaces: { names: [], ownNamespace: false }, attachMetadata: allMetadata, selectors: [],
    };
    await expect(KubernetesDiscovery.create({ ...base } as any, '/tmp'))
      .rejects.toThrow('requires api_server, kubeconfig_file, or in-cluster service environment variables');

    await expect(KubernetesDiscovery.create({
      ...base, apiServer: 'http://kube.example', httpConfig: { tlsConfig: { ca: 'ca-data' } },
    } as any, '/tmp')).rejects.toThrow('requires an https API server');

    kubeMock.noCluster = true;
    await expect(KubernetesDiscovery.create({ ...base, kubeconfigFile: 'broken.yml' } as any, '/tmp'))
      .rejects.toThrow('has no active cluster');
    await expect(KubernetesDiscovery.create({ ...base, apiServer: 'https://kube.example' } as any, '/tmp'))
      .rejects.toThrow('has no active API server');
    vi.stubEnv('KUBERNETES_SERVICE_HOST', '10.96.0.1');
    vi.stubEnv('KUBERNETES_SERVICE_PORT', '443');
    await expect(KubernetesDiscovery.create({ ...base } as any, '/tmp'))
      .rejects.toThrow('in-cluster configuration has no active API server');
    kubeMock.noCluster = false;

    const proxyDiscovery = await KubernetesDiscovery.create({
      ...base,
      apiServer: 'https://kube.example',
      httpConfig: {
        proxyUrl: 'http://user:pass@proxy.example:8080',
        httpHeaders: { 'x-cluster-token': { values: ['token-1'], secrets: [], files: [] } },
        proxyConnectHeader: { 'x-proxy-team': ['observability'] },
        enableHttp2: false,
      },
    } as any, '/tmp');
    const kubeConfig = kubeMock.kubeConfigs.at(-1);
    const proxyA = kubeConfig.createDispatcher(null, {});
    expect(proxyA).toBe(kubeConfig.createDispatcher(null, {}));
    const headers = new Map<string, string>();
    await kubeConfig.applySecurityAuthentication({
      getSignal: () => undefined,
      setHeaderParam: (name: string, value: string) => headers.set(name, value),
    });
    expect(headers.get('x-cluster-token')).toBe('token-1');
    await proxyDiscovery.close();
  });

  test('loads Kubernetes TLS files, direct TLS values, and environment proxies', async () => {
    kubeMock.noCluster = false;
    const tlsFiles = await KubernetesDiscovery.create({
      role: 'pod', apiServer: 'https://api.kube.example',
      namespaces: { names: [], ownNamespace: false }, attachMetadata: allMetadata, selectors: [],
      httpConfig: {
        tlsConfig: {
          caFile: 'web-config-test-cert.pem', certFile: 'web-config-test-cert.pem', keyFile: 'web-config-test-key.pem',
          serverName: 'kube.example', minVersion: 'TLS12', maxVersion: 'TLS13',
        },
        proxyFromEnvironment: true, noProxy: 'api.kube.example', enableHttp2: false,
        proxyConnectHeader: { 'x-proxy-zone': ['primary'] },
      },
    } as any, `${process.cwd()}/test/fixtures`);
    const configWithFiles = kubeMock.kubeConfigs.at(-1);
    const direct = configWithFiles.createDispatcher({ server: 'https://api.kube.example' }, {});
    expect(configWithFiles.createDispatcher({ server: 'https://api.kube.example' }, {})).toBe(direct);
    expect(configWithFiles.createDispatcher({ server: 'https://other.kube.example' }, {})).not.toBe(direct);
    await tlsFiles.close();

    const certificate = await readFile(`${process.cwd()}/test/fixtures/web-config-test-cert.pem`, 'utf8');
    const privateKey = await readFile(`${process.cwd()}/test/fixtures/web-config-test-key.pem`, 'utf8');
    const directTls = await KubernetesDiscovery.create({
      role: 'pod', apiServer: 'https://api.kube.example',
      namespaces: { names: [], ownNamespace: false }, attachMetadata: allMetadata, selectors: [],
      httpConfig: { tlsConfig: { ca: certificate, cert: certificate, key: privateKey, insecureSkipVerify: true } },
    } as any, '/tmp');
    kubeMock.kubeConfigs.at(-1).createDispatcher(null, {});
    await directTls.close();

    const emptyTls = await KubernetesDiscovery.create({
      role: 'pod', apiServer: 'https://api.kube.example',
      namespaces: { names: [], ownNamespace: false }, attachMetadata: allMetadata, selectors: [],
      httpConfig: { tlsConfig: {} },
    } as any, '/tmp');
    kubeMock.kubeConfigs.at(-1).createDispatcher(null, {});
    await emptyTls.close();

    const environmentProxy = await KubernetesDiscovery.create({
      role: 'pod', apiServer: 'https://api.kube.example',
      namespaces: { names: [], ownNamespace: false }, attachMetadata: allMetadata, selectors: [],
      httpConfig: { proxyFromEnvironment: true },
    } as any, '/tmp');
    kubeMock.kubeConfigs.at(-1).createDispatcher({ server: 'https://other.kube.example' }, {});
    await environmentProxy.close();
  });

  test('creates SOCKS and Kubernetes-native proxy dispatchers with and without credentials', async () => {
    const base = {
      role: 'pod', apiServer: 'https://api.kube.example',
      namespaces: { names: [], ownNamespace: false }, attachMetadata: {}, selectors: [],
    };
    for (const proxyUrl of ['socks5://proxy.example:1080', 'socks5h://user:pass@proxy.example:1080']) {
      const discovery = await KubernetesDiscovery.create({ ...base, httpConfig: { proxyUrl } } as any, '/tmp');
      const config = kubeMock.kubeConfigs.at(-1);
      expect(config.createDispatcher(null, {})).toBe(config.createDispatcher(null, {}));
      await discovery.close();
    }

    for (const dispatcherOptions of [
      { type: 'proxy', uri: 'http://user:pass@native-proxy.example:8080', connect: { timeout: 1_000 } },
      { type: 'socks', uri: 'socks5://user:pass@native-proxy.example:1080' },
      { type: 'other', uri: 'http://native-proxy.example:8080' },
    ]) {
      kubeMock.dispatcherOptions = dispatcherOptions;
      const discovery = await KubernetesDiscovery.create(base as any, '/tmp');
      const config = kubeMock.kubeConfigs.at(-1);
      expect(config.createDispatcher({ server: 'https://api.kube.example' }, {})).toBe(
        config.createDispatcher({ server: 'https://api.kube.example' }, {}),
      );
      await discovery.close();
    }
    kubeMock.dispatcherOptions = undefined;

    const unauthenticated = await KubernetesDiscovery.create({ ...base, httpConfig: { proxyUrl: 'http://proxy.example:8080' } } as any, '/tmp');
    kubeMock.kubeConfigs.at(-1).createDispatcher(null, {});
    await unauthenticated.close();
  });

  test('loads active context namespace from the service account and rejects an empty namespace', async () => {
    kubeMock.contextNamespace = undefined;
    const config = {
      role: 'pod', apiServer: 'https://api.kube.example',
      namespaces: { names: [], ownNamespace: true }, attachMetadata: {}, selectors: [],
    };
    const discovery = await KubernetesDiscovery.create(config as any, '/tmp');
    expect(kubeMock.kubeConfigs.at(-1).context.namespace).toBe('service-account-ns');
    expect((discovery as any).descriptors.map((descriptor: any) => descriptor.path)).toContain('/api/v1/namespaces/service-account-ns/pods');
    await discovery.close();

    kubeMock.contextNamespace = undefined;
    kubeMock.serviceAccountContents = '\n';
    await expect(KubernetesDiscovery.create(config as any, '/tmp')).rejects.toThrow('namespace file is empty');

    kubeMock.contextExists = false;
    kubeMock.serviceAccountContents = 'unused-context-ns\n';
    const noContext = await KubernetesDiscovery.create(config as any, '/tmp');
    expect((noContext as any).descriptors.map((descriptor: any) => descriptor.path)).toEqual(['/api/v1/pods']);
    await noContext.close();
  });

  test('builds cluster-wide descriptors for every namespaced resource role', async () => {
    const paths = new Set<string>();
    for (const role of ['pod', 'service', 'endpoints', 'endpointslice', 'ingress']) {
      const { discovery } = makeDiscovery(role, { attachMetadata: allMetadata });
      for (const descriptor of (discovery as any).descriptors) {
        await descriptor.list();
        paths.add(descriptor.path);
      }
      await discovery.close();
    }
    expect(paths).toEqual(new Set([
      '/api/v1/nodes', '/api/v1/namespaces', '/apis/apps/v1/replicasets', '/apis/batch/v1/jobs',
      '/api/v1/pods', '/api/v1/services', '/api/v1/endpoints',
      '/apis/discovery.k8s.io/v1/endpointslices', '/apis/networking.k8s.io/v1/ingresses',
    ]));

    const selectorOnly = makeDiscovery('pod', { selectors: [{ role: 'pod', label: '', field: '' }] }).discovery;
    expect((selectorOnly as any).descriptors.map((descriptor: any) => descriptor.kind)).toEqual(['pod']);
    insert(selectorOnly, 'pod', { metadata: { name: 'unscheduled' }, spec: { containers: [{ name: 'app' }] }, status: { podIP: '10.4.0.1' } });
    expect(selectorOnly.targetGroups()).toMatchObject([{ targets: ['10.4.0.1'] }]);
    const selectedNodes = makeDiscovery('pod', { selectors: [{ role: 'node', field: 'spec.unschedulable=false' }] }).discovery;
    expect((selectedNodes as any).descriptors.map((descriptor: any) => descriptor.kind)).toEqual(['pod', 'node']);
  });

  test('publishes add, update, and delete watch events and closes informers on abort', async () => {
    kubeMock.watchInstances.length = 0;
    const { discovery } = makeDiscovery('node');
    const controller = new AbortController();
    const snapshots: readonly unknown[][] = [] as unknown as readonly unknown[][];
    const collected = snapshots as unknown[][];
    const running = discovery.run(controller.signal, (groups: readonly unknown[]) => collected.push(groups));
    await Promise.resolve();
    const watcher = kubeMock.watchInstances.at(-1);
    expect(watcher).toBeDefined();
    watcher.emit('ADDED', {
      metadata: { name: 'node-a' },
      status: { addresses: [{ type: 'InternalIP', address: '10.0.0.1' }] },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    watcher.emit('MODIFIED', {
      metadata: { name: 'node-a' },
      status: { addresses: [{ type: 'InternalIP', address: '10.0.0.2' }] },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    watcher.emit('DELETED', { metadata: { name: 'node-a' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await running;

    expect(collected.map((groups) => groups.map((group: any) => group.targets[0]))).toEqual([
      ['10.0.0.1:10250'], ['10.0.0.2:10250'], [],
    ]);
    expect(watcher.listeners.get('ADDED')?.size).toBe(0);
    await discovery.close();
  });

  test('logs watch failures, backs off, and exits promptly when the signal is aborted', async () => {
    kubeMock.watchInstances.length = 0;
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { discovery } = makeDiscovery('node');
    const controller = new AbortController();
    const running = discovery.run(controller.signal, () => undefined);
    await Promise.resolve();
    const watcher = kubeMock.watchInstances.at(-1);
    watcher.emit('ERROR', new Error('connection reset'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await running;

    expect(write).toHaveBeenCalledWith(expect.stringContaining('watch will retry: connection reset'));
    expect(watcher.listeners.get('ERROR')?.size).toBe(0);
    await discovery.close();
  });

  test('coalesces watch events, handles non-error failures, and stops already-aborted watches', async () => {
    kubeMock.watchInstances.length = 0;
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { discovery } = makeDiscovery('node');
    const controller = new AbortController();
    const snapshots: unknown[][] = [];
    const running = discovery.run(controller.signal, (groups) => snapshots.push(groups));
    await Promise.resolve();
    const watcher = kubeMock.watchInstances.at(-1);
    watcher.emit('ADDED', { metadata: { name: 'node-a' }, status: { addresses: [{ type: 'InternalIP', address: '10.0.0.1' }] } });
    watcher.emit('MODIFIED', { metadata: { name: 'node-a' }, status: { addresses: [{ type: 'InternalIP', address: '10.0.0.2' }] } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject([{ targets: ['10.0.0.2:10250'] }]);
    watcher.emit('ERROR', 'connection reset');
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await running;
    expect(write).toHaveBeenCalledWith(expect.stringMatching(/watch will retry\n/u));
    await discovery.close();

    kubeMock.watchInstances.length = 0;
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const stopped = makeDiscovery('node').discovery;
    await stopped.run(alreadyAborted.signal, () => undefined);
    expect(kubeMock.watchInstances.at(-1).listeners.get('ERROR')?.size).toBe(0);
    await stopped.close();

    kubeMock.watchStartResolves = true;
    const resolves = makeDiscovery('node').discovery;
    const stops = new AbortController();
    const resolvedRun = resolves.run(stops.signal, () => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    stops.abort();
    await resolvedRun;
    await resolves.close();

    kubeMock.watchInstances.length = 0;
    const undefinedFailure = makeDiscovery('node').discovery;
    const failureController = new AbortController();
    const failureRun = undefinedFailure.run(failureController.signal, () => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    kubeMock.watchInstances.at(-1).emit('ERROR');
    failureController.abort();
    await failureRun;
    await undefinedFailure.close();

    kubeMock.watchStartRejects = true;
    const rejected = makeDiscovery('node').discovery;
    const rejectionController = new AbortController();
    const rejectWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      rejectionController.abort();
      return true;
    });
    await rejected.run(rejectionController.signal, () => undefined);
    expect(rejectWrite).toHaveBeenCalledWith(expect.stringContaining('watch start rejected'));
    await rejected.close();
  });

  test('builds node and pod targets with network, container, owner, and namespace metadata', () => {
    const nodeDiscovery = makeDiscovery('node').discovery;
    insert(nodeDiscovery, 'node', {
      metadata: { name: 'worker-1', labels: { 'node-role.kubernetes.io/worker': 'true' }, annotations: { 'team/name': 'platform' } },
      spec: { providerID: 'aws:///us-east-1a/i-1' },
      status: {
        addresses: [
          { type: 'ExternalIP', address: '198.51.100.7' },
          { type: 'InternalIP', address: '10.0.0.7' },
          { type: 'InternalIP', address: '10.0.0.8' },
          { type: 'HostName', address: 'worker.internal' },
          { address: '10.0.0.9' },
        ],
        daemonEndpoints: { kubeletEndpoint: { port: 10255 } },
        conditions: [{ type: 'Ready', status: 'True' }, { type: 'DiskPressure', status: 'False' }, {}],
      },
    });
    insert(nodeDiscovery, 'node', { metadata: { name: 'no-address' }, status: { addresses: [] } });
    expect(nodeDiscovery.targetGroups()).toMatchObject([{
      targets: ['10.0.0.7:10255'],
      labels: {
        instance: 'worker-1', __meta_kubernetes_node_provider_id: 'aws:///us-east-1a/i-1',
        __meta_kubernetes_node_address_InternalIP: '10.0.0.7', __meta_kubernetes_node_condition_ready: 'true',
        __meta_kubernetes_node_condition_diskpressure: 'false', __meta_kubernetes_node_label_node_role_kubernetes_io_worker: 'true',
        __meta_kubernetes_node_annotation_team_name: 'platform',
      },
    }]);

    const podDiscovery = makeDiscovery('pod', {
      attachMetadata: allMetadata,
      selectors: [{ role: 'node', label: 'pool=workers', field: 'spec.unschedulable=false' }],
    }).discovery;
    insert(podDiscovery, 'node', {
      metadata: { name: 'worker-1', labels: { zone: 'west', ignored: 1 }, annotations: { ignored: false } }, spec: {}, status: {},
    });
    insert(podDiscovery, 'namespace', {
      metadata: { name: 'monitoring', labels: { owner: 'observability' }, annotations: { retention: '30d' } },
    });
    insert(podDiscovery, 'replicaset', {
      metadata: { namespace: 'monitoring', name: 'api-7', ownerReferences: [{ kind: 'Deployment', name: 'api', controller: true }] },
    });
    insert(podDiscovery, 'job', {
      metadata: { namespace: 'monitoring', name: 'nightly', ownerReferences: [{ kind: 'CronJob', name: 'nightly-run', controller: true }] },
    });
    insert(podDiscovery, 'pod', {
      metadata: {
        namespace: 'monitoring', name: 'api-7-x', uid: 'pod-uid', labels: { 'app/name': 'api' },
        annotations: { scrape: 'true' }, ownerReferences: [{ kind: 'ReplicaSet', name: 'api-7', controller: true }],
      },
      spec: {
        nodeName: 'worker-1',
        initContainers: [{ name: 'migrate', image: 'db-migrate:v1', ports: [{ name: 'migration', containerPort: 9101, protocol: 'UDP' }] }],
        containers: [{ name: 'api', image: 'api:v2', ports: [{ name: 'metrics', containerPort: 9090 }] }],
      },
      status: {
        podIP: '10.1.0.3', hostIP: '10.0.0.7', phase: 'Running',
        conditions: [{ type: 'Ready', status: 'True' }],
        initContainerStatuses: [{ name: 'migrate', containerID: 'containerd://init-1' }],
        containerStatuses: [{ name: 'api', containerID: 'containerd://api-1' }],
      },
    });
    insert(podDiscovery, 'pod', {
      metadata: { namespace: 'monitoring', name: 'batch-2', ownerReferences: [{ kind: 'Job', name: 'nightly', controller: true }] },
      spec: { nodeName: 'worker-1', containers: [{ name: 'batch', image: 'batch:v1' }] },
      status: { podIP: '10.1.0.4', phase: 'Pending', conditions: [{ type: 'Ready', status: 'False' }] },
    });
    insert(podDiscovery, 'pod', {
      metadata: { namespace: 'monitoring', name: 'replicaset-orphan', ownerReferences: [{ kind: 'ReplicaSet', name: 'missing-rs', controller: true }] },
      spec: { nodeName: 'worker-1', containers: [{ name: 'app' }] }, status: { podIP: '10.1.0.6' },
    });
    insert(podDiscovery, 'pod', {
      metadata: { namespace: 'monitoring', name: 'job-orphan', ownerReferences: [{ kind: 'Job', name: 'missing-job', controller: true }] },
      spec: { nodeName: 'worker-1', containers: [{ name: 'app' }] }, status: { podIP: '10.1.0.7' },
    });
    insert(podDiscovery, 'pod', {
      metadata: { namespace: 'monitoring', name: 'filtered' }, spec: { nodeName: 'missing-node', containers: [{ name: 'app' }] },
      status: { podIP: '10.1.0.5' },
    });

    const podTargets = podDiscovery.targetGroups();
    expect(podTargets).toHaveLength(5);
    expect(podTargets[0]).toMatchObject({
      targets: ['10.1.0.3:9101'],
      labels: {
        __meta_kubernetes_pod_container_init: 'true', __meta_kubernetes_pod_container_id: 'containerd://init-1',
        __meta_kubernetes_pod_controller_kind: 'ReplicaSet', __meta_kubernetes_pod_deployment_name: 'api',
        __meta_kubernetes_pod_ready: 'true', __meta_kubernetes_namespace_label_owner: 'observability',
        __meta_kubernetes_node_label_zone: 'west', __meta_kubernetes_pod_label_app_name: 'api',
      },
    });
    expect(podTargets[1]).toMatchObject({
      targets: ['10.1.0.3:9090'],
      labels: { __meta_kubernetes_pod_container_id: 'containerd://api-1', __meta_kubernetes_pod_container_port_protocol: 'TCP' },
    });
    expect(podTargets[2]).toMatchObject({
      targets: ['10.1.0.4'],
      labels: { __meta_kubernetes_pod_job_name: 'nightly', __meta_kubernetes_pod_cronjob_name: 'nightly-run' },
    });
    expect(podTargets[3]).toMatchObject({ targets: ['10.1.0.6'] });
    expect(podTargets[4]).toMatchObject({ targets: ['10.1.0.7'], labels: { __meta_kubernetes_pod_job_name: 'missing-job' } });

    const cronOnly = makeDiscovery('pod', { attachMetadata: { cronjob: true } }).discovery;
    insert(cronOnly, 'pod', {
      metadata: { namespace: 'batch', name: 'cron-only', ownerReferences: [{ kind: 'Job', name: 'scheduled', controller: true }] },
      spec: { containers: [{ name: 'app' }] }, status: { podIP: '10.1.0.8' },
    });
    expect(cronOnly.targetGroups()).toMatchObject([{ targets: ['10.1.0.8'] }]);

    const jobOnly = makeDiscovery('pod', { attachMetadata: { job: true } }).discovery;
    insert(jobOnly, 'pod', {
      metadata: { namespace: 'batch', name: 'job-only', ownerReferences: [{ kind: 'Job', name: 'missing-job', controller: true }] },
      spec: { containers: [{ name: 'app' }] }, status: { podIP: '10.1.0.10' },
    });
    expect(jobOnly.targetGroups()).toMatchObject([{ targets: ['10.1.0.10'], labels: { __meta_kubernetes_pod_job_name: 'missing-job' } }]);

    const noOwnerMetadata = makeDiscovery('pod').discovery;
    insert(noOwnerMetadata, 'pod', {
      metadata: { namespace: 'batch', name: 'plain-job', ownerReferences: [{ kind: 'Job', name: 'scheduled', controller: true }] },
      spec: { containers: [{ name: 'app' }] }, status: { podIP: '10.1.0.9' },
    });
    expect(noOwnerMetadata.targetGroups()).toMatchObject([{ targets: ['10.1.0.9'] }]);
  });

  test('builds service and endpoint targets, matching service ports and adding unmatched pod ports', () => {
    const serviceDiscovery = makeDiscovery('service', { attachMetadata: { namespace: true } }).discovery;
    insert(serviceDiscovery, 'namespace', { metadata: { name: 'shop', labels: { team: 'commerce' } } });
    insert(serviceDiscovery, 'service', {
      metadata: { namespace: 'shop', name: 'checkout', labels: { 'app/name': 'checkout' } },
      spec: {
        clusterIP: '10.96.0.1', externalName: 'checkout.example', type: 'LoadBalancer', loadBalancerIP: '198.51.100.10',
        ports: [{ name: 'https', port: 443, targetPort: 8443, protocol: 'TCP' }, { port: 9090 }],
      },
      status: { loadBalancer: { ingress: [{ ip: '198.51.100.10' }, { hostname: 'lb.example' }, { ip: '198.51.100.11' }] } },
    });
    expect(serviceDiscovery.targetGroups()).toMatchObject([
      { targets: ['checkout.shop.svc:443'], labels: {
        __meta_kubernetes_service_name: 'checkout', __meta_kubernetes_service_cluster_ip: '10.96.0.1',
        __meta_kubernetes_service_loadbalancer_ips: ',198.51.100.10,198.51.100.11,',
        __meta_kubernetes_service_port_name: 'https', __meta_kubernetes_service_port_number: '443',
        __meta_kubernetes_namespace_label_team: 'commerce',
      } },
      { targets: ['checkout.shop.svc:9090'] },
    ]);

    const endpointDiscovery = makeDiscovery('endpoints', { attachMetadata: allMetadata }).discovery;
    insert(endpointDiscovery, 'node', { metadata: { name: 'worker-2', labels: { pool: 'blue' } } });
    insert(endpointDiscovery, 'namespace', { metadata: { name: 'shop', labels: { team: 'commerce' } } });
    insert(endpointDiscovery, 'service', {
      metadata: { namespace: 'shop', name: 'checkout', labels: { tier: 'frontend' } },
      spec: { ports: [{ name: 'https', port: 443, targetPort: 8443, protocol: 'TCP' }] },
    });
    insert(endpointDiscovery, 'pod', {
      metadata: { namespace: 'shop', name: 'checkout-1', labels: { app: 'checkout' } },
      spec: {
        nodeName: 'worker-2', initContainers: [{ name: 'init', image: 'init:v1', ports: [{ containerPort: 7070 }] }],
        containers: [{ name: 'checkout', image: 'checkout:v4', ports: [
          { name: 'https', containerPort: 8443 }, { name: 'admin', containerPort: 9090, protocol: 'UDP' },
        ] }],
      },
      status: { podIP: '10.2.0.1', containerStatuses: [{ name: 'checkout', containerID: 'containerd://checkout' }] },
    });
    insert(endpointDiscovery, 'endpoints', {
      metadata: { namespace: 'shop', name: 'checkout', labels: { 'app/name': 'checkout' } },
      subsets: [{
        ports: [{ name: 'https', port: 8443 }],
        addresses: [
          { ip: '10.2.0.1', hostname: 'checkout-1', nodeName: 'worker-2', targetRef: { kind: 'Pod', name: 'checkout-1' } },
          { ip: '2001:db8::2', targetRef: { kind: 'Node', name: 'worker-2' } },
          {},
        ],
        notReadyAddresses: [{ ip: '10.2.0.2', targetRef: { kind: 'Pod', name: 'unknown' } }],
      }],
    });

    const endpointTargets = endpointDiscovery.targetGroups();
    expect(endpointTargets).toHaveLength(5);
    expect(endpointTargets[0]).toMatchObject({
      targets: ['10.2.0.1:8443'],
      labels: {
        __meta_kubernetes_endpoint_ready: 'true', __meta_kubernetes_endpoint_address_target_kind: 'Pod',
        __meta_kubernetes_pod_container_name: 'checkout',
        __meta_kubernetes_node_label_pool: 'blue', __meta_kubernetes_namespace_label_team: 'commerce',
      },
    });
    expect(endpointTargets[1]).toMatchObject({ targets: ['[2001:db8::2]:8443'], labels: { __meta_kubernetes_endpoint_ready: 'true' } });
    expect(endpointTargets[2]).toMatchObject({ targets: ['10.2.0.2:8443'], labels: { __meta_kubernetes_endpoint_ready: 'false' } });
    expect(endpointTargets[3]).toMatchObject({ targets: ['10.2.0.1:7070'], labels: { __meta_kubernetes_pod_container_init: 'true' } });
    expect(endpointTargets[4]).toMatchObject({
      targets: ['10.2.0.1:9090'],
      labels: { __meta_kubernetes_pod_container_port_name: 'admin', __meta_kubernetes_pod_container_port_protocol: 'UDP' },
    });
  });

  test('filters secondary dual-stack slices and exports slice and ingress metadata', () => {
    const sliceDiscovery = makeDiscovery('endpointslice', { attachMetadata: allMetadata }).discovery;
    insert(sliceDiscovery, 'node', { metadata: { name: 'node-a', labels: { hardware: 'arm' } } });
    insert(sliceDiscovery, 'namespace', { metadata: { name: 'api', labels: { owner: 'platform' } } });
    insert(sliceDiscovery, 'service', {
      metadata: { namespace: 'api', name: 'gateway', labels: { app: 'gateway' } },
      spec: { ipFamilyPolicy: 'PreferDualStack', ipFamilies: ['IPv4', 'IPv6'], ports: [{ name: 'http', port: 80, targetPort: 8080 }] },
    });
    insert(sliceDiscovery, 'pod', {
      metadata: { namespace: 'api', name: 'gateway-1', labels: { version: 'v1' } },
      spec: { nodeName: 'node-a', containers: [{ name: 'gateway', image: 'gateway:v1', ports: [{ name: 'http', containerPort: 8080 }, { name: 'metrics', containerPort: 9090 }] }] },
      status: { podIP: '10.3.0.1' },
    });
    insert(sliceDiscovery, 'endpointslice', {
      metadata: { namespace: 'api', name: 'gateway-v4', labels: { 'kubernetes.io/service-name': 'gateway', 'slice/name': 'v4' } },
      addressType: 'IPv4', ports: [{ name: 'http', port: 8080, protocol: 'TCP', appProtocol: 'http' }],
      endpoints: [
        { addresses: ['10.3.0.1'], conditions: { ready: true, serving: true, terminating: false }, targetRef: { kind: 'Pod', name: 'gateway-1' }, nodeName: 'node-a', hostname: 'gateway-1', zone: 'zone-a', deprecatedTopology: { 'topology.kubernetes.io/zone': 'zone-a' } },
        { addresses: ['10.3.0.2'], conditions: { ready: false }, topology: { rack: 'r2' } },
      ],
    });
    insert(sliceDiscovery, 'endpointslice', {
      metadata: { namespace: 'api', name: 'gateway-v6', labels: { 'kubernetes.io/service-name': 'gateway' } },
      addressType: 'IPv6', ports: [{ port: 80 }], endpoints: [{ addresses: ['2001:db8::3'] }],
    });

    const slices = sliceDiscovery.targetGroups();
    expect(slices).toHaveLength(3);
    expect(slices[0]).toMatchObject({
      targets: ['10.3.0.1:8080'],
      labels: {
        __meta_kubernetes_endpointslice_address_type: 'IPv4', __meta_kubernetes_endpointslice_endpoint_conditions_serving: 'true',
        __meta_kubernetes_endpointslice_endpoint_topology_topology_kubernetes_io_zone: 'zone-a',
        __meta_kubernetes_endpointslice_port_app_protocol: 'http', __meta_kubernetes_pod_name: 'gateway-1',
        __meta_kubernetes_pod_container_name: 'gateway', __meta_kubernetes_node_label_hardware: 'arm',
        __meta_kubernetes_namespace_label_owner: 'platform',
      },
    });
    expect(slices[1]).toMatchObject({ targets: ['10.3.0.2:8080'], labels: { __meta_kubernetes_endpointslice_endpoint_topology_rack: 'r2' } });
    expect(slices[2]).toMatchObject({ targets: ['10.3.0.1:9090'], labels: { __meta_kubernetes_pod_container_port_name: 'metrics' } });

    const ingressDiscovery = makeDiscovery('ingress', { attachMetadata: { namespace: true } }).discovery;
    insert(ingressDiscovery, 'namespace', { metadata: { name: 'api', labels: { department: 'platform' } } });
    insert(ingressDiscovery, 'ingress', {
      metadata: { namespace: 'api', name: 'gateway', labels: { 'app/name': 'edge' } },
      spec: {
        ingressClassName: 'nginx', tls: [{ hosts: ['*.example.com', 'other.example.net', '*.deep.example.net', 'plain.example.net'] }],
        rules: [
          { host: 'api.example.com', http: { paths: [{ path: '/v1' }, { path: '/health', backend: { service: { name: 'health' } } }] } },
          { host: 'other.example.net', http: { paths: [] } },
          { host: 'bad.example.net', http: { paths: [{ path: '/unmatched' }] } },
          { http: { paths: [{ path: '/ignored' }] } },
        ],
      },
    });
    insert(ingressDiscovery, 'ingress', {
      metadata: { namespace: 'api', name: 'tls-all-hosts' },
      spec: { tls: [{ hosts: [] }], rules: [{ host: 'intranet.example.net' }] },
    });
    expect(ingressDiscovery.targetGroups()).toMatchObject([
      { targets: ['api.example.com'], labels: { __meta_kubernetes_ingress_scheme: 'https', __meta_kubernetes_ingress_path: '/v1', __meta_kubernetes_namespace_label_department: 'platform' } },
      { targets: ['api.example.com'], labels: { __meta_kubernetes_ingress_scheme: 'https', __meta_kubernetes_ingress_path: '/health' } },
      { targets: ['other.example.net'], labels: { __meta_kubernetes_ingress_scheme: 'https', __meta_kubernetes_ingress_path: '/' } },
      { targets: ['bad.example.net'], labels: { __meta_kubernetes_ingress_scheme: 'http', __meta_kubernetes_ingress_path: '/unmatched' } },
      { targets: ['intranet.example.net'], labels: { __meta_kubernetes_ingress_scheme: 'https', __meta_kubernetes_ingress_path: '/' } },
    ]);
  });

  test('handles optional metadata, missing addresses, missing services, and unmatched slice ports', () => {
    const podDiscovery = makeDiscovery('pod', { attachMetadata: { namespace: true } }).discovery;
    insert(podDiscovery, 'pod', {
      metadata: { name: 'unscoped', labels: { ignored: 1 }, annotations: { ignored: false } },
      spec: { containers: [{ name: 'app' }] }, status: { podIP: '2001:db8::4' },
    });
    insert(podDiscovery, 'pod', {
      metadata: { namespace: 'missing-namespace', name: 'no-ip' },
      spec: { containers: [{ name: 'app' }] }, status: {},
    });
    insert(podDiscovery, 'pod', {
      metadata: { namespace: 'missing-namespace', name: 'bad-port' },
      spec: { containers: [{ name: 'app', ports: [{ containerPort: 'invalid' }] }] }, status: { podIP: '10.5.0.3' },
    });
    insert(podDiscovery, 'pod', {
      metadata: { namespace: 'missing-namespace', name: 'portful' },
      spec: { containers: [{ name: 'app', ports: [{ containerPort: 9100 }] }] }, status: { podIP: '10.5.0.4' },
    });
    expect(podDiscovery.targetGroups()).toMatchObject([
      { targets: ['2001:db8::4'], labels: { __meta_kubernetes_pod_name: 'unscoped' } },
      { targets: ['10.5.0.4:9100'], labels: { __meta_kubernetes_pod_name: 'portful' } },
    ]);

    const serviceDiscovery = makeDiscovery('service').discovery;
    insert(serviceDiscovery, 'service', { metadata: { name: 'headless' }, spec: { ports: [{ name: 'bad', port: 'invalid' }] } });
    expect(serviceDiscovery.targetGroups()).toMatchObject([{ targets: ['headless..svc'] }]);
    const unnamedService = makeDiscovery('service').discovery;
    insert(unnamedService, 'service', { metadata: { namespace: 'api' }, spec: { ports: [{ port: 'invalid' }] } });
    expect(unnamedService.targetGroups()).toMatchObject([{ targets: ['.api.svc'] }]);

    const endpointDiscovery = makeDiscovery('endpoints', { attachMetadata: { namespace: true } }).discovery;
    insert(endpointDiscovery, 'pod', {
      metadata: { name: 'orphan-pod', labels: { active: 'yes' } },
      spec: { containers: [{ name: 'app', ports: [{ containerPort: 9090 }] }] }, status: {},
    });
    insert(endpointDiscovery, 'endpoints', {
      metadata: { name: 'missing-service' },
      subsets: [{
        ports: [{ port: 'invalid' }, { port: 8080 }],
        addresses: [
          { ip: '10.5.0.4', targetRef: { kind: 'Pod', name: 'orphan-pod' } },
          { targetRef: { kind: 'Pod', name: 'orphan-pod' } },
          { ip: '10.5.0.5', targetRef: { kind: 'Pod', name: 'orphan-pod' } },
          { ip: '2001:db8::8', targetRef: { kind: 'Pod', name: 'orphan-pod' } },
        ],
      }],
    });
    const namelessPod: Resource = {
      metadata: {},
      spec: { containers: [{ name: 'app', ports: [{ containerPort: 'invalid' }, { containerPort: 8080 }, { containerPort: 9091 }] }] },
      status: { podIP: '10.5.0.6' },
    };
    (endpointDiscovery as any).objects.get('pod').set('/unscoped-ref', namelessPod);
    insert(endpointDiscovery, 'endpoints', {
      metadata: { name: 'unscoped-endpoints' },
      subsets: [{
        ports: [{ port: 8080 }],
        addresses: [
          { ip: '10.5.0.7', targetRef: { kind: 'Pod', name: 'unscoped-ref' } },
          { ip: '10.5.0.8', targetRef: { kind: 'Pod', name: 'unscoped-ref' } },
        ],
      }],
    });
    expect(endpointDiscovery.targetGroups()).toHaveLength(9);

    const sliceDiscovery = makeDiscovery('endpointslice').discovery;
    insert(sliceDiscovery, 'service', { metadata: { namespace: 'api', name: 'single' }, spec: { ipFamilyPolicy: 'SingleStack' } });
    insert(sliceDiscovery, 'pod', {
      metadata: { namespace: 'api', name: 'slice-pod' },
      spec: { containers: [{ name: 'app', ports: [{ containerPort: 'invalid' }, { containerPort: 8080 }, { containerPort: 9200 }] }] }, status: { podIP: '10.5.0.1' },
    });
    insert(sliceDiscovery, 'pod', {
      metadata: { namespace: 'api', name: 'empty-slice-pod' },
      spec: { containers: [{ name: 'app', ports: [{ containerPort: 9300 }] }] }, status: {},
    });
    insert(sliceDiscovery, 'endpointslice', {
      metadata: { namespace: 'api', name: 'single-v6', labels: { 'kubernetes.io/service-name': 'single' } },
      addressType: { value: 'IPv6' }, ports: [{ port: 'invalid' }, { port: 8080 }],
      endpoints: [{ addresses: ['2001:db8::6', '2001:db8::7'], targetRef: { kind: 'Pod', name: 'slice-pod' } }],
    });
    insert(sliceDiscovery, 'endpointslice', {
      metadata: { namespace: 'api', name: 'missing-service' },
      ports: [{ port: 80 }], endpoints: [
        { addresses: ['192.0.2.10'] },
        { addresses: ['192.0.2.11'], targetRef: { kind: 'Pod', name: 'empty-slice-pod' } },
      ],
    });
    expect(sliceDiscovery.targetGroups()).toMatchObject([
      { targets: ['[2001:db8::6]'] }, { targets: ['[2001:db8::6]:8080'] },
      { targets: ['[2001:db8::7]'] }, { targets: ['[2001:db8::7]:8080'] },
      { targets: ['10.5.0.1:9200'] }, { targets: ['192.0.2.10:80'] }, { targets: ['192.0.2.11:80'] },
    ]);

    const helpers = makeDiscovery('node').discovery as any;
    helpers.addNodeMetadata({}, undefined);
    helpers.addPodMetadata({}, undefined);
    helpers.addAttachedNodeMetadata({}, undefined);
    helpers.addServiceMetadata({}, undefined);
    helpers.addMatchingPodContainerMetadata({}, {}, undefined);
    helpers.addServiceMetadata({}, { metadata: {}, spec: {}, status: {} });
    const targetPortService = { metadata: {}, spec: { ports: [{ name: 'target', targetPort: 9100 }, { name: 'fallback' }] }, status: {} };
    helpers.addServiceMetadata({}, targetPortService, { name: 'target', port: 9100 });
    helpers.addServiceMetadata({}, targetPortService, { name: 'fallback', port: 9200 });
  });

  test('builds descriptors for all roles and invokes the matching Kubernetes API list methods', async () => {
    const roles = ['node', 'pod', 'service', 'endpoints', 'endpointslice', 'ingress'];
    const calls = new Set<string>();
    for (const role of roles) {
      const { discovery, clientCalls } = makeDiscovery(role, {
        namespaces: ['monitoring', 'payments'],
        attachMetadata: allMetadata,
        selectors: [{ role, label: 'app=metrics', field: 'status.phase=Running' }],
      });
      const descriptors = discovery.descriptors as readonly { kind: string; path: string; list(): Promise<unknown> }[];
      for (const descriptor of descriptors) {
        await descriptor.list();
        calls.add(descriptor.path);
      }
      expect(clientCalls.length).toBeGreaterThan(0);
      await discovery.close();
    }
    expect(calls).toEqual(new Set([
      '/api/v1/nodes', '/api/v1/namespaces',
      '/apis/apps/v1/namespaces/monitoring/replicasets', '/apis/apps/v1/namespaces/payments/replicasets',
      '/apis/batch/v1/namespaces/monitoring/jobs', '/apis/batch/v1/namespaces/payments/jobs',
      '/api/v1/namespaces/monitoring/pods', '/api/v1/namespaces/payments/pods',
      '/api/v1/namespaces/monitoring/services', '/api/v1/namespaces/payments/services',
      '/api/v1/namespaces/monitoring/endpoints', '/api/v1/namespaces/payments/endpoints',
      '/apis/discovery.k8s.io/v1/namespaces/monitoring/endpointslices', '/apis/discovery.k8s.io/v1/namespaces/payments/endpointslices',
      '/apis/networking.k8s.io/v1/namespaces/monitoring/ingresses', '/apis/networking.k8s.io/v1/namespaces/payments/ingresses',
    ]));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  kubeMock.noCluster = false;
  kubeMock.dispatcherOptions = undefined;
  kubeMock.contextNamespace = 'current-ns';
  kubeMock.contextExists = true;
  kubeMock.serviceAccountContents = 'service-account-ns\n';
  kubeMock.watchStartResolves = false;
  kubeMock.watchStartRejects = false;
});
