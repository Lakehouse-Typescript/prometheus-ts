import { createServer, type Server } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { describe, expect, test, vi } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import * as prometheusText from '../src/exposition/prometheus-text.js';
import * as consulDiscovery from '../src/discovery/consul.js';
import * as dnsDiscovery from '../src/discovery/dns.js';
import * as fileDiscovery from '../src/discovery/file.js';
import * as httpDiscovery from '../src/discovery/http.js';
import {
  AzureDiscovery,
  DockerDiscovery,
  DockerSwarmDiscovery,
  DigitalOceanDiscovery,
  Ec2Discovery,
  EcsDiscovery,
  ElasticacheDiscovery,
  EurekaDiscovery,
  GceDiscovery,
  HetznerDiscovery,
  IonosDiscovery,
  KubernetesDiscovery,
  KumaDiscovery,
  LightsailDiscovery,
  LinodeDiscovery,
  MarathonDiscovery,
  MqDiscovery,
  MskDiscovery,
  NerveDiscovery,
  NomadDiscovery,
  OciDiscovery,
  OpenStackDiscovery,
  OvhCloudDiscovery,
  OutscaleDiscovery,
  PuppetDbDiscovery,
  RdsDiscovery,
  ScalewayDiscovery,
  ServersetDiscovery,
  StackitDiscovery,
  TritonDiscovery,
  UyuniDiscovery,
  VultrDiscovery,
} from '../src/discovery/index.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { ScrapeManager } from '../src/scrape/manager.js';
import { HttpClient } from '../src/util/http-client.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {throw new Error('Expected a TCP address');}
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function protobufVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) {byte |= 0x80;}
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function protobufBytes(field: number, payload: Uint8Array): Buffer {
  return Buffer.concat([
    protobufVarint((field << 3) | 2),
    protobufVarint(payload.byteLength),
    Buffer.from(payload),
  ]);
}

function protobufGaugeScrape(name: string, value: number): Buffer {
  const double = Buffer.alloc(8);
  double.writeDoubleLE(value);
  const gauge = Buffer.concat([Buffer.from([0x09]), double]);
  const metric = protobufBytes(2, gauge);
  const family = Buffer.concat([
    protobufBytes(1, Buffer.from(name)),
    Buffer.from([0x18, 0x01]),
    protobufBytes(4, metric),
  ]);
  return Buffer.concat([protobufVarint(family.byteLength), family]);
}

describe('scrape manager', () => {
  test('validates all configured discovery providers without making API requests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-validate-'));
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
      .export({ type: 'pkcs8', format: 'pem' }).toString();
    const ociKey = join(directory, 'oci-key.pem');
    const stackitCredentials = join(directory, 'stackit.json');
    const googleCredentials = join(directory, 'google.json');
    await writeFile(ociKey, privateKey);
    await writeFile(stackitCredentials, JSON.stringify({ service_account_token: 'stackit-token' }));
    await writeFile(join(directory, 'targets.json'), '[]');
    await writeFile(googleCredentials, JSON.stringify({
      type: 'service_account', project_id: 'metrics-project', private_key_id: 'test-key',
      private_key: privateKey, client_email: 'metrics@example.iam.gserviceaccount.com', client_id: '123456789',
      token_uri: 'https://oauth2.googleapis.com/token',
    }));
    const previousGoogleCredentials = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    process.env.GOOGLE_APPLICATION_CREDENTIALS = googleCredentials;
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'validate-providers',
      file_sd_configs: [{ files: [join(directory, 'targets.json')] }],
      http_config: { basic_auth: { username: 'scraper', password: 'scrape-secret' } },
      dns_sd_configs: [{ names: ['api.example'], type: 'A', port: 9090 }],
      http_sd_configs: [{ url: 'https://discovery.example/targets' }],
      consul_sd_configs: [{ server: 'consul.example:8500' }],
      kubernetes_sd_configs: [{ role: 'pod', api_server: 'http://kubernetes.example' }],
      ec2_sd_configs: [{ region: 'us-east-1' }],
      ecs_sd_configs: [{ region: 'us-east-1', clusters: ['production'] }],
      lightsail_sd_configs: [{ region: 'us-east-1' }],
      elasticache_sd_configs: [{ region: 'us-east-1', clusters: ['cache'] }],
      msk_sd_configs: [{ region: 'us-east-1', clusters: ['events'] }],
      mq_sd_configs: [{ region: 'us-east-1' }],
      rds_sd_configs: [{ region: 'us-east-1' }],
      digitalocean_sd_configs: [{ role: 'droplets' }],
      gce_sd_configs: [{ project: 'metrics-project', zone: 'us-central1-a' }],
      azure_sd_configs: [{ subscription_id: 'subscription', authentication_method: 'ManagedIdentity' }],
      hetzner_sd_configs: [{ role: 'hcloud' }],
      ionos_sd_configs: [{ datacenter_id: 'datacenter' }],
      vultr_sd_configs: [{}],
      linode_sd_configs: [{ region: 'eu-west' }],
      scaleway_sd_configs: [{ role: 'instance', project_id: 'project', access_key: 'access', secret_key: 'secret' }],
      nomad_sd_configs: [{ server: 'https://nomad.example' }],
      eureka_sd_configs: [{ server: 'https://eureka.example' }],
      marathon_sd_configs: [{ servers: ['https://marathon.example'] }],
      openstack_sd_configs: [{ role: 'instance', region: 'region-one', identity_endpoint: 'https://openstack.example/v3', username: 'user', password: 'secret', project_name: 'metrics' }],
      puppetdb_sd_configs: [{ url: 'https://puppet.example', query: 'nodes' }],
      uyuni_sd_configs: [{ server: 'https://uyuni.example', username: 'user', password: 'secret' }],
      ovhcloud_sd_configs: [{ application_key: 'key', application_secret: 'secret', consumer_key: 'consumer', service: 'vps' }],
      outscale_sd_configs: [{ access_key: 'access', secret_key: 'secret', region: 'eu-west-2' }],
      triton_sd_configs: [{ account: 'account', dns_suffix: 'triton.example', endpoint: 'triton.example' }],
      stackit_sd_configs: [{ project: 'project', credentials_file_path: stackitCredentials }],
      kuma_sd_configs: [{ server: 'https://kuma.example', client_id: 'prometheus' }],
      oci_sd_configs: [{ auth: 'api_key', region: 'eu-frankfurt-1', tenancy: 'tenancy', user: 'user', fingerprint: 'fingerprint', key_file: ociKey }],
      nerve_sd_configs: [{ servers: ['zk.example:2181'], paths: ['/services/api'] }],
      serverset_sd_configs: [{ servers: ['zk.example:2181'], paths: ['/services/api'] }],
      docker_sd_configs: [{ host: 'unix:///var/run/docker.sock' }],
      dockerswarm_sd_configs: [{ host: 'tcp://docker.example:2376', role: 'tasks' }],
    }] });
    const database = await TimeSeriesDatabase.open({ directory: join(directory, 'storage') });
    const manager = new ScrapeManager(config, database, directory);
    try {
      await manager.validate();
    } finally {
      await manager.stop();
      await database.close();
      if (previousGoogleCredentials === undefined) {delete process.env.GOOGLE_APPLICATION_CREDENTIALS;}
      else {process.env.GOOGLE_APPLICATION_CREDENTIALS = previousGoogleCredentials;}
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('retries startup and restores the prior configuration after a failed reload', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-reload-failure-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const original = parsePrometheusConfig({ scrape_configs: [{ job_name: 'original' }] });
    let failure: string | undefined = 'initial startup failure';
    const manager = new ScrapeManager(original, database, directory, {
      onDiscoveredGroups: async () => {
        if (failure !== undefined) {
          const message = failure;
          failure = undefined;
          throw new Error(message);
        }
      },
    });
    try {
      await expect(manager.start()).rejects.toThrow('initial startup failure');
      await manager.start();
      await manager.start();

      failure = 'replacement startup failure';
      await expect(manager.reload(parsePrometheusConfig({ scrape_configs: [{ job_name: 'replacement' }] })))
        .rejects.toThrow('replacement startup failure');
      expect(manager.getScrapeConfig('original')).toMatchObject({ jobName: 'original' });
      expect(manager.getScrapeConfig('replacement')).toBeUndefined();
    } finally {
      await manager.stop();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('rejects lifecycle calls made from onDiscoveredGroups', async () => {
    const directory = await mkdtemp(join(
      tmpdir(),
      'prometheus-ts-scrape-callback-',
    ));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({
      scrape_configs: [{ job_name: 'callback' }],
    });
    const message = 'Cannot call scrape manager lifecycle methods'
      + ' from onDiscoveredGroups';
    const manager = new ScrapeManager(config, database, directory, {
      onDiscoveredGroups: async () => {
        await expect(manager.start()).rejects.toThrow(message);
        await expect(manager.stop()).rejects.toThrow(message);
        await expect(manager.reload(config)).rejects.toThrow(message);
      },
    });

    try {
      await manager.start();
    } finally {
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('returns cleanly when startup is cancelled during its initial refresh', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-start-cancel-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const manager = new ScrapeManager(parsePrometheusConfig({}), database, directory);
    const internals = manager as unknown as {
      controller: AbortController | undefined;
      enqueueRefresh(operation: () => Promise<void>): Promise<void>;
    };
    const enqueueRefresh = vi.spyOn(internals, 'enqueueRefresh').mockImplementation(async () => {
      internals.controller?.abort();
    });
    try {
      await manager.start();
      expect(internals.controller?.signal.aborted).toBe(true);
    } finally {
      enqueueRefresh.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('reports DNS, HTTP, and Consul discovery refresh failures unless stopped', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-refresh-failures-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ scrape_configs: [{ job_name: 'refresh-errors' }] });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      refreshDnsConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      refreshHttpConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      refreshConsulConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
    };
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const job = config.scrapeConfigs[0]!;
    const makeFailingConfig = (error: unknown) => new Proxy({}, { get: () => { throw error; } });
    try {
      await internals.refreshDnsConfig(job, makeFailingConfig('dns config failure'), 0, new AbortController().signal);
      await internals.refreshDnsConfig(job, makeFailingConfig(new Error('dns error failure')), 1, new AbortController().signal);
      await internals.refreshHttpConfig(job, makeFailingConfig(new Error('http config failure')), 0, new AbortController().signal);
      await internals.refreshHttpConfig(job, makeFailingConfig('http config string failure'), 1, new AbortController().signal);
      await internals.refreshConsulConfig(job, makeFailingConfig(new Error('consul config failure')), 0, new AbortController().signal);
      await internals.refreshConsulConfig(job, makeFailingConfig('consul config string failure'), 1, new AbortController().signal);
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('DNS SD refresh failed for refresh-errors: dns config failure'));
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('DNS SD refresh failed for refresh-errors: dns error failure'));
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('HTTP SD refresh failed for refresh-errors: http config failure'));
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('HTTP SD refresh failed for refresh-errors: http config string failure'));
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('Consul SD refresh failed for refresh-errors: consul config failure'));
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('Consul SD refresh failed for refresh-errors: consul config string failure'));

      const callCount = stderrWrite.mock.calls.length;
      const stopped = new AbortController();
      stopped.abort();
      await internals.refreshDnsConfig(job, makeFailingConfig('stopped'), 0, stopped.signal);
      await internals.refreshHttpConfig(job, makeFailingConfig('stopped'), 0, stopped.signal);
      await internals.refreshConsulConfig(job, makeFailingConfig('stopped'), 0, stopped.signal);
      expect(stderrWrite).toHaveBeenCalledTimes(callCount);
    } finally {
      stderrWrite.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('closes unused scrape clients and logs unexpected worker failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-worker-failures-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'worker-errors',
      scrape_interval: '1h',
      static_configs: [{ targets: ['127.0.0.1:1', '127.0.0.1:2'] }],
    }] });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      targets: Map<string, object>;
      targetWorkers: Map<string, { promise: Promise<void>; controller: AbortController }>;
      scrapeHttpClients: Map<string, { close(): Promise<void> }>;
      addTarget(target: unknown): void;
      scrapeFailureLogPaths(config: unknown): readonly string[];
      scrapeFailureLogPath(job: unknown): string | undefined;
      scrapeHttpClient(job: unknown, socketPath?: string): { close(): Promise<void> };
      retainScrapeHttpClients(): Promise<void>;
      runTarget(target: object, signal: AbortSignal): Promise<void>;
      startTarget(target: object, signal: AbortSignal): void;
    };
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const unusedJob = { ...config.scrapeConfigs[0]!, jobName: 'unused-client' };
    try {
      const unusedClient = internals.scrapeHttpClient(unusedJob);
      expect(internals.scrapeHttpClient(unusedJob)).toBe(unusedClient);
      const socketClient = internals.scrapeHttpClient(unusedJob, '/var/run/prometheus/metrics.sock');
      expect(internals.scrapeHttpClient(unusedJob, '/var/run/prometheus/metrics.sock')).toBe(socketClient);
      expect(internals.scrapeFailureLogPaths({ ...config, scrapeFailureLogFile: 'global.log' }))
        .toContain(join(directory, 'global.log'));
      expect(internals.scrapeFailureLogPath({ ...config.scrapeConfigs[0]!, scrapeFailureLogFile: 'job.log' }))
        .toBe(join(directory, 'job.log'));
      expect(await manager.getMetrics()).toBeDefined();
      await internals.retainScrapeHttpClients();
      expect(internals.scrapeHttpClients.size).toBe(0);

      const initialTargets = [...internals.targets.values()];
      const targetWithoutInstance = { ...(initialTargets[0] as Record<string, unknown>), id: 'without-instance', labels: [] };
      internals.addTarget(targetWithoutInstance);
      expect(manager.getTargets().some(({ instance }) => instance === (initialTargets[0] as { address: string }).address)).toBe(true);

      const runTarget = vi.spyOn(internals, 'runTarget')
        .mockRejectedValueOnce(new Error('unexpected worker error'))
        .mockRejectedValueOnce('unexpected worker value');
      const signal = new AbortController().signal;
      for (const target of initialTargets) {internals.startTarget(target, signal);}
      await Promise.all([...internals.targetWorkers.values()].map(({ promise }) => promise));
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('unexpected worker error'));
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('unexpected worker value'));
      expect(internals.targetWorkers.size).toBe(0);
      runTarget.mockRestore();

      let completeWorker!: () => void;
      const pendingWorker = new Promise<void>((resolve) => { completeWorker = resolve; });
      const pendingRunTarget = vi.spyOn(internals, 'runTarget').mockImplementation(() => pendingWorker);
      const target = initialTargets[0] as Record<string, unknown>;
      const targetId = target.id as string;
      internals.startTarget(target, signal);
      const originalWorker = internals.targetWorkers.get(targetId)!;
      const replacementWorker = { promise: Promise.resolve(), controller: new AbortController() };
      internals.targetWorkers.set(targetId, replacementWorker);
      completeWorker();
      await originalWorker.promise;
      expect(internals.targetWorkers.get(targetId)).toBe(replacementWorker);
      internals.targetWorkers.delete(targetId);
      pendingRunTarget.mockRestore();
    } finally {
      stderrWrite.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('covers stopped refreshes, sparse file configs, and discovery cleanup races', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-branch-edges-'));
    const targetsFile = join(directory, 'targets.json');
    await writeFile(targetsFile, '[]');
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'branch-edges',
      file_sd_configs: [{ files: [targetsFile] }],
      dns_sd_configs: [{ names: ['localhost'], type: 'A', port: 9090 }],
      http_sd_configs: [{ url: 'http://127.0.0.1:1/targets' }],
      consul_sd_configs: [{ server: 'consul.example:8500' }],
    }] });
    const database = await TimeSeriesDatabase.open({ directory: join(directory, 'storage') });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      config: typeof config;
      controller: AbortController | undefined;
      enqueueRefresh(operation: () => Promise<void>): Promise<void>;
      refreshAllFileConfigs(): Promise<void>;
      refreshFileConfig(job: unknown, fileConfig: unknown, index: number): Promise<void>;
      refreshDnsConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      retainDroppedTargets(targets: readonly { jobName: string }[]): void;
      removeTarget(id: string): Promise<void>;
      runHttpDiscoveryLoop(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      runConsulDiscoveryLoop(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      refreshHttpConfig(job: unknown, config: unknown, index: number, signal: AbortSignal, client?: unknown): Promise<void>;
      refreshConsulConfig(job: unknown, config: unknown, index: number, signal: AbortSignal, client?: unknown): Promise<void>;
      httpDiscoveryClients: Map<string, object>;
      consulDiscoveryClients: Map<string, object>;
    };
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const operation = vi.fn(async () => undefined);
      const abortedManager = new AbortController();
      abortedManager.abort();
      internals.controller = abortedManager;
      await internals.enqueueRefresh(operation);
      expect(operation).not.toHaveBeenCalled();

      const sparseFileConfigs: never[] = [];
      sparseFileConfigs.length = 1;
      internals.config = {
        ...config,
        scrapeConfigs: [{ ...config.scrapeConfigs[0]!, fileSdConfigs: sparseFileConfigs }],
      } as typeof config;
      await internals.refreshAllFileConfigs();
      internals.config = config;

      internals.retainDroppedTargets([{ jobName: 'missing-job' }]);
      expect(manager.getDroppedTargets()).toHaveLength(1);
      await internals.removeTarget('missing-target');

      const fileRead = vi.spyOn(fileDiscovery, 'readFileTargetGroups').mockRejectedValue('string file read failure');
      await internals.refreshFileConfig(config.scrapeConfigs[0]!, config.scrapeConfigs[0]!.fileSdConfigs[0]!, 0);
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('file_sd refresh failed for'));
      fileRead.mockRestore();

      const stopped = new AbortController();
      stopped.abort();
      const resolveDns = vi.spyOn(dnsDiscovery, 'resolveDnsTargetGroups').mockResolvedValue([]);
      const readHttp = vi.spyOn(httpDiscovery, 'readHttpTargetGroups').mockResolvedValue([]);
      const readConsul = vi.spyOn(consulDiscovery, 'readConsulTargetGroups').mockResolvedValue([]);
      await internals.refreshDnsConfig(config.scrapeConfigs[0]!, config.scrapeConfigs[0]!.dnsSdConfigs[0]!, 0, stopped.signal);
      await internals.refreshHttpConfig(config.scrapeConfigs[0]!, config.scrapeConfigs[0]!.httpSdConfigs[0]!, 0, stopped.signal);
      await internals.refreshConsulConfig(config.scrapeConfigs[0]!, config.scrapeConfigs[0]!.consulSdConfigs[0]!, 0, stopped.signal);
      expect(resolveDns).toHaveBeenCalledOnce();
      expect(readHttp).toHaveBeenCalledOnce();
      expect(readConsul).toHaveBeenCalledOnce();
      resolveDns.mockRestore();
      readHttp.mockRestore();
      readConsul.mockRestore();

      const key = JSON.stringify(['branch-edges', 0]);
      const newerHttpClient = {};
      const httpController = new AbortController();
      const refreshHttp = vi.spyOn(internals, 'refreshHttpConfig').mockImplementation(async () => {
        internals.httpDiscoveryClients.set(key, newerHttpClient);
        httpController.abort();
      });
      await internals.runHttpDiscoveryLoop(config.scrapeConfigs[0]!, config.scrapeConfigs[0]!.httpSdConfigs[0]!, 0, httpController.signal);
      expect(internals.httpDiscoveryClients.get(key)).toBe(newerHttpClient);
      internals.httpDiscoveryClients.delete(key);
      refreshHttp.mockRestore();

      const newerConsulClient = {};
      const consulController = new AbortController();
      const refreshConsul = vi.spyOn(internals, 'refreshConsulConfig').mockImplementation(async () => {
        internals.consulDiscoveryClients.set(key, newerConsulClient);
        consulController.abort();
      });
      await internals.runConsulDiscoveryLoop(config.scrapeConfigs[0]!, config.scrapeConfigs[0]!.consulSdConfigs[0]!, 0, consulController.signal);
      expect(internals.consulDiscoveryClients.get(key)).toBe(newerConsulClient);
      internals.consulDiscoveryClients.delete(key);
      refreshConsul.mockRestore();
    } finally {
      stderrWrite.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('scrapes protobuf from non-Buffer chunks and uses the address when instance is absent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-protobuf-stream-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'protobuf-stream',
      scrape_interval: '1s',
      scrape_protocols: ['PrometheusProto'],
      static_configs: [{ targets: ['127.0.0.1:9090'] }],
    }] });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      targets: Map<string, Record<string, unknown>>;
      runTarget(target: Record<string, unknown>, signal: AbortSignal): Promise<void>;
    };
    const target = internals.targets.values().next().value!;
    const targetWithoutInstance = {
      ...target,
      labels: (target.labels as Array<{ name: string; value: string }>).filter(({ name }) => name !== 'instance'),
    };
    const body = protobufGaugeScrape('protobuf_stream_metric', 4.5);
    const nativeIsBuffer = Buffer.isBuffer.bind(Buffer);
    let forcedNonBufferPath = false;
    const bufferCheck = vi.spyOn(Buffer, 'isBuffer').mockImplementation((chunk) => {
      if (!forcedNonBufferPath && nativeIsBuffer(chunk) && (chunk as Uint8Array).byteLength === body.byteLength
        && body.every((byte, index) => (chunk as Uint8Array)[index] === byte)) {
        forcedNonBufferPath = true;
        return false;
      }
      return nativeIsBuffer(chunk);
    });
    const requestRaw = vi.spyOn(HttpClient.prototype, 'requestRaw').mockResolvedValue({
      statusCode: 200,
      statusText: 'OK',
      headers: new Headers({
        'content-type': 'application/vnd.google.protobuf;proto=io.prometheus.client.MetricFamily;encoding=delimited',
      }),
      body: Readable.from([new Uint8Array(body)]),
    } as never);
    const controller = new AbortController();
    try {
      const iteration = internals.runTarget(targetWithoutInstance, controller.signal);
      const deadline = Date.now() + 2_000;
      while (manager.getTargets()[0]?.lastScrape === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(manager.getTargets()[0]).toMatchObject({ health: 'up', instance: target.address });
      expect(forcedNonBufferPath).toBe(true);
      expect(database.selectSeries([{ name: '__name__', operator: '=', value: 'protobuf_stream_metric' }])).toHaveLength(1);
      controller.abort();
      await iteration;
    } finally {
      bufferCheck.mockRestore();
      requestRaw.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('restores the previous scrape config when a running reload fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-reload-failure-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ scrape_configs: [{ job_name: 'reload-previous' }] });
    const replacement = parsePrometheusConfig({ scrape_configs: [{ job_name: 'reload-replacement' }] });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      replaceConfig(config: typeof config): Promise<void>;
    };
    try {
      await manager.start();
      const runningReload = vi.spyOn(internals, 'replaceConfig').mockRejectedValueOnce(new Error('replacement failed'));
      await expect(manager.reload(replacement)).rejects.toThrow('replacement failed');
      expect(manager.getScrapeConfig('reload-previous')).toMatchObject({ jobName: 'reload-previous' });
      expect(manager.getScrapeConfig('reload-replacement')).toBeUndefined();
      runningReload.mockRestore();

      await manager.stop();
      const stoppedReload = vi.spyOn(internals, 'replaceConfig').mockRejectedValueOnce(new Error('stopped replacement failed'));
      await expect(manager.reload(replacement)).rejects.toThrow('stopped replacement failed');
      expect(manager.getScrapeConfig('reload-previous')).toMatchObject({ jobName: 'reload-previous' });
      expect(manager.getScrapeConfig('reload-replacement')).toBeUndefined();
      stoppedReload.mockRestore();
    } finally {
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('preserves target labels for malformed exporter values and records primitive scrape errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-label-fallback-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'malformed-merge',
      scrape_interval: '40ms',
      scrape_timeout: '20ms',
      static_configs: [{ targets: ['127.0.0.1:9090'] }],
    }] });
    const manager = new ScrapeManager(config, database, directory, { enableMetadataRelabeling: true });
    const internals = manager as unknown as {
      targets: Map<string, Record<string, unknown>>;
      runTarget(target: Record<string, unknown>, signal: AbortSignal): Promise<void>;
    };
    const parsed = {
      samples: [{
        labels: [
          { name: '__name__', value: 'malformed_merge_metric' },
          { name: 'job', value: undefined as unknown as string },
        ],
        timestamp: Date.now(),
        value: 1,
      }, {
        labels: [{ name: 'job', value: 'missing-name' }],
        timestamp: Date.now(),
        value: 2,
      }],
      exemplars: [],
      metadata: [],
      explicitTimestampSeries: [],
    };
    const parseText = vi.spyOn(prometheusText, 'parsePrometheusTextWithMetadataAsync').mockResolvedValue(parsed as never);
    const requestRaw = vi.spyOn(HttpClient.prototype, 'requestRaw').mockResolvedValue({
      statusCode: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/plain; version=0.0.4' }),
      body: Readable.from([Buffer.from('ignored 1\n')]),
    } as never);
    const target = internals.targets.values().next().value!;
    const controller = new AbortController();
    try {
      const iteration = internals.runTarget(target, controller.signal);
      const deadline = Date.now() + 2_000;
      while (manager.getTargets()[0]?.lastScrape === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(manager.getTargets()[0]?.health).toBe('up');
      const merged = database.selectSeries([{ name: '__name__', operator: '=', value: 'malformed_merge_metric' }])[0];
      expect(merged?.labels).toContainEqual({ name: 'job', value: 'malformed-merge' });
      expect(merged?.labels.some(({ name }) => name === 'exported_job')).toBe(false);
      expect(database.selectSeries([{ name: '__name__', operator: '=', value: '' }])).toHaveLength(0);

      requestRaw.mockRejectedValueOnce('primitive scrape failure');
      const failureDeadline = Date.now() + 2_000;
      while (manager.getTargets()[0]?.lastError !== 'primitive scrape failure' && Date.now() < failureDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(manager.getTargets()[0]).toMatchObject({ health: 'down', lastError: 'primitive scrape failure' });
      controller.abort();
      await iteration;
    } finally {
      parseText.mockRestore();
      requestRaw.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('adds metric type and unit labels when metadata relabeling is disabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-type-labels-'));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; escaping=allow-utf-8' });
      response.end('# HELP duration_seconds Request duration\n# TYPE duration_seconds gauge\n# UNIT duration_seconds seconds\nduration_seconds 3\n# EOF\n');
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({
      global: { scrape_timeout: '5s' }, scrape_configs: [{
      job_name: 'type-labels-only',
      scrape_interval: '6s',
      scrape_protocols: ['OpenMetricsText1.0.0'],
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] });
    const manager = new ScrapeManager(config, database, directory, { enableTypeAndUnitLabels: true });
    try {
      await manager.start();
      await vi.waitFor(() => {
        expect(manager.getTargets()[0]).toMatchObject({
          health: 'up', lastError: undefined,
        });
      }, { timeout: 15_000, interval: 20 });
      expect(database.selectSeries([{ name: '__name__', operator: '=', value: 'duration_seconds' }])[0]?.labels)
        .toEqual(expect.arrayContaining([
          { name: '__type__', value: 'gauge' },
          { name: '__unit__', value: 'seconds' },
        ]));
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('skips stale append when only explicitly timestamped series remain', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-no-stale-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'explicit-only',
      honor_timestamps: true,
      scrape_interval: '1h',
      static_configs: [{ targets: ['127.0.0.1:9090'] }],
    }] });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      targets: Map<string, { id: string }>;
      previousSamples: Map<string, Map<string, { labels: readonly { name: string; value: string }[]; timestamp: number; value: number }>>;
      explicitTimestampSeriesByTarget: Map<string, Set<string>>;
      removeTarget(id: string): Promise<void>;
    };
    const target = internals.targets.values().next().value!;
    const append = vi.spyOn(database, 'append');
    try {
      internals.previousSamples.set(target.id, new Map([['explicit-fingerprint', {
        labels: [{ name: '__name__', value: 'explicit_only_metric' }], timestamp: 1, value: 1,
      }]]));
      internals.explicitTimestampSeriesByTarget.set(target.id, new Set(['explicit-fingerprint']));
      await internals.removeTarget(target.id);
      expect(append).not.toHaveBeenCalled();
    } finally {
      append.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('cancels file, DNS, HTTP, and Kubernetes discovery loops safely', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-loop-cancel-'));
    const targetsFile = join(directory, 'targets.json');
    await writeFile(targetsFile, '{');
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'loop-cancel',
      file_sd_configs: [{ files: [targetsFile], refresh_interval: '1ms' }],
      dns_sd_configs: [{ names: ['localhost'], type: 'A', port: 9090, refresh_interval: '1h' }],
      http_sd_configs: [{ url: 'http://127.0.0.1:1/targets', refresh_interval: '1h' }],
      kubernetes_sd_configs: [{ role: 'pod', api_server: 'http://127.0.0.1:1' }],
    }] });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      controller: AbortController | undefined;
      discoveredFileGroups(): readonly unknown[];
      refreshFileConfig(job: unknown, fileConfig: unknown, index: number): Promise<void>;
      refreshDnsConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      refreshHttpConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      runDiscoveryLoop(job: unknown, fileConfig: { refreshIntervalMs: number }, index: number, signal: AbortSignal): Promise<void>;
      runDnsDiscoveryLoop(job: unknown, config: { refreshIntervalMs: number }, index: number, signal: AbortSignal): Promise<void>;
      runHttpDiscoveryLoop(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      runKubernetesDiscovery(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      enqueueRefresh(operation: () => Promise<void>): Promise<void>;
    };
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const job = config.scrapeConfigs[0]!;
    const fileConfig = job.fileSdConfigs[0]!;
    const dnsConfig = job.dnsSdConfigs[0]!;
    const httpConfig = job.httpSdConfigs[0]!;
    const kubernetesConfig = job.kubernetesSdConfigs[0]!;
    try {
      expect(internals.discoveredFileGroups()).toEqual([]);
      await internals.refreshFileConfig(job, fileConfig, 0);
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('file_sd refresh failed for'));

      const stopBeforeRefresh = new AbortController();
      const earlyLoop = internals.runDiscoveryLoop(job, fileConfig, 0, stopBeforeRefresh.signal);
      setTimeout(() => stopBeforeRefresh.abort(), 0);
      await earlyLoop;

      const fileController = new AbortController();
      internals.controller = fileController;
      const enqueueRefresh = vi.spyOn(internals, 'enqueueRefresh').mockImplementation(async (operation) => {
        await operation();
        fileController.abort();
        throw new Error('file refresh queue failed');
      });
      await internals.runDiscoveryLoop(job, fileConfig, 0, fileController.signal);
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('file_sd refresh failed for loop-cancel: file refresh queue failed'));
      enqueueRefresh.mockRestore();

      const stringFileController = new AbortController();
      internals.controller = stringFileController;
      const stringEnqueueRefresh = vi.spyOn(internals, 'enqueueRefresh').mockImplementation(async (operation) => {
        await operation();
        stringFileController.abort();
        throw 'string file refresh failure';
      });
      await internals.runDiscoveryLoop(job, fileConfig, 0, stringFileController.signal);
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('file_sd refresh failed for loop-cancel: string file refresh failure'));
      stringEnqueueRefresh.mockRestore();

      const dnsController = new AbortController();
      const refreshDns = vi.spyOn(internals, 'refreshDnsConfig').mockImplementation(async () => {
        dnsController.abort();
      });
      await internals.runDnsDiscoveryLoop(job, dnsConfig, 0, dnsController.signal);
      expect(dnsController.signal.aborted).toBe(true);
      refreshDns.mockRestore();

      const httpController = new AbortController();
      const refreshHttp = vi.spyOn(internals, 'refreshHttpConfig').mockImplementation(async () => {
        httpController.abort();
      });
      await internals.runHttpDiscoveryLoop(job, httpConfig, 0, httpController.signal);
      expect(httpController.signal.aborted).toBe(true);
      refreshHttp.mockRestore();

      const discovery = { run: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
      const createDiscovery = vi.spyOn(KubernetesDiscovery, 'create').mockResolvedValue(discovery as never);
      const kubernetesStopped = new AbortController();
      kubernetesStopped.abort();
      await internals.runKubernetesDiscovery(job, kubernetesConfig, 0, kubernetesStopped.signal);
      expect(discovery.close).toHaveBeenCalledOnce();
      createDiscovery.mockRejectedValueOnce(new Error('kubernetes create failed'));
      await internals.runKubernetesDiscovery(job, kubernetesConfig, 0, new AbortController().signal);
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('Kubernetes SD loop-cancel/pod stopped: kubernetes create failed'));
      createDiscovery.mockRejectedValueOnce('kubernetes stopped');
      await internals.runKubernetesDiscovery(job, kubernetesConfig, 0, new AbortController().signal);
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining('Kubernetes SD loop-cancel/pod stopped: kubernetes stopped'));
      const callCount = stderrWrite.mock.calls.length;
      createDiscovery.mockRejectedValueOnce(new Error('cancelled Kubernetes create'));
      await internals.runKubernetesDiscovery(job, kubernetesConfig, 0, kubernetesStopped.signal);
      expect(stderrWrite).toHaveBeenCalledTimes(callCount);
      createDiscovery.mockRestore();
    } finally {
      stderrWrite.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('retries, refreshes, and closes cloud discovery loops', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-provider-loops-'));
    const config = parsePrometheusConfig({ scrape_configs: [{ job_name: 'provider-loop-tests' }] });
    const database = await TimeSeriesDatabase.open({ directory: join(directory, 'storage') });
    const manager = new ScrapeManager(config, database, directory);
    const job = config.scrapeConfigs[0]!;
    const discoveryConfig = new Proxy({
      refreshIntervalMs: 0,
      httpConfig: {},
      server: 'http://127.0.0.1',
      url: 'http://127.0.0.1',
      endpoint: 'https://127.0.0.1',
      apiUrl: 'https://127.0.0.1',
      environment: 'AzurePublicCloud',
      authenticationMethod: 'ManagedIdentity',
      role: 'instance',
      port: 9090,
      filters: [],
      nameFilter: [],
      tagsFilter: [],
      clusters: [],
      availability: 'public',
      zone: 'fr-par-1',
      region: 'eu-west',
      project: 'project',
      projectId: 'project',
      subscriptionId: 'subscription',
      clientId: 'client',
      clientSecret: 'secret',
      username: 'user',
      password: 'secret',
      query: 'nodes',
      auth: 'api_key',
      credentialsFilePath: '/tmp/credentials.json',
      keyFile: '/tmp/key.pem',
      apiKey: 'key',
      applicationKey: 'key',
      applicationSecret: 'secret',
      consumerKey: 'key',
      accessKey: 'access',
      secretKey: 'secret',
    }, {
      get(target, property: string | symbol) {
        if (property in target) {return target[property as keyof typeof target];}
        if (typeof property === 'string'
          && /filter|labels|tags|clusters|groups|services|paths|servers|zones|regions|networks|compartments/iu.test(property)) {return [];}
        return '';
      },
    });
    const providers = [
      { name: 'Ec2', Discovery: Ec2Discovery },
      { name: 'Ecs', Discovery: EcsDiscovery },
      { name: 'Lightsail', Discovery: LightsailDiscovery },
      { name: 'Elasticache', Discovery: ElasticacheDiscovery },
      { name: 'Msk', Discovery: MskDiscovery },
      { name: 'Mq', Discovery: MqDiscovery },
      { name: 'Rds', Discovery: RdsDiscovery },
      { name: 'DigitalOcean', Discovery: DigitalOceanDiscovery },
      { name: 'Gce', Discovery: GceDiscovery },
      { name: 'Azure', Discovery: AzureDiscovery },
      { name: 'Hetzner', Discovery: HetznerDiscovery },
      { name: 'Ionos', Discovery: IonosDiscovery },
      { name: 'Vultr', Discovery: VultrDiscovery },
      { name: 'Linode', Discovery: LinodeDiscovery },
      { name: 'Scaleway', Discovery: ScalewayDiscovery },
      { name: 'Nomad', Discovery: NomadDiscovery },
      { name: 'Eureka', Discovery: EurekaDiscovery },
      { name: 'Marathon', Discovery: MarathonDiscovery },
      { name: 'OpenStack', Discovery: OpenStackDiscovery },
      { name: 'PuppetDb', Discovery: PuppetDbDiscovery },
      { name: 'Uyuni', Discovery: UyuniDiscovery },
      { name: 'OvhCloud', Discovery: OvhCloudDiscovery },
      { name: 'Outscale', Discovery: OutscaleDiscovery },
      { name: 'Triton', Discovery: TritonDiscovery },
      { name: 'Stackit', Discovery: StackitDiscovery },
      { name: 'Kuma', Discovery: KumaDiscovery },
      { name: 'Oci', Discovery: OciDiscovery },
    ] as const;
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    (manager as any).reconcileTargets = vi.fn(async () => undefined);
    const installDiscovery = (Discovery: any, read: any, close: any): (() => void) => {
      if (typeof Discovery.create === 'function') {
        const create = vi.spyOn(Discovery, 'create').mockResolvedValue({ read, close });
        return () => create.mockRestore();
      }
      const readMethod = vi.spyOn(Discovery.prototype, 'read').mockImplementation(read);
      const closeMethod = typeof Discovery.prototype.close === 'function'
        ? vi.spyOn(Discovery.prototype, 'close').mockImplementation(close)
        : undefined;
      return () => {
        readMethod.mockRestore();
        closeMethod?.mockRestore();
      };
    };

    try {
      for (const provider of providers) {
        const hasClose = typeof provider.Discovery.create === 'function'
          || typeof provider.Discovery.prototype.close === 'function';
        const method = (manager as any)[`run${provider.name}DiscoveryLoop`];
        const controller = new AbortController();
        const read = vi.fn()
          .mockRejectedValueOnce(new Error('temporary refresh failure'))
          .mockRejectedValueOnce('temporary refresh failure')
          .mockResolvedValueOnce([])
          .mockImplementationOnce(async () => {
            controller.abort();
            return [];
          });
        const close = vi.fn(async () => undefined);
        const restore = installDiscovery(provider.Discovery, read, close);
        (manager as any).enqueueRefresh = async (work: () => Promise<void>) => await work();
        try {
          await method.call(manager, job, discoveryConfig, 0, controller.signal);
          expect(read, provider.name).toHaveBeenCalledTimes(4);
          if (hasClose) {expect(close, provider.name).toHaveBeenCalledOnce();}
        } finally {
          restore();
        }

        const abortingController = new AbortController();
        const abortingRead = vi.fn(async () => {
          abortingController.abort();
          throw new Error('cancelled refresh');
        });
        const abortingClose = vi.fn(async () => undefined);
        const restoreAborting = installDiscovery(provider.Discovery, abortingRead, abortingClose);
        try {
          await method.call(manager, job, discoveryConfig, 0, abortingController.signal);
          expect(abortingRead, provider.name).toHaveBeenCalledOnce();
          if (hasClose) {expect(abortingClose, provider.name).toHaveBeenCalledOnce();}
        } finally {
          restoreAborting();
        }

        const callbackController = new AbortController();
        const callbackRead = vi.fn(async () => []);
        const callbackClose = vi.fn(async () => undefined);
        const restoreCallback = installDiscovery(provider.Discovery, callbackRead, callbackClose);
        (manager as any).enqueueRefresh = async (work: () => Promise<void>) => {
          callbackController.abort();
          await work();
        };
        try {
          await method.call(manager, job, discoveryConfig, 0, callbackController.signal);
          expect(callbackRead, provider.name).toHaveBeenCalledOnce();
          if (hasClose) {expect(callbackClose, provider.name).toHaveBeenCalledOnce();}
        } finally {
          restoreCallback();
        }
      }
    } finally {
      stderrWrite.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('refreshes and closes ZooKeeper and Docker discovery loops', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-native-discovery-loops-'));
    const config = parsePrometheusConfig({ scrape_configs: [{ job_name: 'native-discovery-loops' }] });
    const database = await TimeSeriesDatabase.open({ directory: join(directory, 'storage') });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as Record<string, any>;
    const job = config.scrapeConfigs[0]!;
    const discoveryConfig = new Proxy({
      refreshIntervalMs: 1_000,
      apiUrl: 'http://127.0.0.1:1/',
      httpConfig: {},
      socketPath: undefined,
      filters: [],
      paths: [],
      servers: [],
      port: 9090,
    }, {
      get(target, property: string | symbol) {
        if (property in target) {return target[property as keyof typeof target];}
        if (typeof property === 'string' && /filter|paths|servers/iu.test(property)) {return [];}
        return '';
      },
    });
    const groups = [{ targets: ['127.0.0.1:9090'], labels: { source: 'loop' } }];
    const providers = [
      { name: 'Nerve', method: 'runNerveDiscoveryLoop', Discovery: NerveDiscovery, kind: 'watch' },
      { name: 'Serverset', method: 'runServersetDiscoveryLoop', Discovery: ServersetDiscovery, kind: 'watch' },
      { name: 'Docker', method: 'runDockerDiscoveryLoop', Discovery: DockerDiscovery, kind: 'read' },
      { name: 'DockerSwarm', method: 'runDockerSwarmDiscoveryLoop', Discovery: DockerSwarmDiscovery, kind: 'read' },
    ] as const;
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    internals.enqueueRefresh = async (work: () => Promise<void>) => await work();
    internals.reconcileTargets = vi.fn(async () => undefined);
    try {
      for (const provider of providers) {
        for (const outcome of ['refresh', 'failure'] as const) {
          const controller = new AbortController();
          const operation = provider.kind === 'watch' ? 'watch' : 'read';
          const method = vi.spyOn(provider.Discovery.prototype, operation);
          if (provider.kind === 'watch' && outcome === 'refresh') {
            method.mockImplementation(async (_signal: AbortSignal, onGroups: (groups: typeof groups) => void | Promise<void>) => {
              await onGroups(groups);
            });
          } else if (outcome === 'refresh') {
            method.mockResolvedValue(groups);
          } else if (provider.kind === 'watch') {
            method.mockRejectedValue(new Error('temporary watch failure'));
          } else {
            method.mockRejectedValue(new Error('temporary read failure'));
          }
          const close = vi.spyOn(provider.Discovery.prototype, 'close').mockResolvedValue(undefined);
          const abortTimer = setTimeout(() => controller.abort(), 10);
          try {
            await internals[provider.method](job, discoveryConfig, 0, controller.signal);
            expect(method).toHaveBeenCalledOnce();
            expect(close).toHaveBeenCalledOnce();
          } finally {
            clearTimeout(abortTimer);
            method.mockRestore();
            close.mockRestore();
          }
        }
      }

      const zooKeeperController = new AbortController();
      const zooKeeperWatch = vi.spyOn(NerveDiscovery.prototype, 'watch').mockImplementation(async (_signal, onGroups) => {
        zooKeeperController.abort();
        await onGroups(groups);
      });
      const zooKeeperClose = vi.spyOn(NerveDiscovery.prototype, 'close').mockResolvedValue(undefined);
      await internals.runNerveDiscoveryLoop(job, discoveryConfig, 1, zooKeeperController.signal);
      expect(zooKeeperWatch).toHaveBeenCalledOnce();
      expect(zooKeeperClose).toHaveBeenCalledOnce();
      zooKeeperWatch.mockRestore();
      zooKeeperClose.mockRestore();

      const callbackController = new AbortController();
      const callbackWatch = vi.spyOn(NerveDiscovery.prototype, 'watch').mockImplementation(async (_signal, onGroups) => {
        await onGroups(groups);
      });
      const callbackClose = vi.spyOn(NerveDiscovery.prototype, 'close').mockResolvedValue(undefined);
      internals.enqueueRefresh = async (work: () => Promise<void>) => {
        callbackController.abort();
        await work();
      };
      await internals.runNerveDiscoveryLoop(job, discoveryConfig, 3, callbackController.signal);
      expect(callbackWatch).toHaveBeenCalledOnce();
      expect(callbackClose).toHaveBeenCalledOnce();
      callbackWatch.mockRestore();
      callbackClose.mockRestore();

      const abortedWatchController = new AbortController();
      const abortedWatch = vi.spyOn(NerveDiscovery.prototype, 'watch').mockImplementation(async () => {
        abortedWatchController.abort();
        throw new Error('cancelled watch');
      });
      const abortedWatchClose = vi.spyOn(NerveDiscovery.prototype, 'close').mockResolvedValue(undefined);
      await internals.runNerveDiscoveryLoop(job, discoveryConfig, 4, abortedWatchController.signal);
      expect(abortedWatchClose).toHaveBeenCalledOnce();
      abortedWatch.mockRestore();
      abortedWatchClose.mockRestore();

      const stringWatchController = new AbortController();
      const stringWatch = vi.spyOn(NerveDiscovery.prototype, 'watch').mockRejectedValue('string watch failure');
      const stringWatchClose = vi.spyOn(NerveDiscovery.prototype, 'close').mockImplementation(async () => {
        stringWatchController.abort();
      });
      await internals.runNerveDiscoveryLoop(job, discoveryConfig, 5, stringWatchController.signal);
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining(
        'Nerve SD watch failed for native-discovery-loops: string watch failure',
      ));
      stringWatch.mockRestore();
      stringWatchClose.mockRestore();

      for (const provider of providers.filter(({ kind }) => kind === 'read')) {
        const controller = new AbortController();
        const read = vi.spyOn(provider.Discovery.prototype, 'read').mockImplementation(async () => {
          controller.abort();
          return groups;
        });
        const close = vi.spyOn(provider.Discovery.prototype, 'close').mockResolvedValue(undefined);
        await internals[provider.method](job, discoveryConfig, 1, controller.signal);
        expect(read).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        read.mockRestore();
        close.mockRestore();

        const callbackController = new AbortController();
        const callbackRead = vi.spyOn(provider.Discovery.prototype, 'read').mockResolvedValue(groups);
        const callbackClose = vi.spyOn(provider.Discovery.prototype, 'close').mockResolvedValue(undefined);
        internals.enqueueRefresh = async (work: () => Promise<void>) => {
          callbackController.abort();
          await work();
        };
        await internals[provider.method](job, discoveryConfig, 2, callbackController.signal);
        expect(callbackRead).toHaveBeenCalledOnce();
        expect(callbackClose).toHaveBeenCalledOnce();
        callbackRead.mockRestore();
        callbackClose.mockRestore();
      }

      for (const provider of providers.filter(({ kind }) => kind === 'read')) {
        const abortedController = new AbortController();
        const abortedRead = vi.spyOn(provider.Discovery.prototype, 'read').mockImplementation(async () => {
          abortedController.abort();
          throw new Error('cancelled discovery read');
        });
        const abortedClose = vi.spyOn(provider.Discovery.prototype, 'close').mockResolvedValue(undefined);
        await internals[provider.method](job, discoveryConfig, 7, abortedController.signal);
        expect(abortedRead).toHaveBeenCalledOnce();
        expect(abortedClose).toHaveBeenCalledOnce();
        abortedRead.mockRestore();
        abortedClose.mockRestore();

        const controller = new AbortController();
        const read = vi.spyOn(provider.Discovery.prototype, 'read').mockRejectedValue('string discovery failure');
        const close = vi.spyOn(provider.Discovery.prototype, 'close').mockResolvedValue(undefined);
        const abortTimer = setTimeout(() => controller.abort(), 10);
        try {
          await internals[provider.method](job, discoveryConfig, 6, controller.signal);
          const providerLabel = provider.name === 'DockerSwarm' ? 'Docker Swarm' : 'Docker';
          expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining(
            `${providerLabel} SD refresh failed for native-discovery-loops: string discovery failure`,
          ));
        } finally {
          clearTimeout(abortTimer);
          read.mockRestore();
          close.mockRestore();
        }
      }
      expect(internals.reconcileTargets).toHaveBeenCalledTimes(4);
    } finally {
      stderrWrite.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('synthesizes cumulative counter deltas and start timestamps across scrapes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-synthesis-'));
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; charset=utf-8' });
      response.end(`# HELP requests Total requests\n# TYPE requests counter\nrequests_total ${requests < 2 ? 10 : 16}\n# EOF\n`);
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory, storeStartTimestamps: true });
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'counter',
      scrape_interval: '500ms',
      scrape_timeout: '200ms',
      scrape_protocols: ['OpenMetricsText1.0.0'],
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] });
    const manager = new ScrapeManager(config, database, process.cwd(), { synthesizeStartTimestamps: true });
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      let samples = database.selectRawRange(
        [{ name: '__name__', operator: '=', value: 'requests_total' }],
        { start: 0, end: Date.now() + 10_000 },
      ).flatMap(({ samples: seriesSamples }) => seriesSamples);
      while (samples.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        samples = database.selectRawRange(
          [{ name: '__name__', operator: '=', value: 'requests_total' }],
          { start: 0, end: Date.now() + 10_000 },
        ).flatMap(({ samples: seriesSamples }) => seriesSamples);
      }
      expect(requests).toBeGreaterThanOrEqual(2);
      expect(samples.at(-1)).toMatchObject({ value: 6, startTimestamp: expect.any(Number) });
      expect(samples.at(-1)!.startTimestamp).toBeLessThan(samples.at(-1)!.timestamp);
      expect(manager.getTargets()[0]).toMatchObject({ health: 'up', lastError: undefined });
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('counts out-of-order explicit timestamps during start-timestamp synthesis', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-synthesis-order-'));
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; charset=utf-8' });
      response.end(`# TYPE ordered_counter counter\nordered_counter_total ${requests} 1700000000\n# EOF\n`);
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory, storeStartTimestamps: true });
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'ordered-counter',
      scrape_interval: '100ms',
      scrape_timeout: '50ms',
      honor_timestamps: true,
      scrape_protocols: ['OpenMetricsText1.0.0'],
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] });
    const manager = new ScrapeManager(config, database, directory, { synthesizeStartTimestamps: true });
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      while (manager.getMetrics().startTimestampSynthesisOutOfOrderTotal === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(requests).toBeGreaterThanOrEqual(2);
      expect(manager.getMetrics().startTimestampSynthesisOutOfOrderTotal).toBeGreaterThan(0);
      expect(manager.getTargets()[0]).toMatchObject({ health: 'up', lastError: undefined });
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('keeps explicitly timestamped samples without stale markers when their target is removed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-explicit-stale-'));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      response.end('explicit_metric 1 1700000000000\n');
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'explicit-timestamps',
      scrape_interval: '1s',
      honor_timestamps: true,
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] });
    const manager = new ScrapeManager(config, database, directory);
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      while (manager.getTargets()[0]?.health !== 'up' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.getTargets()[0]?.health).toBe('up');
      await manager.reload(parsePrometheusConfig({}));
      const samples = database.selectRawRange(
        [{ name: '__name__', operator: '=', value: 'explicit_metric' }],
        { start: 0, end: Date.now() + 10_000 },
      ).flatMap(({ samples: values }) => values);
      expect(samples.at(-1)?.value).toBe(1);
      expect(samples.at(-1)?.stale).toBeUndefined();
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('processes a completed response after the request timeout', async () => {
    const directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-scrape-processing-'),
    );
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      response.end('processed_metric 1\n');
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({
      global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'processing',
      scrape_interval: '1s',
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
      }],
    });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      parseScrapeBody: (...args: unknown[]) => Promise<unknown>;
    };
    const parse = internals.parseScrapeBody.bind(internals);
    const parseBody = vi.spyOn(internals, 'parseScrapeBody')
      .mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 750));
        return parse(...args);
      });
    try {
      await manager.start();
      const deadline = Date.now() + 6_000;
      while (manager.getTargets()[0]?.lastScrape === undefined &&
          Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.getTargets()[0]).toMatchObject({ health: 'up' });
      const series = database.selectSeries([
        { name: '__name__', operator: '=', value: 'processed_metric' },
      ]);
      expect(series).toHaveLength(1);
    } finally {
      await manager.stop();
      parseBody.mockRestore();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('aborts and reports a scrape when its request exceeds the scrape timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-timeout-'));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      const timeout = setTimeout(() => response.end('late_metric 1\n'), 100);
      response.once('close', () => clearTimeout(timeout));
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const manager = new ScrapeManager(parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'timeout',
      scrape_interval: '1s',
      scrape_timeout: '25ms',
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] }), database, directory);
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      while (!manager.getTargets()[0]?.lastError?.includes('Scrape timed out') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.getTargets()[0]).toMatchObject({ health: 'down', lastError: expect.stringContaining('Scrape timed out') });
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('aborts an in-flight scrape when its target signal is cancelled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-cancel-request-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'cancel-request',
      scrape_interval: '1s',
      static_configs: [{ targets: ['127.0.0.1:9090'] }],
    }] });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      targets: Map<string, Record<string, unknown>>;
      runTarget(target: Record<string, unknown>, signal: AbortSignal): Promise<void>;
    };
    const requestRaw = vi.spyOn(HttpClient.prototype, 'requestRaw').mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }) as never);
    const controller = new AbortController();
    try {
      const target = internals.targets.values().next().value!;
      const iteration = internals.runTarget(target, controller.signal);
      const deadline = Date.now() + 2_000;
      while (requestRaw.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(requestRaw).toHaveBeenCalledOnce();
      controller.abort(new Error('target scrape cancelled'));
      await iteration;
      expect(manager.getTargets()[0]).toMatchObject({ health: 'down', lastError: 'target scrape cancelled' });
    } finally {
      requestRaw.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('marks every target down when a job exceeds its target limit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-target-limit-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'bounded',
      target_limit: 1,
      scrape_interval: '1s',
      static_configs: [{ targets: ['first.invalid:9090', 'second.invalid:9090'] }],
    }] });
    const manager = new ScrapeManager(config, database);
    try {
      await manager.start();
      const deadline = Date.now() + 2_000;
      while (manager.getTargets().some(({ lastError }) => !lastError?.includes('target_limit exceeded'))
        && Date.now() < deadline) {await new Promise((resolve) => setTimeout(resolve, 10));}
      expect(manager.getTargets()).toHaveLength(2);
      expect(manager.getTargets().every(({ health, lastError }) =>
        health === 'down' && lastError?.includes('target_limit exceeded'))).toBe(true);
      expect(manager.getMetrics()).toMatchObject({ exceededTargetLimitTotal: 1, pools: [{ targets: 2, targetLimit: 1 }] });
      expect(database.selectSeries([{ name: '__name__', operator: '=', value: 'up' }])
        .flatMap(({ samples }) => samples).every(({ value }) => value === 0)).toBe(true);
    } finally {
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('writes stale markers for removed targets during a live config reload', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-reload-'));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      response.end('reload_metric 1\n');
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'reloadable',
      scrape_interval: '1s',
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] });
    const manager = new ScrapeManager(config, database);
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      while (manager.getTargets()[0]?.health !== 'up' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.getTargets()[0]?.health).toBe('up');
      const matcher = [{ name: '__name__', operator: '=', value: 'reload_metric' }] as const;
      expect(database.selectInstant(matcher, Date.now(), 5 * 60_000)).toHaveLength(1);

      await manager.reload(parsePrometheusConfig({}));

      expect(manager.getTargets()).toEqual([]);
      expect(database.selectInstant(matcher, Date.now() + 1, 5 * 60_000)).toHaveLength(0);
      expect(database.selectRawRange(matcher, { start: 0, end: Date.now() + 10_000 })
        .flatMap(({ samples }) => samples).at(-1)).toMatchObject({ stale: true, value: Number.NaN });
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('keeps valid samples and target health when a single sample is a duplicate', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-'));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      response.end(['duplicate 1 1000', 'duplicate 2 1000', 'healthy 3 1000'].join('\n'));
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' },
      scrape_configs: [{
        job_name: 'sample-drop',
        scrape_interval: '1s',
        scrape_timeout: '500ms',
        static_configs: [{ targets: [`127.0.0.1:${port}`] }],
      }],
    });
    const manager = new ScrapeManager(config, database);
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      while (manager.getTargets()[0]?.lastScrape === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.getTargets()[0]).toMatchObject({ health: 'up', lastError: undefined });
      const names = database.selectSeries([]).map(({ labels }) => labels.find(({ name }) => name === '__name__')?.value);
      expect(names).toContain('duplicate');
      expect(names).toContain('healthy');
      expect(names).toContain('up');
      expect(manager.getMetrics().pools).toEqual([{ jobName: 'sample-drop', targetLimit: 0, targets: 1 }]);
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('routes scraped metadata and exemplars through legacy append capabilities', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/metadata') {
        response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; charset=utf-8' });
        response.end('# HELP legacy_metric A legacy stored metric\n# TYPE legacy_metric gauge\nlegacy_metric 1\n# EOF\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; charset=utf-8' });
        response.end('# HELP traced_metric A metric with a trace\n# TYPE traced_metric counter\ntraced_metric_total 2 # {trace_id="trace-1"} 1\n# EOF\n');
      }
    });
    const port = await listen(server);
    const calls: { kind: string; sampleCount: number; metadataCount?: number; exemplarCount?: number }[] = [];
    const storage = {
      append: async () => undefined,
      appendWithMetadata: async (samples: readonly unknown[], metadata: readonly unknown[]) => {
        calls.push({ kind: 'metadata', sampleCount: samples.length, metadataCount: metadata.length });
      },
      appendWithExemplars: async (samples: readonly unknown[], exemplars: readonly unknown[]) => {
        calls.push({ kind: 'exemplars', sampleCount: samples.length, exemplarCount: exemplars.length });
        return samples.length;
      },
    };
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [
      {
        job_name: 'legacy-metadata', metrics_path: '/metadata', scrape_interval: '1s',
        scrape_protocols: ['OpenMetricsText1.0.0'], static_configs: [{ targets: [`127.0.0.1:${port}`] }],
      },
      {
        job_name: 'legacy-exemplars', metrics_path: '/exemplars', scrape_interval: '1s',
        scrape_protocols: ['OpenMetricsText1.0.0'], static_configs: [{ targets: [`127.0.0.1:${port}`] }],
      },
    ] });
    const manager = new ScrapeManager(config, storage as never);
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      while ((manager.getTargets().some(({ lastScrape }) => lastScrape === undefined) || calls.length < 3)
        && Date.now() < deadline) {await new Promise((resolve) => setTimeout(resolve, 10));}
      expect(manager.getTargets().every(({ health }) => health === 'up')).toBe(true);
      expect(calls).toContainEqual(expect.objectContaining({ kind: 'metadata', metadataCount: expect.any(Number) }));
      expect(calls).toContainEqual(expect.objectContaining({ kind: 'exemplars', exemplarCount: 1 }));
      expect(calls.filter(({ kind }) => kind === 'metadata')).toHaveLength(2);
    } finally {
      await manager.stop();
      await closeServer(server);
    }
  });

  test('persists exemplars when legacy storage has no metadata method', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-exemplar-storage-'));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; escaping=allow-utf-8' });
      response.end('# HELP traced_metric Traced requests\n# TYPE traced_metric counter\ntraced_metric_total 2 # {trace_id="legacy-trace"} 1\n# EOF\n');
    });
    const port = await listen(server);
    const appendWithExemplars = vi.fn(async (samples: readonly unknown[]) => samples.length);
    const storage = { append: vi.fn(async () => undefined), appendWithExemplars };
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'exemplar-storage',
      scrape_interval: '1s',
      scrape_protocols: ['OpenMetricsText1.0.0'],
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] });
    const manager = new ScrapeManager(config, storage as never, directory);
    try {
      await manager.start();
      const deadline = Date.now() + 2_000;
      while (manager.getTargets()[0]?.lastScrape === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(manager.getTargets()[0]).toMatchObject({ health: 'up', lastError: undefined });
      expect(appendWithExemplars).toHaveBeenCalledOnce();
    } finally {
      await manager.stop();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('uses legacy append storage and reports unsupported scraped exemplars', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/exemplar') {
        response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; charset=utf-8' });
        response.end('# HELP legacy_sample A sample\n# TYPE legacy_sample counter\nlegacy_sample_total 2 # {trace_id="trace-2"} 1\n# EOF\n');
      } else {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        response.end('legacy_append_metric 1\n');
      }
    });
    const port = await listen(server);
    const calls: number[] = [];
    const storage = { append: async (samples: readonly unknown[]) => { calls.push(samples.length); } };
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [
      {
        job_name: 'append-only', scrape_interval: '1s',
        scrape_protocols: ['PrometheusText0.0.4'], static_configs: [{ targets: [`127.0.0.1:${port}`] }],
      },
      {
        job_name: 'exemplar-unsupported', metrics_path: '/exemplar', scrape_interval: '1s',
        scrape_protocols: ['OpenMetricsText1.0.0'], static_configs: [{ targets: [`127.0.0.1:${port}`] }],
      },
    ] });
    const manager = new ScrapeManager(config, storage as never);
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      while (manager.getTargets().some(({ lastScrape }) => lastScrape === undefined) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const statuses = Object.fromEntries(manager.getTargets().map(({ job, ...status }) => [job, status]));
      expect(statuses['append-only']).toMatchObject({ health: 'up', lastError: undefined });
      expect(statuses['exemplar-unsupported']).toMatchObject({
        health: 'down',
        lastError: 'Storage append failed: Storage cannot persist scraped exemplars',
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBeGreaterThan(0);
    } finally {
      await manager.stop();
      await closeServer(server);
    }
  });

  test('writes stale markers when a scraped series disappears', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-disappearing-series-'));
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      response.end(requests === 1 ? 'ephemeral_metric 1\n' : '');
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'disappearing-series',
      scrape_interval: '1s',
      scrape_timeout: '500ms',
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] });
    const manager = new ScrapeManager(config, database, directory);
    const matcher = [{ name: '__name__', operator: '=', value: 'ephemeral_metric' }] as const;
    const readSamples = () => database.selectRawRange(matcher, {
      start: 0,
      end: Date.now() + 10_000,
    }).flatMap(({ samples }) => samples);
    const targetStatus = () => manager.getTargets()[0];
    try {
      await manager.start();
      const deadline = Date.now() + 10_000;
      while ((targetStatus()?.health !== 'up' || !readSamples().some(({ stale }) => !stale))
        && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const firstTarget = targetStatus();
      expect(firstTarget).toMatchObject({ health: 'up', lastError: undefined });
      const firstScrape = firstTarget?.lastScrape;
      expect(firstScrape).toEqual(expect.any(Number));
      if (firstScrape === undefined) {throw new Error('Initial successful scrape did not record its timestamp');}

      while ((requests < 2 || targetStatus()?.health !== 'up'
        || (targetStatus()?.lastScrape ?? Number.NEGATIVE_INFINITY) <= firstScrape)
        && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(requests).toBeGreaterThanOrEqual(2);
      expect(targetStatus()?.lastScrape).toBeGreaterThan(firstScrape);
      expect(targetStatus()).toMatchObject({ health: 'up', lastError: undefined });
      const samples = readSamples();
      expect(samples.at(-1)).toMatchObject({ stale: true, value: Number.NaN });
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('handles storage errors with and without sample labels', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-storage-errors-'));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      response.end('storage_error_metric 1\n');
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ global: { scrape_timeout: '100ms' }, scrape_configs: [{
      job_name: 'storage-errors',
      scrape_interval: '100ms',
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] });
    const manager = new ScrapeManager(config, database, directory, { synthesizeStartTimestamps: true });
    const internals = manager as unknown as {
      targets: Map<string, unknown>;
      metadataByTarget: Map<string, readonly unknown[]>;
      runTarget(target: unknown, signal: AbortSignal): Promise<void>;
    };
    const target = internals.targets.values().next().value;
    const append = vi.spyOn(database, 'appendWithData');
    const failures: unknown[] = [
      null,
      'untyped storage failure',
      new Error('storage unavailable'),
      { sample: null },
      { sample: {} },
      { sample: { labels: 'not-labels' } },
      { sample: { labels: [{ name: '__name__', value: 'storage_error_metric' }] } },
    ];
    try {
      internals.metadataByTarget.set('removed-target', []);
      expect(manager.getTargetMetadata()).toEqual([]);
      internals.metadataByTarget.clear();

      for (const failure of failures) {
        append.mockRejectedValue(failure);
        const controller = new AbortController();
        const iteration = internals.runTarget(target, controller.signal);
        const callCount = append.mock.calls.length;
        const deadline = Date.now() + 2_000;
        while (append.mock.calls.length === callCount && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(append.mock.calls.length).toBeGreaterThan(callCount);
        controller.abort();
        await iteration;
        const detail = failure instanceof Error ? failure.message : String(failure);
        expect(manager.getTargets()[0]).toMatchObject({
          health: 'down',
          lastError: `Storage append failed: ${detail}`,
        });
      }
    } finally {
      append.mockRestore();
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('applies target label precedence and enforces every label scrape limit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-label-limits-'));
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      if (request.url === '/labels') {response.end('labelled_metric{job="exporter",instance="exporter-instance",exported_job="existing",team="api"} 1\n');}
      else if (request.url === '/count') {response.end('many_labels{extra="x"} 1\n');}
      else if (request.url === '/name') {response.end('sample{long_label_name="x"} 1\n');}
      else {response.end('sample{value="longer"} 1\n');}
    });
    const port = await listen(server);
    const target = { targets: [`127.0.0.1:${port}`], labels: { region: 'west' } };
    const database = await TimeSeriesDatabase.open({ directory });
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [
      { job_name: 'honor-false', metrics_path: '/labels', scrape_interval: '1s', honor_labels: false, static_configs: [target] },
      { job_name: 'honor-true', metrics_path: '/labels', scrape_interval: '1s', honor_labels: true, static_configs: [target] },
      { job_name: 'label-count', metrics_path: '/count', scrape_interval: '1s', label_limit: 3, static_configs: [target] },
      { job_name: 'label-name', metrics_path: '/name', scrape_interval: '1s', label_name_length_limit: 10, static_configs: [target] },
      { job_name: 'label-value', metrics_path: '/value', scrape_interval: '1s', label_value_length_limit: 4, static_configs: [target] },
    ] });
    const manager = new ScrapeManager(config, database);
    try {
      await manager.start();
      const deadline = Date.now() + 3_000;
      while (manager.getTargets().some((entry) => entry.lastScrape === undefined) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const status = Object.fromEntries(manager.getTargets().map((entry) => [entry.job, entry]));
      expect(status['label-count']?.lastError).toContain('label_limit');
      expect(status['label-name']?.lastError).toContain('label_name_length_limit');
      expect(status['label-value']?.lastError).toContain('label_value_length_limit');
      const series = database.selectSeries([{ name: '__name__', operator: '=', value: 'labelled_metric' }]);
      expect(series.find(({ labels }) => labels.some((label) => label.value === 'honor-false'))?.labels)
        .toContainEqual({ name: 'exported_job', value: 'existing' });
      expect(series.find(({ labels }) => labels.some((label) => label.value === 'honor-false'))?.labels)
        .toContainEqual({ name: 'exported_instance', value: 'exporter-instance' });
      expect(series.find(({ labels }) => labels.some((label) => label.value === 'honor-false'))?.labels)
        .toContainEqual({ name: 'exported_exported_job', value: 'exporter' });
      expect(series.find(({ labels }) => labels.some((label) => label.name === 'region' && label.value === 'west'))?.labels)
        .toContainEqual({ name: 'region', value: 'west' });
      expect(series.find(({ labels }) => labels.some((label) => label.name === 'job' && label.value === 'exporter'))?.labels)
        .toContainEqual({ name: 'job', value: 'exporter' });
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('keeps invalid discovered targets visible and exposes target metadata and scrape config', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-targets-'));
    const config = parsePrometheusConfig({
      scrape_configs: [{
        job_name: 'bad-target',
        keep_dropped_targets: 1,
        static_configs: [{ targets: ['localhost:9090', 'localhost:9091'] }],
        relabel_configs: [{ source_labels: ['__address__'], target_label: '__scheme__', replacement: 'ftp' }],
      }],
    });
    const database = await TimeSeriesDatabase.open({ directory });
    const manager = new ScrapeManager(config, database);
    try {
      expect(manager.getTargets()).toEqual([]);
      expect(manager.getDroppedTargets()).toHaveLength(1);
      expect(manager.getDroppedTargets()[0]?.error).toContain('unsupported scheme');
      expect(manager.getScrapeConfig('bad-target')).toMatchObject({ jobName: 'bad-target' });
      expect(manager.getScrapeConfig('missing')).toBeUndefined();
      expect(manager.getTargetMetadata()).toEqual([]);
      expect(manager.getMetrics()).toMatchObject({ exceededTargetLimitTotal: 0, pools: [{ targets: 0 }] });
    } finally {
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('recovers from file watcher errors and clears pending discovery refreshes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-watchers-'));
    const targetsFile = join(directory, 'targets.json');
    await writeFile(targetsFile, '[]');
    const database = await TimeSeriesDatabase.open({ directory: join(directory, 'storage') });
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'watchers',
      file_sd_configs: [{ files: [targetsFile], refresh_interval: '1h' }],
    }] });
    const manager = new ScrapeManager(config, database, directory);
    const internals = manager as unknown as {
      fileWatchers: Map<string, { emit(event: 'error', error: Error): boolean }>;
      installFileWatchers(): void;
      scheduleFileRefresh(): void;
      scheduleKubernetesRefresh(): void;
      enqueueRefresh(operation: () => Promise<void>): Promise<void>;
    };
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let enqueueRefresh: ReturnType<typeof vi.spyOn> | undefined;
    let enqueueFailure: unknown = new Error('refresh failed');
    try {
      await manager.start();
      enqueueRefresh = vi.spyOn(internals, 'enqueueRefresh').mockImplementation(async (operation) => {
        await operation();
        throw enqueueFailure;
      });
      const watcher = [...internals.fileWatchers.values()][0];
      expect(watcher).toBeDefined();
      const [watchDirectory] = [...internals.fileWatchers.keys()];
      const replacementWatcher = { emit: () => true };
      internals.fileWatchers.set(watchDirectory!, replacementWatcher);
      watcher?.emit('error', new Error('watch failed'));
      expect(internals.fileWatchers.get(watchDirectory!)).toBe(replacementWatcher);
      internals.fileWatchers.delete(watchDirectory!);

      internals.installFileWatchers();
      const reinstalledWatcher = internals.fileWatchers.get(watchDirectory!);
      expect(reinstalledWatcher).toBeDefined();
      reinstalledWatcher?.emit('error', new Error('reinstalled watch failed'));
      expect(internals.fileWatchers.size).toBe(0);

      internals.scheduleFileRefresh();
      internals.scheduleFileRefresh();
      internals.scheduleKubernetesRefresh();
      internals.scheduleKubernetesRefresh();
      await vi.waitFor(() => {
        expect(stderrWrite).toHaveBeenCalledWith(
          expect.stringContaining('file_sd refresh failed:'),
        );
        expect(stderrWrite).toHaveBeenCalledWith(
          expect.stringContaining('Kubernetes target refresh failed:'),
        );
      }, { timeout: 5_000, interval: 20 });

      enqueueFailure = 'string refresh failed';
      internals.scheduleFileRefresh();
      internals.scheduleKubernetesRefresh();
      await vi.waitFor(() => {
        expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining(
          'file_sd refresh failed: string refresh failed',
        ));
        expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining(
          'Kubernetes target refresh failed: string refresh failed',
        ));
      }, { timeout: 5_000, interval: 20 });

      internals.scheduleFileRefresh();
      internals.scheduleKubernetesRefresh();
    } finally {
      await manager.stop();
      enqueueRefresh?.mockRestore();
      stderrWrite.mockRestore();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('refreshes file, DNS, and HTTP discovery groups and scrapes each discovered target', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-discovery-'));
    const scrapeServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      response.end('discovered_metric 1\n');
    });
    const scrapePort = await listen(scrapeServer);
    const discoveryServer = createServer((request, response) => {
      expect(request.headers.accept).toBe('application/json');
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      const requestPath = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (requestPath === '/v1/health/service/api') {
        response.end(JSON.stringify([{
          Node: { Address: '127.0.0.1', Node: 'consul-node' },
          Service: { Port: scrapePort, ID: 'api-1', Service: 'api' },
          Checks: [{ Status: 'passing' }],
        }]));
        return;
      }
      expect(requestPath).toBe('/targets');
      response.end(JSON.stringify([{ targets: [`127.0.0.1:${scrapePort}`], labels: { source: 'http' } }]));
    });
    const discoveryPort = await listen(discoveryServer);
    const targetsFile = join(directory, 'targets.json');
    await writeFile(targetsFile, JSON.stringify([{ targets: [`127.0.0.1:${scrapePort}`], labels: { __meta_custom: 'file' } }]));
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' },
      scrape_configs: [
        {
          job_name: 'file',
          scrape_interval: '1s',
          scrape_protocols: ['PrometheusText0.0.4'],
          file_sd_configs: [{ files: ['targets.json'], refresh_interval: '1h' }],
        },
        {
          job_name: 'dns',
          scrape_interval: '1s',
          scrape_protocols: ['PrometheusText0.0.4'],
          dns_sd_configs: [{ names: ['localhost'], type: 'A', port: scrapePort, refresh_interval: '1h' }],
        },
        {
          job_name: 'http',
          scrape_interval: '1s',
          scrape_protocols: ['PrometheusText0.0.4'],
          http_sd_configs: [{ url: `http://127.0.0.1:${discoveryPort}/targets`, refresh_interval: '1h' }],
        },
        {
          job_name: 'consul',
          scrape_interval: '1s',
          scrape_protocols: ['PrometheusText0.0.4'],
          consul_sd_configs: [{ server: `127.0.0.1:${discoveryPort}`, services: ['api'], refresh_interval: '1h' }],
        },
      ],
    });
    const discoveredSnapshots: Array<readonly unknown[]> = [];
    const database = await TimeSeriesDatabase.open({ directory });
    const manager = new ScrapeManager(config, database, directory, {
      onDiscoveredGroups: (groups) => { discoveredSnapshots.push(groups); },
    });
    const internals = manager as unknown as {
      enqueueRefresh(operation: () => Promise<void>): Promise<void>;
      refreshDnsConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      refreshHttpConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
      refreshConsulConfig(job: unknown, config: unknown, index: number, signal: AbortSignal): Promise<void>;
    };
    try {
      await manager.validate();
      expect(manager.getScrapeConfigSource('file')).toMatchObject({ job_name: 'file' });
      const originalEnqueueRefresh = internals.enqueueRefresh.bind(manager);
      let abortDuringEnqueue: AbortController | undefined;
      const enqueueRefresh = vi.spyOn(internals, 'enqueueRefresh').mockImplementation(async (operation) => {
        abortDuringEnqueue?.abort();
        abortDuringEnqueue = undefined;
        await originalEnqueueRefresh(operation);
      });
      const discoveryJobs = new Map(config.scrapeConfigs.map((job) => [job.jobName, job]));
      const dnsController = new AbortController();
      abortDuringEnqueue = dnsController;
      await internals.refreshDnsConfig(discoveryJobs.get('dns')!, discoveryJobs.get('dns')!.dnsSdConfigs[0]!, 0, dnsController.signal);
      expect(dnsController.signal.aborted).toBe(true);
      const httpController = new AbortController();
      abortDuringEnqueue = httpController;
      await internals.refreshHttpConfig(discoveryJobs.get('http')!, discoveryJobs.get('http')!.httpSdConfigs[0]!, 0, httpController.signal);
      expect(httpController.signal.aborted).toBe(true);
      const consulController = new AbortController();
      abortDuringEnqueue = consulController;
      await internals.refreshConsulConfig(discoveryJobs.get('consul')!, discoveryJobs.get('consul')!.consulSdConfigs[0]!, 0, consulController.signal);
      expect(consulController.signal.aborted).toBe(true);
      enqueueRefresh.mockRestore();
      await manager.start();
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const statuses = manager.getTargets();
        const jobs = new Set(statuses.map(({ job }) => job));
        if (['file', 'dns', 'http', 'consul'].every((job) => jobs.has(job))
          && statuses.every(({ health }) => health === 'up')) {break;}
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const targets = manager.getTargets();
      expect(targets.map(({ job }) => job).sort()).toEqual(['consul', 'dns', 'file', 'http']);
      expect(targets.every(({ health, lastError }) => health === 'up' && lastError === undefined)).toBe(true);
      expect(targets.find(({ job }) => job === 'file')?.discoveredLabels)
        .toContainEqual({ name: '__meta_custom', value: 'file' });
      expect(targets.find(({ job }) => job === 'file')?.labels)
        .not.toContainEqual({ name: '__meta_custom', value: 'file' });
      expect(targets.find(({ job }) => job === 'http')?.discoveredLabels)
        .toContainEqual({ name: 'source', value: 'http' });
      expect(targets.find(({ job }) => job === 'dns')?.discoveredLabels)
        .toContainEqual({ name: '__meta_dns_name', value: 'localhost' });
      expect(targets.find(({ job }) => job === 'consul')?.discoveredLabels)
        .toContainEqual({ name: '__meta_consul_node', value: 'consul-node' });
      expect(discoveredSnapshots.some((groups) => groups.length === 4)).toBe(true);
      expect(database.selectSeries([{ name: '__name__', operator: '=', value: 'discovered_metric' }])).toHaveLength(4);

      await writeFile(targetsFile, JSON.stringify([{
        targets: [`127.0.0.1:${scrapePort}`], labels: { __meta_custom: 'file-updated' },
      }]));
      const refreshDeadline = Date.now() + 5_000;
      while (Date.now() < refreshDeadline) {
        if (manager.getTargets().some((target) => target.job === 'file'
          && target.discoveredLabels.some(({ name, value }) => name === '__meta_custom' && value === 'file-updated'))) {break;}
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.getTargets().find(({ job }) => job === 'file')?.discoveredLabels)
        .toContainEqual({ name: '__meta_custom', value: 'file-updated' });
      await writeFile(targetsFile, '[]');
      const removalDeadline = Date.now() + 5_000;
      while (manager.getTargets().some(({ job }) => job === 'file') && Date.now() < removalDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.getTargets().some(({ job }) => job === 'file')).toBe(false);
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(discoveryServer);
      await closeServer(scrapeServer);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('scrapes compressed text and OpenMetrics, applies fallback and relabeling, and records protocol and limit failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-protocols-'));
    const requests: Array<{ path: string; accept: string | undefined; encoding: string | undefined }> = [];
    const server = createServer((request, response) => {
      requests.push({ path: request.url ?? '', accept: request.headers.accept, encoding: request.headers['accept-encoding'] });
      if (request.url === '/gzip') {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'content-encoding': 'gzip' });
        response.end(gzipSync('kept_metric{job="exporter"} 1\ndrop_me 2\n'));
      } else if (request.url === '/truncated-gzip') {
        response.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4',
          'content-encoding': 'gzip',
        });
        response.end(gzipSync('partial_metric 1\n').subarray(0, -4));
      } else if (request.url === '/openmetrics') {
        response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; escaping=allow-utf-8; charset=utf-8' });
        response.end('# HELP open_metric OpenMetrics sample\n# TYPE open_metric gauge\nopen_metric 3\n# EOF\n');
      } else if (request.url === '/fallback') {
        response.writeHead(200, { 'content-type': 'application/x-unknown' });
        response.end('fallback_metric 4\n');
      } else if (request.url === '/identity' ||
        request.url === '/missing-name') {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        response.end('identity_metric 1\n');
      } else if (request.url === '/bad-encoding') {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'content-encoding': 'br' });
        response.end('encoded_metric 1\n');
      } else if (request.url === '/too-large') {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        response.end('large_metric 123456789\n');
      } else if (request.url === '/too-many') {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        response.end('first_sample 1\nsecond_sample 2\n');
      } else if (request.url === '/zstd-disabled') {
        response.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4',
          'content-encoding': 'zstd',
        });
        response.end(zstdCompressSync('zstd_disabled_metric 1\n'));
      } else if (request.url === '/orphan-exemplar') {
        response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=1.0.0; charset=utf-8' });
        response.end('# HELP orphan_exemplar Dropped exemplar sample\n# TYPE orphan_exemplar counter\norphan_exemplar_total 2 # {trace_id="orphan-trace"} 1\n# EOF\n');
      } else if (request.url === '/native-limit') {
        response.writeHead(200, { 'content-type': 'application/openmetrics-text; version=2.0.0; charset=utf-8' });
        response.end('# TYPE limited_native histogram\nlimited_native {count:2,sum:3,schema:0,zero_threshold:0,zero_count:0,positive_spans:[0:1,63:1],positive_buckets:[1,1]}\n# EOF\n');
      } else if (request.url === '/converted-limit') {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        response.end('# HELP limited_classic A classic histogram\n# TYPE limited_classic histogram\nlimited_classic_bucket{le="1"} 1\nlimited_classic_bucket{le="2"} 2\nlimited_classic_bucket{le="+Inf"} 3\nlimited_classic_count 3\nlimited_classic_sum 4\n');
      } else {
        response.writeHead(500).end('broken');
      }
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const target = { targets: [`127.0.0.1:${port}`] };
    const jobs = [
      { job_name: 'gzip', metrics_path: '/gzip', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], extra_scrape_metrics: true, honor_labels: false, metric_relabel_configs: [{ source_labels: ['__name__'], regex: 'drop_me', action: 'drop' }], static_configs: [target] },
      { job_name: 'openmetrics', metrics_path: '/openmetrics', scrape_interval: '1s', scrape_protocols: ['OpenMetricsText1.0.0'], static_configs: [target] },
      { job_name: 'fallback', metrics_path: '/fallback', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], fallback_scrape_protocol: 'PrometheusText0.0.4', static_configs: [target] },
      { job_name: 'identity', metrics_path: '/identity', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], enable_compression: false, static_configs: [target] },
      { job_name: 'bad-encoding', metrics_path: '/bad-encoding', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], static_configs: [target] },
      { job_name: 'too-large', metrics_path: '/too-large', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], body_size_limit: '12B', static_configs: [target] },
      { job_name: 'too-many', metrics_path: '/too-many', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], sample_limit: 1, static_configs: [target] },
      { job_name: 'zstd-disabled', metrics_path: '/zstd-disabled', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], static_configs: [target] },
      { job_name: 'http-error', metrics_path: '/http-error', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], static_configs: [target] },
      { job_name: 'orphan-exemplar', metrics_path: '/orphan-exemplar', scrape_interval: '1s', scrape_protocols: ['OpenMetricsText1.0.0'], metric_relabel_configs: [{ source_labels: ['__name__'], regex: 'orphan_exemplar_total', action: 'drop' }], static_configs: [target] },
      { job_name: 'native-openmetrics2', metrics_path: '/native-limit', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], scrape_native_histograms: true, static_configs: [target] },
      { job_name: 'converted-limit', metrics_path: '/converted-limit', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'], convert_classic_histograms_to_nhcb: true, native_histogram_bucket_limit: 1, static_configs: [target] },
    ];
    jobs.push(
      { job_name: 'truncated-gzip', metrics_path: '/truncated-gzip',
        scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'],
        static_configs: [target] },
      { job_name: 'missing-name', metrics_path: '/missing-name',
        scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'],
        metric_relabel_configs: [{ regex: '__name__', action: 'labeldrop' }],
        static_configs: [target] },
    );
    const config = parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: jobs });
    const manager = new ScrapeManager(config, database, process.cwd(), {
      parseStartTimestamps: true,
      synthesizeStartTimestamps: true,
      enableMetadataRelabeling: true,
      enableTypeAndUnitLabels: true,
      enableOpenMetrics2: true,
    });
    try {
      await manager.start();
      const deadline = Date.now() + 4_000;
      while (manager.getTargets().some((entry) => entry.lastScrape === undefined) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const statuses = Object.fromEntries(manager.getTargets().map((entry) => [entry.job, entry]));
      expect(statuses.gzip).toMatchObject({ health: 'up', lastError: undefined });
      expect(statuses['truncated-gzip']).toMatchObject({
        health: 'down', lastError: expect.stringContaining('unexpected end'),
      });
      expect(statuses['missing-name']).toMatchObject({
        health: 'down',
        lastError: expect.stringContaining('missing its metric name'),
      });
      expect(statuses.openmetrics).toMatchObject({ health: 'up', lastError: undefined });
      expect(statuses.fallback).toMatchObject({ health: 'up', lastError: undefined });
      expect(statuses.identity).toMatchObject({ health: 'up', lastError: undefined });
      expect(statuses['bad-encoding']).toMatchObject({ health: 'down', lastError: 'Scrape returned unsupported content encoding "br"' });
      expect(statuses['too-large']).toMatchObject({ health: 'down', lastError: 'Scrape response exceeds the configured 12-byte body size limit' });
      expect(statuses['too-many']).toMatchObject({ health: 'down', lastError: expect.stringContaining('sample_limit') });
      expect(statuses['zstd-disabled']).toMatchObject({
        health: 'down',
        lastError: 'Scrape returned Zstandard content while zstd-scrape is disabled',
      });
      expect(statuses['http-error']).toMatchObject({ health: 'down', lastError: 'Scrape returned HTTP 500' });
      expect(statuses['orphan-exemplar']).toMatchObject({ health: 'up', lastError: undefined });
      expect(statuses['native-openmetrics2']).toMatchObject({ health: 'up', lastError: undefined });
      expect(statuses['converted-limit']).toMatchObject({
        health: 'down',
        lastError: expect.stringContaining('native histogram bucket limit cannot be satisfied'),
      });
      expect(manager.getMetrics().exceededNativeHistogramBucketLimitTotal)
        .toBeGreaterThanOrEqual(1);

      const metricNames = database.selectSeries([]).map(({ labels }) => labels.find(({ name }) => name === '__name__')?.value);
      expect(metricNames).toContain('kept_metric');
      expect(metricNames).not.toContain('drop_me');
      expect(metricNames).toContain('open_metric');
      expect(metricNames).toContain('fallback_metric');
      expect(metricNames).not.toContain('first_sample');
      expect(metricNames).toContain('up');
      expect(manager.getTargetMetadata().find(({ targetLabels }) => targetLabels.some(({ name, value }) => name === 'job' && value === 'openmetrics'))?.metadata)
        .toMatchObject([{ metricFamilyName: 'open_metric', help: 'OpenMetrics sample' }]);
      expect(database.selectSeries([{ name: '__name__', operator: '=', value: 'kept_metric' }])[0]?.labels)
        .toContainEqual({ name: 'job', value: 'gzip' });
      expect(requests.find(({ path }) => path === '/gzip')?.encoding).toBe('gzip');
      expect(requests.find(({ path }) => path === '/identity')?.encoding).toBe('identity');
      expect(requests.find(({ path }) => path === '/openmetrics')?.accept).toContain('application/openmetrics-text;version=1.0.0');
      expect(statuses.gzip?.lastError).toBeUndefined();
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('handles Zstandard scrape bodies when the feature is enabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-scrape-zstd-'));
    const body = zstdCompressSync('zstd_metric 5\n');
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'content-encoding': 'zstd' });
      response.end(body);
    });
    const port = await listen(server);
    const database = await TimeSeriesDatabase.open({ directory });
    const manager = new ScrapeManager(parsePrometheusConfig({ global: { scrape_timeout: '500ms' }, scrape_configs: [{
      job_name: 'zstd', scrape_interval: '1s', scrape_protocols: ['PrometheusText0.0.4'],
      static_configs: [{ targets: [`127.0.0.1:${port}`] }],
    }] }), database, process.cwd(), { enableZstdScrape: true });
    try {
      await manager.start();
      const deadline = Date.now() + 4_000;
      while (manager.getTargets()[0]?.lastScrape === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.getTargets()[0]).toMatchObject({ health: 'up', lastError: undefined });
      expect(database.selectSeries([{ name: '__name__', operator: '=', value: 'zstd_metric' }])).toHaveLength(1);
    } finally {
      await manager.stop();
      await database.close();
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

test('reports scheduled scrapes missed while storage is busy', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    response.end('example_metric 1\n');
  });
  const port = await listen(server);
  const config = parsePrometheusConfig({ scrape_configs: [{
    job_name: 'slow-storage',
    scrape_interval: '100ms',
    scrape_timeout: '50ms',
    static_configs: [{ targets: [`127.0.0.1:${port}`] }],
  }] });
  const storage = {
    async appendWithData() {
      await new Promise((resolve) => setTimeout(resolve, 250));
    },
  };
  const manager = new ScrapeManager(config, storage as never);
  try {
    await manager.start();
    await vi.waitFor(() => {
      expect(manager.getMetrics().scrapeIterationsMissedTotal)
        .toBeGreaterThanOrEqual(2);
    }, { timeout: 4000, interval: 20 });
    expect(manager.getTargets()[0]?.health).toBe('up');
  } finally {
    await manager.stop();
    await closeServer(server);
  }
});
