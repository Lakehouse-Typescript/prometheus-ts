import { afterEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePrometheusConfig } from '../src/config/index.js';
import { readConsulTargetGroups, validateConsulSdConfig } from '../src/discovery/consul.js';
import { DigitalOceanDiscovery, validateDigitalOceanSdConfig } from '../src/discovery/digitalocean.js';
import { EurekaDiscovery } from '../src/discovery/eureka.js';
import { HetznerDiscovery } from '../src/discovery/hetzner.js';
import { IonosDiscovery } from '../src/discovery/ionos.js';
import { KumaDiscovery } from '../src/discovery/kuma.js';
import { LinodeDiscovery } from '../src/discovery/linode.js';
import { MarathonDiscovery, validateMarathonSdConfig } from '../src/discovery/marathon.js';
import { NomadDiscovery, validateNomadSdConfig } from '../src/discovery/nomad.js';
import { OvhCloudDiscovery, validateOvhCloudSdConfig } from '../src/discovery/ovhcloud.js';
import { PuppetDbDiscovery } from '../src/discovery/puppetdb.js';
import { StackitDiscovery, validateStackitSdConfig } from '../src/discovery/stackit.js';
import { TritonDiscovery } from '../src/discovery/triton.js';
import { VultrDiscovery } from '../src/discovery/vultr.js';
import {
  DockerDiscovery,
  DockerSwarmDiscovery,
  validateDockerSdConfig,
  validateDockerSwarmSdConfig,
} from '../src/discovery/moby.js';
import { HttpClient } from '../src/util/http-client.js';

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:os')>();
  return { ...original, hostname: vi.fn(original.hostname) };
});

const request = vi.spyOn(HttpClient.prototype, 'request');

afterEach(() => {
  request.mockReset();
  vi.mocked(hostname).mockClear();
  vi.unstubAllEnvs();
});

function sdConfig(field: string, value: unknown): any {
  const config = parsePrometheusConfig({ scrape_configs: [{ job_name: 'providers', [field]: [value] }] });
  const job = config.scrapeConfigs[0];
  if (!job) {throw new Error('service-discovery job was not parsed');}
  const key = {
    consul_sd_configs: 'consulSdConfigs',
    eureka_sd_configs: 'eurekaSdConfigs',
    kuma_sd_configs: 'kumaSdConfigs',
    marathon_sd_configs: 'marathonSdConfigs',
    nomad_sd_configs: 'nomadSdConfigs',
    puppetdb_sd_configs: 'puppetDbSdConfigs',
    docker_sd_configs: 'dockerSdConfigs',
    dockerswarm_sd_configs: 'dockerSwarmSdConfigs',
    digitalocean_sd_configs: 'digitalOceanSdConfigs',
    hetzner_sd_configs: 'hetznerSdConfigs',
    ionos_sd_configs: 'ionosSdConfigs',
    linode_sd_configs: 'linodeSdConfigs',
    vultr_sd_configs: 'vultrSdConfigs',
    triton_sd_configs: 'tritonSdConfigs',
    stackit_sd_configs: 'stackitSdConfigs',
    ovhcloud_sd_configs: 'ovhCloudSdConfigs',
  }[field];
  if (!key) {throw new Error('unknown service-discovery field ' + field);}
  return (job as any)[key][0];
}

function response(body: string, options: ResponseInit = {}): Response {
  return new Response(body, { status: 200, ...options });
}

function mockResponses(handler: (url: URL, init: RequestInit) => Response | Promise<Response>): void {
  request.mockImplementation(async (input, init = {}) => {
    const url = input instanceof URL ? input : new URL(input.toString());
    return handler(url, init as RequestInit) as never;
  });
}

describe('Consul discovery API', () => {
  test('uses service addresses and wraps tags while building labels from health entries', async () => {
    const config = sdConfig('consul_sd_configs', {
      server: 'consul.example:8500', path_prefix: '/proxy/', token: 'secret',
      services: [], filter: 'Service == api', health_filter: 'Checks passing',
      datacenter: 'dc1', namespace: 'team', partition: 'part1', tags: ['metrics', 'ready'],
      node_meta: { rack: 'r1' }, allow_stale: true, tag_separator: '|',
    });
    mockResponses((url, init) => {
      expect(init.headers).toMatchObject({ accept: 'application/json', 'x-consul-token': 'secret' });
      expect(url.searchParams.get('dc')).toBe('dc1');
      expect(url.searchParams.get('ns')).toBe('team');
      expect(url.searchParams.get('partition')).toBe('part1');
      expect(url.searchParams.get('stale')).toBe('');
      if (url.pathname === '/proxy/v1/catalog/services') {
        expect(url.searchParams.get('filter')).toBe('Service == api');
        return response(JSON.stringify({ api: [] }));
      }
      expect(url.pathname).toBe('/proxy/v1/health/service/api');
      expect(url.searchParams.get('filter')).toBe('Checks passing');
      expect(url.searchParams.getAll('tag')).toEqual(['metrics', 'ready']);
      expect(url.searchParams.getAll('node-meta')).toEqual(['rack:r1']);
      return response(JSON.stringify([
        {
          Node: {
            Address: '192.0.2.2', Node: 'node-a', Datacenter: 'dc1',
            Meta: { 'rack/name': 'r1', ignored: 3 },
            TaggedAddresses: {
              lan: '192.0.2.1',
              wan: { Address: '198.51.100.1' },
              invalid: {},
            },
          },
          Service: {
            Address: '2001:db8::1', Port: 9090, ID: 'api-1', Service: 'api',
            Partition: 'p2', Tags: ['metrics', 1, 'ready'],
            Meta: { owner: 'platform' },
          },
          Checks: [{ Status: 'warning' }],
        },
        { Node: { Address: '192.0.2.10' }, Service: { Port: 80 }, Checks: [{ Status: 'critical' }] },
        { Node: { Address: '192.0.2.11' }, Service: { Port: 65_536 } },
      ]));
    });
    const groups = await readConsulTargetGroups(config, process.cwd(), new AbortController().signal);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.targets).toEqual(['[2001:db8::1]:9090']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_consul_health: 'warning',
      __meta_consul_partition: 'p2',
      __meta_consul_tags: '|metrics|ready|',
      __meta_consul_metadata_rack_name: 'r1',
      __meta_consul_service_metadata_owner: 'platform',
      __meta_consul_tagged_address_wan: '198.51.100.1',
      __meta_consul_tagged_address_lan: '192.0.2.1',
    });
    expect(groups[1]?.labels.__meta_consul_health).toBe('critical');
    expect(request).toHaveBeenCalledTimes(2);
  });

  test('uses configured service names directly and reports API shape and status errors', async () => {
    const config = sdConfig('consul_sd_configs', { server: 'consul.example:8500', services: ['api'] });
    mockResponses((url) => {
      expect(url.pathname).toBe('/v1/health/service/api');
      return response(JSON.stringify([{ Node: { Address: '127.0.0.1' }, Service: { Port: 8080 } }]));
    });
    await expect(readConsulTargetGroups(config, process.cwd(), new AbortController().signal)).resolves.toHaveLength(1);

    mockResponses(() => response('unavailable', { status: 503 }));
    await expect(readConsulTargetGroups(config, process.cwd(), new AbortController().signal)).rejects.toThrow('HTTP 503');
    mockResponses(() => response('{', { headers: { 'content-type': 'application/json' } }));
    await expect(readConsulTargetGroups(config, process.cwd(), new AbortController().signal)).rejects.toThrow('invalid JSON');
    mockResponses(() => response('{}'));
    await expect(readConsulTargetGroups(config, process.cwd(), new AbortController().signal)).rejects.toThrow('must be an array');
  });

  test('filters catalog services and handles malformed entries and cancellation failures', async () => {
    const config = sdConfig('consul_sd_configs', {
      server: 'consul.example:8500', services: ['api', 'missing'], filter: 'Service == api',
    });
    const paths: string[] = [];
    mockResponses((url) => {
      paths.push(url.pathname);
      if (url.pathname === '/v1/catalog/services') {return response(JSON.stringify({ api: [], other: [] }));}
      return response(JSON.stringify([
        {
          Node: {
            Address: '127.0.0.1', TaggedAddresses: { array: [], missing: null, lan: '127.0.0.2' },
          },
          Service: { Port: 8080 },
          Checks: [null, [], 'ignored', { Status: 'passing' }],
        },
        { Service: { Port: 80 } },
        { Node: { Address: '127.0.0.2' } },
      ]));
    });
    const groups = await readConsulTargetGroups(config, process.cwd(), new AbortController().signal);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.labels.__meta_consul_health).toBe('passing');
    expect(paths).toEqual(['/v1/catalog/services', '/v1/health/service/api']);

    const unfilteredConfig = sdConfig('consul_sd_configs', {
      server: 'consul.example:8500', services: [], allow_stale: false,
    });
    mockResponses((url) => url.pathname === '/v1/catalog/services'
      ? response(JSON.stringify({ api: [] }))
      : response('[]'));
    await expect(readConsulTargetGroups(unfilteredConfig, process.cwd(), new AbortController().signal))
      .resolves.toEqual([]);

    const catalogConfig = sdConfig('consul_sd_configs', {
      server: 'consul.example:8500', services: [], filter: 'Service == api',
    });
    mockResponses(() => response('[]'));
    await expect(readConsulTargetGroups(catalogConfig, process.cwd(), new AbortController().signal))
      .rejects.toThrow('catalog services response must be an object');

    request.mockResolvedValueOnce({
      status: 503,
      body: { cancel: () => Promise.reject(new Error('cancel failed')) },
    } as unknown as Response);
    await expect(readConsulTargetGroups(
      sdConfig('consul_sd_configs', { server: 'consul.example:8500', services: ['api'] }),
      process.cwd(), new AbortController().signal,
    )).rejects.toThrow('HTTP 503');

    request.mockResolvedValueOnce({
      status: 200,
      body: null,
      json: () => Promise.reject('non-error JSON failure'),
    } as unknown as Response);
    await expect(readConsulTargetGroups(
      sdConfig('consul_sd_configs', { server: 'consul.example:8500', services: ['api'] }),
      process.cwd(), new AbortController().signal,
    )).rejects.toThrow('invalid JSON: non-error JSON failure');
  });

  test('returns no groups for aborted work and validates client configuration', async () => {
    const config = sdConfig('consul_sd_configs', { server: 'consul.example:8500', services: ['api'] });
    const controller = new AbortController();
    controller.abort();
    const client = new HttpClient(config.httpConfig, process.cwd());
    try {
      await expect(readConsulTargetGroups(config, process.cwd(), controller.signal, client)).resolves.toEqual([]);
    } finally {
      await client.close();
    }
    await expect(validateConsulSdConfig(config, process.cwd())).resolves.toBeUndefined();
  });
});

describe('Nomad discovery API', () => {
  test('reads service stubs and registrations with namespaced query options', async () => {
    const config = sdConfig('nomad_sd_configs', {
      server: 'http://nomad.example:4646/', namespace: 'monitoring', region: 'eu-west', allow_stale: true, tag_separator: ';',
    });
    const urls: URL[] = [];
    mockResponses((url) => {
      urls.push(url);
      expect(url.searchParams.get('namespace')).toBe('monitoring');
      expect(url.searchParams.get('region')).toBe('eu-west');
      expect(url.searchParams.get('stale')).toBe('true');
      if (url.pathname === '/v1/services') {return response(JSON.stringify([
        { Services: [{ ServiceName: 'api' }, { ServiceName: '' }] },
        { Services: 'ignored' },
      ]));}
      expect(url.pathname).toBe('/v1/service/api');
      return response(JSON.stringify([
        { Address: '2001:db8::1', Datacenter: 'dc2', NodeID: 'node-1', Namespace: 'monitoring', ID: 'api/1', Port: 9000, Tags: ['http', 'metrics'] },
        { address: '192.0.2.10', port: 'not-a-port', tags: [] },
      ]));
    });
    const discovery = new NomadDiscovery(config);
    await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([
      { targets: ['[2001:db8::1]:9000'], labels: { __meta_nomad_tags: ';http;metrics;' } },
      { targets: ['192.0.2.10:0'], labels: { __meta_nomad_service_port: '0' } },
    ]);
    expect(urls).toHaveLength(2);
    await discovery.close();
  });

  test('surfaces non-retryable errors, malformed JSON, and unexpected arrays', async () => {
    const config = sdConfig('nomad_sd_configs', { server: 'http://nomad.example:4646' });
    mockResponses(() => response('nope', { status: 404 }));
    await expect(new NomadDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 404');
    mockResponses(() => response('{'));
    await expect(new NomadDiscovery(config).read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    mockResponses(() => response('{}'));
    await expect(new NomadDiscovery(config).read(new AbortController().signal)).rejects.toThrow('must be an array');
  });

  test('retries network failures, honors HTTP-date delays and aborts backoff', async () => {
    const config = sdConfig('nomad_sd_configs', { server: 'http://nomad.example:4646' });
    let attempts = 0;
    mockResponses(async () => {
      attempts += 1;
      if (attempts === 1) {throw new Error('connection reset');}
      if (attempts === 2) {return response('busy', { status: 429, headers: { 'retry-after': new Date(0).toUTCString() } });}
      return response('[]');
    });
    await expect(new NomadDiscovery(config).read(new AbortController().signal)).resolves.toEqual([]);
    expect(attempts).toBe(3);

    const controller = new AbortController();
    const reason = new Error('stop Nomad retry');
    mockResponses(async () => { throw new Error('connection reset'); });
    const pending = new NomadDiscovery(config).read(controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  test('covers retry-after fallbacks, rejected response cleanup, and exhausted retries', async () => {
    const config = sdConfig('nomad_sd_configs', { server: 'http://nomad.example:4646', allow_stale: false });
    let retryAttempts = 0;
    mockResponses((url) => {
      if (url.pathname !== '/v1/services') {return response('[]');}
      retryAttempts += 1;
      if (retryAttempts === 1) {return response('busy', { status: 503 });}
      if (retryAttempts === 2) {return response('busy', { status: 429, headers: { 'retry-after': '0' } });}
      if (retryAttempts === 3) {return response('busy', { status: 429, headers: { 'retry-after': 'invalid' } });}
      return response('[]');
    });
    vi.useFakeTimers();
    try {
      const pending = new NomadDiscovery(config).read(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toEqual([]);
      expect(retryAttempts).toBe(4);
    } finally {
      vi.useRealTimers();
    }

    request.mockResolvedValueOnce({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '0' }),
      body: { cancel: () => Promise.reject(new Error('cancel failed')) },
    } as unknown as Response);
    request.mockResolvedValueOnce(response('[]'));
    await expect(new NomadDiscovery(config).read(new AbortController().signal)).resolves.toEqual([]);

    vi.useFakeTimers();
    try {
      request.mockReset();
      mockResponses(() => { throw new Error('connection reset'); });
      const pending = new NomadDiscovery(config).read(new AbortController().signal);
      const failure = expect(pending).rejects.toThrow('connection reset');
      await vi.advanceTimersByTimeAsync(2_000);
      await failure;
      expect(request).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  test('covers abort-before-backoff, malformed registrations, and client validation', async () => {
    const config = sdConfig('nomad_sd_configs', { server: 'http://nomad.example:4646', allow_stale: false });
    const controller = new AbortController();
    const reason = new Error('abort during response');
    mockResponses((url) => {
      if (url.pathname === '/v1/services') {
        controller.abort(reason);
        return response('busy', { status: 429, headers: { 'retry-after': '0' } });
      }
      return response('[]');
    });
    await expect(new NomadDiscovery(config).read(controller.signal)).rejects.toBe(reason);

    mockResponses((url, init) => {
      expect(url.searchParams.has('stale')).toBe(false);
      expect((init.headers as Record<string, string>).accept).toBe('application/json');
      if (url.pathname === '/v1/services') {return response(JSON.stringify([
        null, [], { services: [{ serviceName: 'api' }] },
      ]));}
      return response(JSON.stringify([
        null,
        { address: '127.0.0.1', port: 8080, tags: 'not-an-array' },
      ]));
    });
    const discovery = new NomadDiscovery(config);
    await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([
      { targets: [':0'] }, { targets: ['127.0.0.1:8080'] },
    ]);
    await discovery.close();
    await expect(validateNomadSdConfig(config, process.cwd())).resolves.toBeUndefined();

    mockResponses((url) => url.pathname === '/v1/services'
      ? response(JSON.stringify([{ Services: [{ ServiceName: 'api' }] }]))
      : response('{}'));
    await expect(new NomadDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('service registration response must be an array');
  });

  test('reports unreadable error bodies and non-Error JSON failures', async () => {
    const config = sdConfig('nomad_sd_configs', { server: 'http://nomad.example:4646' });
    request.mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.reject(new Error('body read failed')),
    } as unknown as Response);
    await expect(new NomadDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 404');

    request.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.reject('non-Error JSON failure'),
    } as unknown as Response);
    await expect(new NomadDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('invalid JSON: non-Error JSON failure');
  });
});

describe('Eureka discovery API', () => {
  test('parses XML applications, ports, metadata and encoded entities', async () => {
    const config = sdConfig('eureka_sd_configs', { server: 'http://eureka.example:8761/eureka/' });
    mockResponses((url, init) => {
      expect(url.pathname).toBe('/eureka/apps');
      expect((init.headers as Record<string, string>).accept).toContain('application/xml');
      return response('<applications><application><name>PAY&amp;MENTS</name><instance><instanceId>i-1</instanceId><hostName>2001:db8::2</hostName><port enabled="true">9100</port><securePort enabled="false">9443</securePort><metadata><owner>team&#x31;</owner><invalid><x/></invalid></metadata><dataCenterInfo><name>zone-1</name><metadata><rack>r1</rack></metadata></dataCenterInfo></instance><instance><instanceId>i-2</instanceId><hostName>api.example</hostName><metadata><empty/></metadata></instance></application></applications>', {
        headers: { 'content-type': 'application/xml; charset=utf-8' },
      });
    });
    const discovery = new EurekaDiscovery(config);
    const groups = await discovery.read(new AbortController().signal);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.targets).toEqual(['[2001:db8::2]:9100']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_eureka_app_name: 'PAY&MENTS',
      __meta_eureka_app_instance_port_enabled: 'true',
      __meta_eureka_app_instance_secure_port_enabled: 'false',
      __meta_eureka_app_instance_metadata_owner: 'team1',
      __meta_eureka_app_instance_datacenterinfo_metadata_rack: 'r1',
    });
    expect(groups[1]?.targets).toEqual(['api.example:80']);
    await discovery.close();
  });

  test('parses JSON variants and rejects malformed XML or incomplete payloads', async () => {
    const config = sdConfig('eureka_sd_configs', { server: 'http://eureka.example:8761' });
    mockResponses(() => response(JSON.stringify({ applications: { application: { name: 'one', instance: { hostName: 'one.example', port: { '$': '8080', '@enabled': true } } } } }), {
      headers: { 'content-type': 'application/json' },
    }));
    await expect(new EurekaDiscovery(config).read(new AbortController().signal)).resolves.toMatchObject([
      { targets: ['one.example:8080'] },
    ]);
    mockResponses(() => response('<applications>&#x1;</applications>', { headers: { 'content-type': 'application/xml' } }));
    await expect(new EurekaDiscovery(config).read(new AbortController().signal)).rejects.toThrow('invalid XML');
    mockResponses(() => response('{', { headers: { 'content-type': 'application/json' } }));
    await expect(new EurekaDiscovery(config).read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    mockResponses(() => response(JSON.stringify({ applications: {} }), { headers: { 'content-type': 'application/json' } }));
    await expect(new EurekaDiscovery(config).read(new AbortController().signal)).resolves.toEqual([]);
    mockResponses(() => response(JSON.stringify({}), { headers: { 'content-type': 'application/json' } }));
    await expect(new EurekaDiscovery(config).read(new AbortController().signal)).rejects.toThrow('must include applications');
  });
});

describe('Marathon discovery API', () => {
  test('builds targets for mapped ports and container networks and rotates after fallback', async () => {
    const config = sdConfig('marathon_sd_configs', {
      servers: ['http://marathon-down.example', 'http://marathon-up.example'], auth_token: 'abc',
    });
    let requests = 0;
    mockResponses((url, init) => {
      requests += 1;
      expect(url.pathname).toBe('/v2/apps/');
      expect(url.searchParams.get('embed')).toBe('apps.tasks');
      expect((init.headers as Record<string, string>).authorization).toBe('token=abc');
      if (url.hostname === 'marathon-down.example') {return response('maintenance', { status: 503 });}
      return response(JSON.stringify({ apps: [
        {
          id: '/api', labels: { 'team/name': 'platform' }, container: { docker: { image: 'api:v1', portMappings: [{ hostPort: 0, containerPort: 8080, labels: { 'port/name': 'metrics' } }] } },
          tasks: [{ id: 'task-1', host: 'node.example', ports: [32100] }],
        },
        {
          id: '/worker', networks: [{ mode: 'container' }], container: { portMappings: [{ containerPort: 9090, labels: { kind: 'http' } }] },
          tasks: [{ id: 'task-2', host: 'ignored', ipAddresses: [{ ipAddress: '2001:db8::3' }], ports: [9091] }],
        },
        { id: '/empty', portDefinitions: [{ port: 65536 }], tasks: [{ host: 'node.example', ports: [0] }] },
      ] }));
    });
    const discovery = new MarathonDiscovery(config);
    const groups = await discovery.read(new AbortController().signal);
    expect(groups.map((group) => group.targets[0])).toEqual(['node.example:32100', '[2001:db8::3]:9090']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_marathon_app: '/api',
      __meta_marathon_image: 'api:v1',
      __meta_marathon_app_label_team_name: 'platform',
      __meta_marathon_port_mapping_label_port_name: 'metrics',
    });
    expect(groups[1]?.labels.__meta_marathon_task).toBe('task-2');
    expect(requests).toBe(2);
    await discovery.read(new AbortController().signal);
    expect(requests).toBe(4);
    await discovery.close();
  });

  test('reports aggregate errors for invalid JSON or invalid response structure', async () => {
    const config = sdConfig('marathon_sd_configs', { servers: ['http://marathon.example'] });
    mockResponses(() => response('{'));
    await expect(new MarathonDiscovery(config).read(new AbortController().signal)).rejects.toThrow('any configured server');
    mockResponses(() => response('{}'));
    await expect(new MarathonDiscovery(config).read(new AbortController().signal)).rejects.toThrow('any configured server');
    mockResponses(() => response('down', { status: 401 }));
    await expect(new MarathonDiscovery(config).read(new AbortController().signal)).rejects.toThrow('any configured server');
  });

  test('uses task ports when app port definitions are absent or incomplete', async () => {
    const config = sdConfig('marathon_sd_configs', { servers: ['http://marathon.example'] });
    mockResponses(() => response(JSON.stringify({ apps: [
      null,
      {
        id: '/task-ports', labels: { 'odd/name': {} }, tasks: [
          { id: 'no-host', host: '', ports: [9100] },
          { id: 'fallback-port', host: 'task.example', ports: ['invalid', 9110] },
        ],
      },
      {
        id: '/required-ports', requirePorts: true,
        portDefinitions: [{ port: 9160 }, { port: 'invalid' }],
        tasks: [{ id: 'required', host: 'required.example', ports: [9170, 9180] }],
      },
      {
        id: '/container-fallback', networks: [{ mode: 'container' }], portDefinitions: [{}],
        tasks: [{ id: 'container', host: 'fallback.example', ipAddresses: [{}], ports: [9130] }],
      },
      {
        id: '/mismatched-definitions', portDefinitions: [{}, {}],
        tasks: [{ id: 'mismatch', host: 'mismatch.example', ports: [9150] }],
      },
      {
        id: '/invalid-mappings', networks: [{ mode: 'container' }],
        container: { portMappings: [{ containerPort: 'invalid', labels: { 'mapping/name': 'bad' } }] },
        tasks: [{ id: 'mapping', host: 'mapping.example', ipAddresses: [{ ipAddress: '2001:db8::4' }], ports: [9140] }],
      },
      { id: '/invalid-shapes', container: { portMappings: 'invalid', docker: { portMappings: {} } }, portDefinitions: 'invalid', tasks: 'invalid' },
    ] })));

    const groups = await new MarathonDiscovery(config).read(new AbortController().signal);

    expect(groups.map(({ targets }) => targets[0])).toEqual([
      'task.example:9110',
      'required.example:9160',
      'required.example:9180',
      'fallback.example:9130',
      '[2001:db8::4]:9140',
    ]);
    expect(groups[0]?.labels.__meta_marathon_app_label_odd_name).toBe('');
    expect(groups[4]?.labels.__meta_marathon_port_mapping_label_mapping_name).toBe('bad');
  });

  test('reads auth tokens from files and handles empty or invalid runtime tokens', async () => {
    const baseDirectory = mkdtempSync(join(tmpdir(), 'prometheus-ts-marathon-'));
    try {
      const config = sdConfig('marathon_sd_configs', {
        servers: ['http://marathon.example'], auth_token_file: 'token.txt',
      });
      writeFileSync(join(baseDirectory, 'token.txt'), ' file-token \n');
      await expect(validateMarathonSdConfig(config, baseDirectory)).resolves.toBeUndefined();

      mockResponses((_url, init) => {
        expect((init.headers as Record<string, string>).authorization).toBe('token=file-token');
        return response('{"apps":[]}');
      });
      const discovery = new MarathonDiscovery(config, baseDirectory);
      await expect(discovery.read(new AbortController().signal)).resolves.toEqual([]);
      await discovery.close();
    } finally {
      rmSync(baseDirectory, { recursive: true, force: true });
    }

    const base = sdConfig('marathon_sd_configs', { servers: ['http://marathon.example'] });
    const noTokenDiscovery = new MarathonDiscovery(base);
    await noTokenDiscovery.validate();
    await noTokenDiscovery.close();
    const emptyToken = { ...base, authToken: '' };
    mockResponses((_url, init) => {
      expect(init.headers).not.toHaveProperty('authorization');
      return response('{"apps":[]}');
    });
    await expect(new MarathonDiscovery(emptyToken).read(new AbortController().signal)).resolves.toEqual([]);

    const invalidToken = { ...base, authToken: 'invalid\ntoken' };
    await expect(new MarathonDiscovery(invalidToken).read(new AbortController().signal)).rejects.toThrow('line break');
  });

  test('skips sparse servers, handles failed bodies and aborts requests', async () => {
    const base = sdConfig('marathon_sd_configs', { servers: ['http://marathon.example'] });
    const sparseServers = { ...base, servers: [undefined, 'http://marathon.example'] };
    mockResponses((url) => {
      expect(url.hostname).toBe('marathon.example');
      return response('{"apps":[]}');
    });
    await expect(new MarathonDiscovery(sparseServers).read(new AbortController().signal)).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);

    mockResponses(() => ({
      ok: false,
      status: 503,
      text: () => Promise.reject(new Error('body unavailable')),
    }) as unknown as Response);
    await expect(new MarathonDiscovery(base).read(new AbortController().signal)).rejects.toThrow('any configured server');

    request.mockRejectedValueOnce('transport failed');
    await expect(new MarathonDiscovery(base).read(new AbortController().signal))
      .rejects.toMatchObject({ errors: [{ message: 'transport failed' }] });

    const alreadyAborted = { aborted: true, reason: undefined } as unknown as AbortSignal;
    await expect(new MarathonDiscovery(base).read(alreadyAborted)).rejects.toThrow('Marathon discovery was aborted');

    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'reason', { value: undefined });
    mockResponses(() => {
      controller.abort();
      throw new Error('in-flight request failed');
    });
    await expect(new MarathonDiscovery(base).read(controller.signal)).rejects.toThrow('in-flight request failed');
  });
});

describe('PuppetDB discovery API', () => {
  test('posts its query and flattens scalar, array and nested parameters', async () => {
    const config = sdConfig('puppetdb_sd_configs', {
      url: 'http://puppetdb.example:8081/base', query: 'nodes[certname] == "api"', include_parameters: true, port: 8139,
    });
    mockResponses((url, init) => {
      expect(url.pathname).toBe('/base/pdb/query/v4');
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({ 'content-type': 'application/json' });
      expect(JSON.parse(String(init.body))).toEqual({ query: config.query });
      return response(JSON.stringify([{
        certname: 'api.example', resource: 'file', type: 'File', title: '/etc/app', exported: true, file: 'manifest.pp', environment: 'prod',
        tags: ['managed', 'web'], parameters: { owner: 'platform', enabled: true, retries: 3, values: ['a', 2, false, {}], nested: { 'rack/name': 'r1' }, ignored: {} },
      }]), { headers: { 'content-type': 'application/json; charset=utf-8' } });
    });
    const groups = await new PuppetDbDiscovery(config).read(new AbortController().signal);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.targets).toEqual(['api.example:8139']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_puppetdb_exported: 'true',
      __meta_puppetdb_tags: ',managed,web,',
      __meta_puppetdb_parameter_owner: 'platform',
      __meta_puppetdb_parameter_enabled: 'true',
      __meta_puppetdb_parameter_values: ',a,2,false,',
      __meta_puppetdb_parameter_nested_rack_name: 'r1',
    });
  });

  test('rejects unsupported content types, invalid JSON and non-object resources', async () => {
    const config = sdConfig('puppetdb_sd_configs', { url: 'http://puppetdb.example:8081', query: 'nodes' });
    mockResponses(() => response('[]'));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('unsupported content type');
    mockResponses(() => new Response(null, { headers: { 'content-type': 'text/plain' } }));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('unsupported content type');
    mockResponses(() => response('{', { headers: { 'content-type': 'application/json' } }));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    mockResponses(() => response('[null]', { headers: { 'content-type': 'application/json' } }));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('must be an object');
    mockResponses(() => response('{}', { headers: { 'content-type': 'application/json' } }));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('resource array');
    mockResponses(() => response('busy', { status: 500 }));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 500');
    mockResponses(() => response('', { status: 500 }));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 500');
    mockResponses(() => ({
      status: 500,
      text: vi.fn().mockRejectedValue(new Error('response body read failed')),
    } as unknown as Response));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 500');
    mockResponses(() => ({
      status: 200,
      headers: new Headers(),
      body: { cancel: vi.fn().mockRejectedValue(new Error('body cancel failed')) },
    } as unknown as Response));
    await expect(new PuppetDbDiscovery(config).read(new AbortController().signal)).rejects.toThrow('unsupported content type');
  });

  test('formats IPv6 resources and omits empty optional tags and parameters', async () => {
    const config = sdConfig('puppetdb_sd_configs', {
      url: 'http://puppetdb.example:8081', query: 'nodes', include_parameters: true, port: 8139,
    });
    mockResponses(() => response(JSON.stringify([
      {
        certname: '2001:db8::8', tags: [], parameters: {
          empty: [], nested: {}, unsupported: [null, {}], owner: 'platform',
        },
      },
      { certname: 'api.example', tags: 'not-an-array', parameters: null },
    ]), { headers: { 'content-type': 'application/json' } }));
    const groups = await new PuppetDbDiscovery(config).read(new AbortController().signal);

    expect(groups.map(({ targets }) => targets[0])).toEqual(['[2001:db8::8]:8139', 'api.example:8139']);
    expect(groups[0]?.labels).toMatchObject({ __meta_puppetdb_parameter_owner: 'platform' });
    expect(groups[0]?.labels).not.toHaveProperty('__meta_puppetdb_tags');
    expect(groups[1]?.labels).not.toHaveProperty('__meta_puppetdb_tags');
    expect(groups[1]?.labels).not.toHaveProperty('__meta_puppetdb_parameter_owner');

    const withoutParameters = sdConfig('puppetdb_sd_configs', {
      url: 'http://puppetdb.example:8081', query: 'nodes', port: 8139,
    });
    mockResponses(() => response(JSON.stringify([{ certname: 'api.example', parameters: { owner: 'platform' } }]), {
      headers: { 'content-type': 'application/json' },
    }));
    const group = await new PuppetDbDiscovery(withoutParameters).read(new AbortController().signal);
    expect(group[0]?.labels).not.toHaveProperty('__meta_puppetdb_parameter_owner');
  });
});

describe('Kuma MADS discovery API', () => {
  test('posts xDS requests, decodes targets and reuses a not-modified response', async () => {
    const config = sdConfig('kuma_sd_configs', { server: 'http://kuma.example:5681/mesh/', client_id: 'prom-1', fetch_timeout: '1s' });
    const bodies: Record<string, unknown>[] = [];
    mockResponses((url, init) => {
      expect(url.pathname).toBe('/mesh/v3/discovery:monitoringassignments');
      expect(url.searchParams.get('fetch-timeout')).toBe('1s');
      expect(init.method).toBe('POST');
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (bodies.length === 1) {return response(JSON.stringify({
        versionInfo: 'v1', nonce: 'n1', typeUrl: 'type.googleapis.com/kuma.observability.v1.MonitoringAssignment',
        resources: [{
          '@type': 'type.googleapis.com/kuma.observability.v1.MonitoringAssignment', mesh: 'default', service: 'api', labels: { zone: 'west/1' },
          targets: [
            { name: 'dp-1', address: '[2001:db8::4]:9901', scheme: 'https', metricsPath: '/stats', labels: { owner: 'platform' } },
            { name: 'missing-address' },
          ],
        }],
      }));}
      return new Response(null, { status: 304 });
    });
    const discovery = new KumaDiscovery(config);
    const first = await discovery.read(new AbortController().signal);
    expect(first).toHaveLength(1);
    expect(first[0]?.labels).toMatchObject({
      __address__: '[2001:db8::4]:9901',
      __scheme__: 'https',
      __metrics_path__: '/stats',
      __meta_kuma_mesh: 'default',
      __meta_kuma_label_zone: 'west/1',
      __meta_kuma_label_owner: 'platform',
    });
    await expect(discovery.read(new AbortController().signal)).resolves.toBe(first);
    expect(bodies[1]).toMatchObject({ versionInfo: 'v1', responseNonce: 'n1', node: { id: 'prom-1' } });
    await discovery.close();
  });

  test('rejects invalid JSON, response types and resource shapes', async () => {
    const config = sdConfig('kuma_sd_configs', { server: 'http://kuma.example:5681' });
    mockResponses(() => response('{'));
    await expect(new KumaDiscovery(config).read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    mockResponses(() => response(JSON.stringify({ typeUrl: 'other' })));
    await expect(new KumaDiscovery(config).read(new AbortController().signal)).rejects.toThrow('unexpected resource type URL');
    mockResponses(() => response(JSON.stringify({ typeUrl: 'type.googleapis.com/kuma.observability.v1.MonitoringAssignment', resources: {} })));
    await expect(new KumaDiscovery(config).read(new AbortController().signal)).rejects.toThrow('resources must be an array');
    mockResponses(() => response('unavailable', { status: 503 }));
    await expect(new KumaDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 503');
  });

  test('covers empty host fallback, fractional timeout and optional response fields', async () => {
    const config = {
      ...sdConfig('kuma_sd_configs', {
        server: 'http://kuma.example:5681', client_id: 'configured-client', fetch_timeout: '1501ms',
      }),
      clientId: '',
    };
    const requestBodies: Record<string, unknown>[] = [];
    mockResponses((url, init) => {
      expect(url.searchParams.get('fetch-timeout')).toBe('1501ms');
      requestBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return response(JSON.stringify({
        typeUrl: 'type.googleapis.com/kuma.observability.v1.MonitoringAssignment',
        resources: null,
      }));
    });
    vi.mocked(hostname).mockReturnValueOnce('');
    const discovery = new KumaDiscovery(config);
    await expect(discovery.read(new AbortController().signal)).resolves.toEqual([]);
    expect(requestBodies[0]).toMatchObject({ versionInfo: '', responseNonce: '', node: { id: 'prometheus' } });
    await discovery.close();
  });

  test('rejects malformed xDS resources and malformed monitoring assignments', async () => {
    const config = sdConfig('kuma_sd_configs', { server: 'http://kuma.example:5681' });
    const typeUrl = 'type.googleapis.com/kuma.observability.v1.MonitoringAssignment';
    const signal = new AbortController().signal;
    const read = async (payload: unknown): Promise<unknown> => {
      mockResponses(() => response(JSON.stringify(payload)));
      const discovery = new KumaDiscovery(config);
      try {
        return await discovery.read(signal);
      } finally {
        await discovery.close();
      }
    };
    const invalidResponses: Array<[unknown, string]> = [
      [null, 'DiscoveryResponse must be an object'],
      [[], 'DiscoveryResponse must be an object'],
      [{ typeUrl: null }, 'unexpected resource type URL'],
      [{ typeUrl: typeUrl, versionInfo: 1 }, 'versionInfo must be a string'],
      [{ typeUrl, nonce: false }, 'nonce must be a string'],
      [{ typeUrl, resources: {} }, 'resources must be an array'],
      [{ typeUrl, resources: ['bad'] }, 'resources[0] must be an object'],
      [{ typeUrl, resources: [{ '@type': null }] }, 'unexpected type URL'],
      [{ typeUrl, resources: [{ '@type': 'other' }] }, 'unexpected type URL'],
      [{ typeUrl, resources: [{ '@type': typeUrl, mesh: 1 }] }, 'MonitoringAssignment.mesh must be a string'],
      [{ typeUrl, resources: [{ '@type': typeUrl, service: null, labels: [] }] }, 'MonitoringAssignment.labels must be an object'],
      [{ typeUrl, resources: [{ '@type': typeUrl, labels: { owner: 1 } }] }, 'labels.owner must be a string'],
      [{ typeUrl, resources: [{ '@type': typeUrl, targets: {} }] }, 'targets must be an array'],
      [{ typeUrl, resources: [{ '@type': typeUrl, targets: [null] }] }, 'targets[0] must be an object'],
      [{ typeUrl, resources: [{ '@type': typeUrl, targets: [{ name: 1 }] }] }, 'targets[0].name must be a string'],
      [{ typeUrl, resources: [{ '@type': typeUrl, targets: [{ address: 1 }] }] }, 'targets[0].address must be a string'],
      [{ typeUrl, resources: [{ '@type': typeUrl, targets: [{ address: 'host:9090', scheme: 1 }] }] }, 'targets[0].scheme must be a string'],
      [{ typeUrl, resources: [{ '@type': typeUrl, targets: [{ address: 'host:9090', metricsPath: 1 }] }] }, 'targets[0].metricsPath must be a string'],
      [{ typeUrl, resources: [{ '@type': typeUrl, targets: [{ address: 'host:9090', labels: 'bad' }] }] }, 'targets[0].labels must be an object'],
      [{ typeUrl, resources: [{ '@type': typeUrl, targets: [{ address: 'host:9090', labels: { owner: null } }] }] }, 'labels.owner must be a string'],
    ];
    for (const [payload, message] of invalidResponses) {
      await expect(read(payload)).rejects.toThrow(message);
    }
    await expect(read({ typeUrl, resources: [{ '@type': typeUrl, targets: null }] })).resolves.toEqual([]);
    await expect(read({ typeUrl, resources: [{ '@type': typeUrl, targets: [{ name: null, address: null }] }] }))
      .resolves.toEqual([]);
    await expect(read({ typeUrl, resources: [{ '@type': typeUrl, targets: [{ address: 'host:9090', metricsPath: null }] }] }))
      .resolves.toMatchObject([{ labels: { __metrics_path__: '' } }]);
  });

  test('reports non-Error JSON parser failures and empty error bodies', async () => {
    const config = sdConfig('kuma_sd_configs', { server: 'http://kuma.example:5681' });
    const parse = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => { throw 'parser unavailable'; });
    mockResponses(() => response('not parsed'));
    const discovery = new KumaDiscovery(config);
    await expect(discovery.read(new AbortController().signal)).rejects.toThrow('invalid JSON: parser unavailable');
    parse.mockRestore();
    await discovery.close();

    mockResponses(() => response('', { status: 503 }));
    const failedEndpoint = new KumaDiscovery(config);
    await expect(failedEndpoint.read(new AbortController().signal)).rejects.toThrow('Kuma MADS API returned HTTP 503');
    await failedEndpoint.close();
  });
});

describe('Docker API discovery', () => {
  test('maps container ports and networks and covers swarm services, tasks and nodes', async () => {
    const dockerConfig = sdConfig('docker_sd_configs', { host: 'http://docker.example:2375', filters: [{ name: 'status', values: ['running'] }] });
    mockResponses((url) => {
      if (url.pathname === '/containers/json') {
        expect(JSON.parse(url.searchParams.get('filters') ?? '{}')).toEqual({ status: ['running'] });
        return response(JSON.stringify([
          {
            Id: 'c1', Names: ['/api'], Image: 'api:v1', ImageID: 'sha256:api', HostConfig: { NetworkMode: 'bridge' }, Labels: { 'team/name': 'platform' },
            NetworkSettings: { Networks: { app: { NetworkID: 'n1', IPAddress: '192.0.2.20' }, other: { NetworkID: 'n2', GlobalIPv6Address: '2001:db8::5' } } },
            Ports: [{ Type: 'tcp', PrivatePort: 9090, PublicPort: 19090, IP: '0.0.0.0' }, { Type: 'udp', PrivatePort: 9999 }],
          },
          { Id: 'c2', Names: ['/host'], HostConfig: { NetworkMode: 'host' }, NetworkSettings: { Networks: { host: { NetworkID: 'n1' } } }, Ports: [] },
          { Id: 'c3', Names: [], NetworkSettings: { Networks: {} }, Ports: [] },
        ]));
      }
      return response(JSON.stringify([{ Id: 'n1', Name: 'app', Scope: 'local', Internal: false, Ingress: true, Labels: { 'team/name': 'platform' } }]));
    });
    const docker = new DockerDiscovery(dockerConfig);
    const groups = await docker.read(new AbortController().signal);
    expect(groups.map((group) => group.targets[0])).toEqual(['192.0.2.20:9090', 'localhost']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_docker_container_name: '/api',
      __meta_docker_container_image_id: 'sha256:api',
      __meta_docker_container_label_team_name: 'platform',
      __meta_docker_network_label_team_name: 'platform',
      __meta_docker_port_public: '19090',
    });
    await docker.close();

    const swarmConfig = (role: 'services' | 'tasks' | 'nodes') => sdConfig('dockerswarm_sd_configs', {
      host: 'http://docker.example:2375', role, port: 7946,
    });
    mockResponses((url) => {
      if (url.pathname === '/services') {return response(JSON.stringify([{
        ID: 's1', UpdateStatus: { State: 'updating' }, Spec: { Name: 'api', Mode: { Replicated: { Replicas: 2 } }, Labels: { team: 'platform' }, TaskTemplate: { ContainerSpec: { Hostname: 'api-1', Image: 'api:v2' } } },
        Endpoint: { VirtualIPs: [{ NetworkID: 'n1', Addr: '10.0.0.1/24' }], Ports: [{ Protocol: 'tcp', PublishedPort: 9090, Name: 'metrics', PublishMode: 'ingress' }] },
      }]));}
      if (url.pathname === '/networks') {return response(JSON.stringify([{ Id: 'n1', Name: 'ingress', Scope: 'swarm' }]));}
      if (url.pathname === '/nodes') {return response(JSON.stringify([
        {
          ID: 'node1', Spec: { Role: 'manager', Availability: 'active', Labels: { zone: 'west' } },
          Description: { Hostname: 'swarm-1', Platform: { Architecture: 'amd64', OS: 'linux' }, Engine: { EngineVersion: '27' } },
          Status: { Addr: '192.0.2.50', State: 'ready' }, ManagerStatus: { Leader: true, Reachability: 'reachable', Addr: '192.0.2.50:2377' },
        },
        { ID: 'node2', Status: { Addr: '192.0.2.51', State: 'ready' } },
      ]));}
      return response(JSON.stringify([{
        ID: 't1', DesiredState: 'running', ServiceID: 's1', NodeID: 'node1', Slot: 1,
        Status: { State: 'running', ContainerStatus: { ContainerID: 'container-1' }, PortStatus: { Ports: [{ Protocol: 'tcp', PublishedPort: 9100, PublishMode: 'host' }, { Protocol: 'udp', PublishedPort: 9200 }] } },
        Spec: { ContainerSpec: { Labels: { app: 'api' } } },
        NetworksAttachments: [{ Network: { ID: 'n1' }, Addresses: ['10.0.0.20/24'] }],
      }]));
    });
    const services = await new DockerSwarmDiscovery(swarmConfig('services')).read(new AbortController().signal);
    expect(services[0]?.targets).toEqual(['10.0.0.1:9090']);
    expect(services[0]?.labels).toMatchObject({
      __meta_dockerswarm_service_mode: 'replicated',
      __meta_dockerswarm_service_endpoint_port_name: 'metrics',
      __meta_dockerswarm_service_updating_status: 'updating',
    });
    const nodes = await new DockerSwarmDiscovery(swarmConfig('nodes')).read(new AbortController().signal);
    expect(nodes[0]?.targets).toEqual(['192.0.2.50:7946']);
    expect(nodes[0]?.labels).toMatchObject({ __meta_dockerswarm_node_manager_leader: 'true', __meta_dockerswarm_node_engine_version: '27' });
    expect(nodes[1]?.labels.__meta_dockerswarm_node_manager_leader).toBeUndefined();
    const tasks = await new DockerSwarmDiscovery(swarmConfig('tasks')).read(new AbortController().signal);
    expect(tasks.map((group) => group.targets[0])).toEqual(['192.0.2.50:9100', '10.0.0.20:9090']);
    expect(tasks[1]?.labels).toMatchObject({ __meta_dockerswarm_task_container_id: 'container-1', __meta_dockerswarm_service_name: 'api', __meta_dockerswarm_network_name: 'ingress' });
  });

  test('rejects malformed Docker response payloads and bad network CIDRs', async () => {
    const dockerConfig = sdConfig('docker_sd_configs', { host: 'http://docker.example:2375' });
    mockResponses(() => response('{'));
    await expect(new DockerDiscovery(dockerConfig).read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    mockResponses(() => response('{}'));
    await expect(new DockerDiscovery(dockerConfig).read(new AbortController().signal)).rejects.toThrow('must be an array');
    const swarmConfig = sdConfig('dockerswarm_sd_configs', { host: 'http://docker.example:2375', role: 'services' });
    mockResponses((url) => url.pathname === '/services'
      ? response(JSON.stringify([{ Endpoint: { VirtualIPs: [{ Addr: 'not-an-ip/24' }] } }]))
      : response('[]'));
    await expect(new DockerSwarmDiscovery(swarmConfig).read(new AbortController().signal)).rejects.toThrow('invalid network address');
  });

  test('validates Docker response records and reports terminal API errors', async () => {
    const config = sdConfig('docker_sd_configs', { host: 'http://docker.example:2375' });
    mockResponses((url) => url.pathname === '/containers/json' ? response('[null]') : response('[]'));
    await expect(new DockerDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('Moby API response[0] must be an object');

    mockResponses((url) => url.pathname === '/containers/json'
      ? response('access denied', { status: 400 })
      : response('[]'));
    await expect(new DockerDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('Moby API returned HTTP 400: access denied');

    const unreadable = response('ignored', { status: 400 });
    vi.spyOn(unreadable, 'text').mockRejectedValue(new Error('body unavailable'));
    mockResponses((url) => url.pathname === '/containers/json' ? unreadable : response('[]'));
    await expect(new DockerDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('Moby API returned HTTP 400');

    const pathConfig = sdConfig('docker_sd_configs', { host: 'http://docker.example:2375/api/v1' });
    mockResponses((url) => {
      expect(url.pathname).toMatch(/^\/api\/v1\//u);
      return response('[]');
    });
    await new DockerDiscovery(pathConfig).read(new AbortController().signal);

    const socketConfig = sdConfig('docker_sd_configs', { host: 'unix:///var/run/docker.sock' });
    mockResponses((url) => {
      expect(url.origin).toBe('http://localhost');
      return response('[]');
    });
    await new DockerDiscovery(socketConfig).read(new AbortController().signal);
  });

  test('validates Docker clients and closes them after validation failures', async () => {
    const dockerConfig = sdConfig('docker_sd_configs', { host: 'http://docker.example:2375' });
    const swarmConfig = sdConfig('dockerswarm_sd_configs', { host: 'http://docker.example:2375', role: 'nodes' });
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);

    await expect(validateDockerSdConfig(dockerConfig, process.cwd())).resolves.toBeUndefined();
    await expect(validateDockerSwarmSdConfig(swarmConfig, process.cwd())).resolves.toBeUndefined();
    expect(validate).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);

    const failure = new Error('Docker client configuration rejected');
    validate.mockRejectedValueOnce(failure);
    await expect(validateDockerSdConfig(dockerConfig, process.cwd())).rejects.toBe(failure);
    expect(close).toHaveBeenCalledTimes(3);
    validate.mockRestore();
    close.mockRestore();
  });

  test('honors Docker retry headers, retry limits, and cancellation', async () => {
    const config = sdConfig('docker_sd_configs', { host: 'http://docker.example:2375' });
    for (const headers of [
      { 'retry-after': '0' },
      { 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' },
      {},
    ]) {
      let attempts = 0;
      mockResponses((url) => {
        if (url.pathname !== '/containers/json') {return response('[]');}
        attempts += 1;
        if (attempts !== 1) {return response('[]');}
        const retry = response('retry body', { status: 503, headers });
        if (Object.keys(headers).length === 0) {
          expect(retry.headers.get('retry-after')).toBeNull();
          vi.spyOn(retry.body!, 'cancel').mockRejectedValue(new Error('body cancellation failed'));
        }
        return retry;
      });
      const discovery = new DockerDiscovery(config);
      try {
        await discovery.read(new AbortController().signal);
        expect(attempts).toBe(2);
      } finally {
        await discovery.close();
      }
    }

    let statusAttempts = 0;
    mockResponses((url) => {
      if (url.pathname !== '/containers/json') {return response('[]');}
      statusAttempts += 1;
      return response(null, { status: 429, headers: { 'retry-after': '0' } });
    });
    await expect(new DockerDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 429');
    expect(statusAttempts).toBe(4);

    request.mockClear();
    request.mockRejectedValue(new Error('socket disconnected'));
    const nodeConfig = sdConfig('dockerswarm_sd_configs', { host: 'http://docker.example:2375', role: 'nodes' });
    await expect(new DockerSwarmDiscovery(nodeConfig).read(new AbortController().signal)).rejects.toThrow('socket disconnected');
    expect(request).toHaveBeenCalledTimes(4);

    const controller = new AbortController();
    mockResponses((url) => {
      if (url.pathname === '/containers/json') {
        setTimeout(() => controller.abort(null), 0);
        return response(null, { status: 503, headers: { 'retry-after': '30' } });
      }
      return response('[]');
    });
    await expect(new DockerDiscovery(config).read(controller.signal)).rejects.toThrow('Moby discovery was aborted');

    const preAborted = new AbortController();
    mockResponses((url) => {
      if (url.pathname === '/containers/json') {
        preAborted.abort(null);
        return response(null, { status: 503, headers: { 'retry-after': '0' } });
      }
      return response('[]');
    });
    await expect(new DockerDiscovery(config).read(preAborted.signal)).rejects.toThrow('Moby discovery was aborted');
  });

  test('retries transient Docker API responses and inherits container network settings', async () => {
    const config = sdConfig('docker_sd_configs', {
      host: 'http://docker.example:2375', port: 9100, match_first_network: true,
    });
    let containerAttempts = 0;
    mockResponses((url) => {
      if (url.pathname === '/containers/json') {
        containerAttempts += 1;
        if (containerAttempts === 1) {return response('temporarily unavailable', {
          status: 503, headers: { 'retry-after': 'invalid' },
        });}
        return response(JSON.stringify([
          {
            Id: 'parent', Names: ['/parent'], HostConfig: { NetworkMode: 'bridge' },
            NetworkSettings: { Networks: {
              z: { NetworkID: 'network-z', IPAddress: '192.0.2.8' },
              a: { NetworkID: 'network-a', GlobalIPv6Address: '2001:db8::8' },
            } },
          },
          {
            Id: 'child', Names: ['/child'], HostConfig: { NetworkMode: 'container:parent' },
            Ports: [{ Type: 'tcp', PrivatePort: 9100 }, { Type: 'tcp', PrivatePort: 70_000 }],
          },
          { Id: 'orphan', Names: ['/orphan'], ImageID: 'sha256:orphan', HostConfig: { NetworkMode: 'bridge' },
            NetworkSettings: { Networks: { missing: { NetworkID: 'missing-network', IPAddress: '192.0.2.99' } } } },
          { Id: 'empty-reference', Names: ['/empty'], HostConfig: { NetworkMode: 'container:' }, NetworkSettings: { Networks: {} } },
          { Id: 'missing-reference', Names: ['/missing'], HostConfig: { NetworkMode: 'container:not-found' }, NetworkSettings: { Networks: {} } },
          { Id: 'cycle', Names: ['/cycle'], HostConfig: { NetworkMode: 'container:cycle' }, NetworkSettings: { Networks: {} } },
        ]));
      }
      return response(JSON.stringify([{ Id: 'network-a', Name: 'private' }, { Id: 'network-z', Name: 'public' }]));
    });
    const discovery = new DockerDiscovery(config);
    try {
      const groups = await discovery.read(new AbortController().signal);
      expect(containerAttempts).toBe(2);
      expect(groups.map(({ targets }) => targets[0])).toEqual([
        '[2001:db8::8]:9100', '[2001:db8::8]:9100', '192.0.2.99:9100',
      ]);
      expect(groups[1]?.labels).toMatchObject({
        __meta_docker_container_id: 'child', __meta_docker_container_network_mode: 'container:parent',
        __meta_docker_network_name: 'private',
      });
      expect(groups[2]?.labels.__meta_docker_network_name).toBeUndefined();
    } finally {
      await discovery.close();
    }
  });

  test('uses Swarm global-service and unpublished-task fallback targets', async () => {
    const serviceConfig = sdConfig('dockerswarm_sd_configs', {
      host: 'http://docker.example:2375', role: 'services', port: 7946,
    });
    mockResponses((url) => url.pathname === '/services'
      ? response(JSON.stringify([{
        ID: 'global-service', Spec: { Name: 'worker', Mode: { Global: {} } },
        Endpoint: { VirtualIPs: [{ NetworkID: 'n1', Addr: '10.0.0.9/24' }], Ports: [{ Protocol: 'udp', PublishedPort: 9090 }] },
      }]))
      : response(JSON.stringify([])));
    const services = await new DockerSwarmDiscovery(serviceConfig).read(new AbortController().signal);
    expect(services[0]?.targets).toEqual(['10.0.0.9:7946']);
    expect(services[0]?.labels.__meta_dockerswarm_service_mode).toBe('global');

    const taskConfig = sdConfig('dockerswarm_sd_configs', {
      host: 'http://docker.example:2375', role: 'tasks', port: 7947,
    });
    mockResponses((url) => {
      if (url.pathname === '/services') {return response(JSON.stringify([{
        ID: 'service-without-tcp', Endpoint: { Ports: [{ Protocol: 'udp', PublishedPort: 53 }] },
      }]));}
      if (url.pathname === '/tasks') {return response(JSON.stringify([
        {
          ID: 'task', DesiredState: 'running', ServiceID: 'service-without-tcp', NodeID: 'node',
          NetworksAttachments: [{ Network: { ID: 'n1' }, Addresses: ['2001:db8::9/64'] }],
        },
        {
          ID: 'unindexed-task', ServiceID: 'missing-service', NodeID: 'missing-node',
          Status: { PortStatus: { Ports: [{ Protocol: 'tcp', PublishedPort: 9191 }] } },
          NetworksAttachments: [{ Network: { ID: 'missing-network' }, Addresses: ['10.0.0.99'] }],
        },
      ]));}
      return response(JSON.stringify([{
        ID: 'node', Spec: { Role: 'worker' }, Status: { Addr: '192.0.2.10', State: 'ready' },
      }]));
    });
    const tasks = await new DockerSwarmDiscovery(taskConfig).read(new AbortController().signal);
    expect(tasks.map(({ targets }) => targets[0])).toEqual(['[2001:db8::9]:7947', ':9191', '10.0.0.99:7947']);
  });
});

describe('DigitalOcean discovery API', () => {
  test('follows same-origin pages and maps droplets and database connection metadata', async () => {
    const dropletConfig = sdConfig('digitalocean_sd_configs', { role: 'droplets', port: 9100 });
    mockResponses((url) => {
      expect(url.hostname).toBe('api.digitalocean.com');
      if (url.pathname === '/v2/droplets' && url.searchParams.get('page') === '1') {
        return response(JSON.stringify({
          droplets: [{ id: 12, name: 'api-1', image: { slug: 'ubuntu-24', name: 'Ubuntu 24' }, region: { slug: 'fra1' }, size_slug: 's-2vcpu', status: 'active', vpc_uuid: 'vpc-1', features: ['monitoring'], tags: ['prod', 'web'], networks: { v4: [{ type: 'private', ip_address: '10.0.0.12' }, { type: 'public', ip_address: '192.0.2.12' }], v6: [{ type: 'public', ip_address: '2001:db8::12' }] } }],
          links: { pages: { next: '/v2/droplets?per_page=100&page=2' } },
        }));
      }
      if (url.pathname === '/v2/droplets') {return response(JSON.stringify({ droplets: [{ id: 13, networks: { v4: [] } }] }));}
      if (url.pathname === '/v2/databases') {return response(JSON.stringify({ databases: [{
        id: 'db-1', name: 'metrics', engine: 'pg', version: '16', status: 'online', region: 'fra1', size: 'db-s', num_nodes: 2,
        private_connection: { host: 'private.db.example' }, connection: { host: 'public.db.example' }, tags: ['team/name'],
      }] }));}
      throw new Error('unexpected DigitalOcean endpoint ' + url);
    });
    const droplets = await new DigitalOceanDiscovery(dropletConfig, process.cwd()).read(new AbortController().signal);
    expect(droplets).toHaveLength(1);
    expect(droplets[0]?.targets).toEqual(['192.0.2.12:9100']);
    expect(droplets[0]?.labels).toMatchObject({
      __meta_digitalocean_private_ipv4: '10.0.0.12',
      __meta_digitalocean_public_ipv6: '2001:db8::12',
      __meta_digitalocean_features: ',monitoring,',
      __meta_digitalocean_tags: ',prod,web,',
    });
    const databaseConfig = sdConfig('digitalocean_sd_configs', { role: 'databases', port: 5432 });
    const databases = await new DigitalOceanDiscovery(databaseConfig, process.cwd()).read(new AbortController().signal);
    expect(databases[0]?.targets).toEqual(['private.db.example:5432']);
    expect(databases[0]?.labels).toMatchObject({
      __meta_digitalocean_db_host: 'public.db.example',
      __meta_digitalocean_db_private_host: 'private.db.example',
      __meta_digitalocean_db_tag_team_name: 'true',
    });
  });

  test('rejects pagination escaping the service API', async () => {
    const config = sdConfig('digitalocean_sd_configs', {});
    mockResponses(() => response(JSON.stringify({ droplets: [], links: { pages: { next: 'https://evil.example/v2/droplets?page=2' } } })));
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal)).rejects.toThrow('outside the API');
  });

  test('rejects failed responses, malformed records and missing resource lists', async () => {
    const config = sdConfig('digitalocean_sd_configs', { role: 'droplets' });
    mockResponses(() => response('rate limited', { status: 429 }));
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal))
      .rejects.toThrow('DigitalOcean droplets API returned HTTP 429: rate limited');

    mockResponses(() => response('[]'));
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal))
      .rejects.toThrow('DigitalOcean droplets API returned invalid JSON');

    mockResponses(() => response(JSON.stringify({})));
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal))
      .rejects.toThrow('must include a droplets sequence');

    mockResponses(() => response(JSON.stringify({ droplets: [null] })));
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal))
      .rejects.toThrow('DigitalOcean droplets[0] must be an object');
  });

  test('maps sparse droplet networks and public or private IPv6 database connections', async () => {
    const dropletConfig = sdConfig('digitalocean_sd_configs', { role: 'droplets', port: 9100 });
    mockResponses(() => response(JSON.stringify({ droplets: [
      {
        networks: {
          v4: [
            { type: 'other', ip_address: '10.0.0.1' }, null, [],
            { type: 'public', ip_address: 42 },
            { type: 'public', ip_address: '192.0.2.31' },
          ],
          v6: { malformed: true },
        },
        image: [],
        region: null,
        features: 7,
        tags: undefined,
      },
      { networks: { v4: 'not-a-list' } },
      { networks: [] },
    ] })));
    const droplets = await new DigitalOceanDiscovery(dropletConfig, process.cwd()).read(new AbortController().signal);
    expect(droplets).toHaveLength(1);
    expect(droplets[0]?.targets).toEqual(['192.0.2.31:9100']);
    expect(droplets[0]?.labels).toMatchObject({
      __meta_digitalocean_droplet_id: '',
      __meta_digitalocean_private_ipv4: '',
      __meta_digitalocean_public_ipv6: '',
      __meta_digitalocean_image: '',
      __meta_digitalocean_region: '',
    });
    expect(droplets[0]?.labels.__meta_digitalocean_features).toBeUndefined();
    expect(droplets[0]?.labels.__meta_digitalocean_tags).toBeUndefined();

    const databaseConfig = sdConfig('digitalocean_sd_configs', { role: 'databases', port: 5432 });
    mockResponses(() => response(JSON.stringify({ databases: [
      { id: 'public-v6', connection: { host: '[2001:db8::42]' }, private_connection: null, tags: [] },
      { private_connection: { host: '2001:db8::43' }, connection: [], num_nodes: 3, tags: 'bad' },
      { id: 'without-host', private_connection: [], connection: null },
    ] })));
    const databases = await new DigitalOceanDiscovery(databaseConfig, process.cwd()).read(new AbortController().signal);
    expect(databases.map((group) => group.targets[0])).toEqual([
      '[2001:db8::42]:5432', '[2001:db8::43]:5432',
    ]);
    expect(databases[0]?.labels).toMatchObject({ __meta_digitalocean_db_num_nodes: '' });
    expect(databases[0]?.labels.__meta_digitalocean_db_private_host).toBeUndefined();
    expect(databases[1]?.labels).toMatchObject({
      __meta_digitalocean_db_private_host: '2001:db8::43',
      __meta_digitalocean_db_num_nodes: '3',
      __meta_digitalocean_db_id: '',
    });
    expect(databases[1]?.labels.__meta_digitalocean_db_host).toBeUndefined();
  });

  test('rejects repeated pages, empty error bodies, and non-Error JSON failures', async () => {
    const config = sdConfig('digitalocean_sd_configs', { role: 'droplets' });
    mockResponses((url) => response(JSON.stringify({
      droplets: [], links: { pages: { next: url.toString() } },
    })));
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal))
      .rejects.toThrow('pagination returned a repeated URL');

    mockResponses(() => response('', { status: 503 }));
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal))
      .rejects.toThrow('DigitalOcean droplets API returned HTTP 503');

    mockResponses(() => ({
      status: 503,
      text: async () => { throw new Error('body stream failed'); },
      json: async () => ({}),
    }) as unknown as Response);
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal))
      .rejects.toThrow('DigitalOcean droplets API returned HTTP 503');

    const invalidJson = {
      status: 200,
      json: async () => { throw 'synthetic JSON failure'; },
      text: async () => '',
    } as unknown as Response;
    mockResponses(() => invalidJson);
    await expect(new DigitalOceanDiscovery(config, process.cwd()).read(new AbortController().signal))
      .rejects.toThrow('DigitalOcean droplets API returned invalid JSON: synthetic JSON failure');
  });

  test('validates DigitalOcean configuration and closes its HTTP client on both outcomes', async () => {
    const config = sdConfig('digitalocean_sd_configs', { role: 'droplets' });
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);
    try {
      await expect(validateDigitalOceanSdConfig(config, process.cwd())).resolves.toBeUndefined();
      expect(validate).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      validate.mockRejectedValueOnce(new Error('DigitalOcean HTTP config rejected'));
      await expect(validateDigitalOceanSdConfig(config, process.cwd())).rejects.toThrow('DigitalOcean HTTP config rejected');
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
      close.mockRestore();
    }
  });
});

describe('Vultr discovery API', () => {
  test('retries rate limits, follows cursors and labels instance resources', async () => {
    vi.stubEnv('VULTR_API_KEY', 'vultr-secret');
    const config = sdConfig('vultr_sd_configs', { port: 9100 });
    let attempts = 0;
    mockResponses((url, init) => {
      attempts += 1;
      expect(url.pathname).toBe('/v2/instances');
      expect(url.searchParams.get('per_page')).toBe('100');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer vultr-secret');
      if (attempts === 1) {return response('slow down', { status: 429, headers: { 'retry-after': '0' } });}
      if (!url.searchParams.has('cursor')) {return response(JSON.stringify({
        instances: [{ id: 'i1', label: 'api', main_ip: '192.0.2.20', v6_main_ip: '2001:db8::20', internal_ip: '10.0.0.20', hostname: 'api.example', os: 'Linux', region: 'fra', plan: 'vc2', server_status: 'ok', vcpu_count: 2, ram: 4096, allowed_bandwidth: 3, disk: 80, features: ['ipv6'], tags: ['prod'] }, { main_ip: '' }],
        meta: { links: { next: 'cursor-2' } },
      }));}
      expect(url.searchParams.get('cursor')).toBe('cursor-2');
      return response(JSON.stringify({ instances: [{ id: 'i2', main_ip: '2001:db8::21', tags: [] }] }));
    });
    const groups = await new VultrDiscovery(config).read(new AbortController().signal);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.targets).toEqual(['192.0.2.20:9100']);
    expect(groups[0]?.labels).toMatchObject({ __meta_vultr_instance_ram_mb: '4096', __meta_vultr_instance_tags: ',prod,' });
    expect(groups[1]?.targets).toEqual(['[2001:db8::21]:9100']);
    expect(attempts).toBe(3);
  });

  test('rejects invalid response records and final API errors', async () => {
    const config = sdConfig('vultr_sd_configs', {});
    mockResponses(() => response(JSON.stringify({ instances: [null] })));
    await expect(new VultrDiscovery(config).read(new AbortController().signal)).rejects.toThrow('instances[0] must be an object');
    mockResponses(() => response('down', { status: 401 }));
    await expect(new VultrDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 401');
    mockResponses(() => response('{'));
    await expect(new VultrDiscovery(config).read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    mockResponses(() => response('{}'));
    await expect(new VultrDiscovery(config).read(new AbortController().signal)).rejects.toThrow('instances array');
    mockResponses(() => response('', { status: 401 }));
    await expect(new VultrDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 401');
  });

  test('retries network failures and honors HTTP-date retry delays', async () => {
    const config = sdConfig('vultr_sd_configs', {});
    let attempts = 0;
    mockResponses(async () => {
      attempts += 1;
      if (attempts === 1) {throw new Error('connection reset');}
      if (attempts === 2) {return response('busy', { status: 503, headers: { 'retry-after': new Date(0).toUTCString() } });}
      return response(JSON.stringify({ instances: [] }));
    });

    await expect(new VultrDiscovery(config).read(new AbortController().signal)).resolves.toEqual([]);
    expect(attempts).toBe(3);
  });

  test('accepts expired HTTP-date retry hints and enforces the pagination limit', async () => {
    const config = sdConfig('vultr_sd_configs', {});
    let attempts = 0;
    mockResponses(async () => {
      attempts += 1;
      if (attempts === 1) {
        return response('busy', {
          status: 503,
          headers: { 'retry-after': new Date(Date.now() - 60_000).toUTCString() },
        });
      }
      return response(JSON.stringify({ instances: [] }));
    });
    await expect(new VultrDiscovery(config).read(new AbortController().signal)).resolves.toEqual([]);
    expect(attempts).toBe(2);

    attempts = 0;
    mockResponses(() => {
      attempts += 1;
      return response(JSON.stringify({ instances: [], meta: { links: { next: `cursor-${attempts}` } } }));
    });
    await expect(new VultrDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('pagination exceeded the configured page limit');
    expect(attempts).toBe(10_000);
  }, 30_000);

  test('aborts a network retry delay with the caller reason', async () => {
    const config = sdConfig('vultr_sd_configs', {});
    const controller = new AbortController();
    const reason = new Error('stop Vultr retry');
    mockResponses(async () => { throw new Error('connection reset'); });

    const pending = new VultrDiscovery(config).read(controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  test('retries responses without a retry header and handles cancellation and abort edges', async () => {
    const config = sdConfig('vultr_sd_configs', {});
    let attempts = 0;
    mockResponses(async () => {
      attempts += 1;
      if (attempts === 1) {return response('busy', { status: 503 });}
      return response(JSON.stringify({ instances: [] }));
    });
    await expect(new VultrDiscovery(config).read(new AbortController().signal)).resolves.toEqual([]);
    expect(attempts).toBe(2);

    let cancellationAttempts = 0;
    mockResponses(async () => {
      cancellationAttempts += 1;
      if (cancellationAttempts === 1) {
        return {
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after': '0' }),
          body: { cancel: vi.fn().mockRejectedValue(new Error('body cancel failed')) },
        } as unknown as Response;
      }
      return response(JSON.stringify({ instances: [] }));
    });
    await expect(new VultrDiscovery(config).read(new AbortController().signal)).resolves.toEqual([]);

    const alreadyAborted = new AbortController();
    const immediateAbort = {
      ok: false,
      status: 429,
      headers: { get: () => { alreadyAborted.abort(null); return '0'; } },
      body: { cancel: async () => undefined },
    } as unknown as Response;
    mockResponses(() => immediateAbort);
    await expect(new VultrDiscovery(config).read(alreadyAborted.signal))
      .rejects.toThrow('Vultr discovery was aborted');

    const delayedAbort = new AbortController();
    mockResponses(() => response('busy', { status: 503, headers: { 'retry-after': '0.01' } }));
    const pending = new VultrDiscovery(config).read(delayedAbort.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    delayedAbort.abort(null);
    await expect(pending).rejects.toThrow('Vultr discovery was aborted');
  });

  test('falls back for invalid retry hints and unreadable error bodies', async () => {
    const config = sdConfig('vultr_sd_configs', {});
    const controller = new AbortController();
    const reason = new Error('stop invalid retry hint');
    mockResponses(() => ({
      ok: false,
      status: 503,
      headers: { get: () => { controller.abort(reason); return 'invalid retry hint'; } },
      body: null,
    }) as unknown as Response);
    await expect(new VultrDiscovery(config).read(controller.signal)).rejects.toBe(reason);

    mockResponses(() => ({
      ok: false,
      status: 401,
      headers: new Headers(),
      text: async () => { throw new Error('response body unavailable'); },
    }) as unknown as Response);
    await expect(new VultrDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('Vultr API returned HTTP 401');
  });

  test('fails after the configured number of network retries', async () => {
    const config = sdConfig('vultr_sd_configs', {});
    let attempts = 0;
    mockResponses(async () => {
      attempts += 1;
      throw new Error('network unavailable');
    });

    await expect(new VultrDiscovery(config).read(new AbortController().signal)).rejects.toThrow('network unavailable');
    expect(attempts).toBe(4);
  });

  test('rejects repeated instance pagination cursors', async () => {
    const config = sdConfig('vultr_sd_configs', {});
    mockResponses(() => response(JSON.stringify({ instances: [], meta: { links: { next: 'same-cursor' } } })));

    await expect(new VultrDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('pagination returned a repeated cursor');
  });
});

describe('Hetzner discovery API', () => {
  test('maps Cloud servers, private networks and Robot server records', async () => {
    vi.stubEnv('HCLOUD_TOKEN', 'cloud-token');
    const cloudConfig = sdConfig('hetzner_sd_configs', { role: 'hcloud', port: 9100, label_selector: 'team=platform' });
    mockResponses((url, init) => {
      expect(url.searchParams.get('page')).toBe('1');
      expect(url.searchParams.get('per_page')).toBe('50');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer cloud-token');
      if (url.pathname.endsWith('/servers')) {
        expect(url.searchParams.get('label_selector')).toBe('team=platform');
        return response(JSON.stringify({ servers: [{
          id: 4, name: 'api', status: 'running', public_net: { ipv4: { ip: '192.0.2.4' }, ipv6: { network: '2001:db8::/64' } },
          location: { name: 'fsn1', network_zone: 'eu-central' }, server_type: { cores: 8, cpu_type: 'x86', memory: 32.8, disk: 160, name: 'cx' },
          image: { name: 'linux', description: 'stable', os_version: '24', os_flavor: 'ubuntu' }, private_net: [{ network: { id: 7 }, ip: '10.0.0.4' }], labels: { 'team/name': 'platform' },
        }] }));
      }
      return response(JSON.stringify({ networks: [{ id: 7, name: 'internal/net' }] }));
    });
    const cloud = await new HetznerDiscovery(cloudConfig).read(new AbortController().signal);
    expect(cloud[0]?.targets).toEqual(['192.0.2.4:9100']);
    expect(cloud[0]?.labels).toMatchObject({
      __meta_hetzner_hcloud_private_ipv4_internal_net: '10.0.0.4',
      __meta_hetzner_hcloud_memory_size_gb: '32',
      __meta_hetzner_hcloud_image_os_flavor: 'ubuntu',
      __meta_hetzner_hcloud_label_team_name: 'platform',
    });

    const robotConfig = sdConfig('hetzner_sd_configs', { role: 'robot', port: 9100 });
    mockResponses(() => response(JSON.stringify([
      { server: { server_ip: '198.51.100.8', server_number: 8, server_name: 'robot-1', status: 'ready', dc: 'FSN1', product: 'AX', cancelled: false, subnet: [{ ip: '2001:db8:8::', mask: 64 }] } },
      { server: { server_ip: '' } },
    ])));
    const robot = await new HetznerDiscovery(robotConfig).read(new AbortController().signal);
    expect(robot[0]?.targets).toEqual(['198.51.100.8:9100']);
    expect(robot[0]?.labels).toMatchObject({ __meta_hetzner_role: 'robot', __meta_hetzner_datacenter: 'fsn1', __meta_hetzner_public_ipv6_network: '2001:db8:8::/64' });
  });

  test('rejects invalid cloud pagination and empty non-retryable responses', async () => {
    const config = sdConfig('hetzner_sd_configs', { role: 'hcloud' });
    mockResponses((url) => url.pathname.endsWith('/servers')
      ? response(JSON.stringify({ servers: [], meta: { pagination: { next_page: 1 } } }))
      : response(JSON.stringify({ networks: [] })));
    await expect(new HetznerDiscovery(config).read(new AbortController().signal)).rejects.toThrow('invalid next_page');
    mockResponses(() => response('unavailable', { status: 403 }));
    await expect(new HetznerDiscovery(config).read(new AbortController().signal)).rejects.toThrow('HTTP 403');
  });
});

describe('IONOS discovery API', () => {
  test('reads nested server NIC and volume metadata into targets', async () => {
    const config = sdConfig('ionos_sd_configs', { datacenter_id: 'dc-7', port: 9180 });
    mockResponses((url) => {
      expect(url.pathname).toBe('/cloudapi/v6/datacenters/dc-7/servers');
      expect(url.searchParams.get('depth')).toBe('3');
      expect(url.searchParams.get('limit')).toBe('1000');
      expect(url.searchParams.get('offset')).toBe('0');
      return response(JSON.stringify({ id: 'server-collection', items: [
        { id: 's1', properties: { availabilityZone: 'ZONE_1', bootCdrom: { id: 'cd-1' }, cpuFamily: 'Intel', name: 'api', vmState: 'RUNNING', type: 'CUBE', bootVolume: { id: 'vol-1' } }, metadata: { state: 'AVAILABLE' }, entities: {
          nics: { items: [{ properties: { name: 'eth/0', ips: ['192.0.2.30', '10.0.0.30'] } }, { properties: { ips: ['2001:db8::30'] } }] },
          volumes: { items: [{ properties: { image: 'image-1' } }] },
        } },
        { id: 'no-nics', entities: { nics: { items: [] } } },
      ] }));
    });
    const groups = await new IonosDiscovery(config).read(new AbortController().signal);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.targets).toEqual(['192.0.2.30:9180']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_ionos_server_ip: ',192.0.2.30,10.0.0.30,2001:db8::30,',
      __meta_ionos_server_nic_ip_eth_0: ',192.0.2.30,10.0.0.30,',
      __meta_ionos_server_nic_ip_unnamed: ',2001:db8::30,',
      __meta_ionos_server_boot_image_id: 'image-1',
      __meta_ionos_server_servers_id: 'server-collection',
    });
  });
});

describe('Linode discovery API', () => {
  test('combines instance, detailed IP and IPv6 range APIs and disables event polling on unauthorized', async () => {
    const config = sdConfig('linode_sd_configs', { port: 9100, region: 'eu-west', tag_separator: '|' });
    let unauthorizedEvents = false;
    mockResponses((url, init) => {
      const filter = JSON.parse(new Headers(init.headers).get('x-filter') ?? '{}') as Record<string, unknown>;
      if (url.pathname.endsWith('/account/events')) {
        expect(filter).toHaveProperty('created');
        unauthorizedEvents = true;
        return response('not authorized', { status: 401 });
      }
      expect(filter).toEqual({ region: 'eu-west' });
      if (url.pathname.endsWith('/linode/instances')) {return response(JSON.stringify({ data: [
        { id: 1, label: 'api', image: 'linode/ubuntu24', ipv4: ['192.0.2.41', '10.0.0.41'], ipv6: '2001:db8::41/64', region: 'eu-west', type: 'g6-standard-2', status: 'running', group: 'apps', hypervisor: 'kvm', backups: { enabled: true }, specs: { gpus: 1, disk: 80, memory: 4096, vcpus: 2, transfer: 3 }, tags: ['api', 'prod'] },
        { id: 2, ipv4: [] },
      ], pages: 1 }));}
      if (url.pathname.endsWith('/networking/ips')) {return response(JSON.stringify({ data: [
        { address: '192.0.2.41', public: true, rdns: 'api.example' },
        { address: '10.0.0.41', public: false, rdns: null },
        { address: '2001:db8::41', public: true, rdns: 'api-v6.example' },
      ], pages: 1 }));}
      if (url.pathname.endsWith('/networking/ipv6/ranges')) {return response(JSON.stringify({ data: [{ route_target: '2001:db8::41', range: '2001:db8:1::', prefix: 64 }], pages: 1 }));}
      throw new Error('unexpected Linode URL ' + url);
    });
    const discovery = new LinodeDiscovery(config);
    const groups = await discovery.read(new AbortController().signal);
    expect(groups[0]?.targets).toEqual(['192.0.2.41:9100']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_linode_private_ipv4: '10.0.0.41',
      __meta_linode_public_ipv4_rdns: 'api.example',
      __meta_linode_ipv6_ranges: '|2001:db8:1::/64|',
      __meta_linode_backups: 'enabled',
      __meta_linode_tags: '|api|prod|',
    });
    await discovery.read(new AbortController().signal);
    expect(unauthorizedEvents).toBe(true);
  });
});

describe('Triton discovery API', () => {
  test('reads containers and compute-node roles with account group filters', async () => {
    const containerConfig = sdConfig('triton_sd_configs', { account: 'prom', endpoint: 'triton.example', dns_suffix: 'example.net', groups: ['metrics', 'prod'], port: 9163 });
    mockResponses((url) => {
      expect(url.pathname).toBe('/v1/discover');
      expect(url.searchParams.get('groups')).toBe('metrics,prod');
      return response(JSON.stringify({ containers: [{ vm_uuid: 'vm-1', vm_alias: 'api', vm_brand: 'lx', vm_image_uuid: 'image-1', server_uuid: 'server-1', groups: ['metrics', 'prod'] }] }));
    });
    const containers = await new TritonDiscovery(containerConfig).read(new AbortController().signal);
    expect(containers[0]?.targets).toEqual(['vm-1.example.net:9163']);
    expect(containers[0]?.labels.__meta_triton_groups).toBe(',metrics,prod,');

    const computeConfig = sdConfig('triton_sd_configs', { account: 'prom', role: 'cn', endpoint: 'triton.example', dns_suffix: 'example.net' });
    mockResponses((url) => {
      expect(url.pathname).toBe('/v1/gz/discover');
      return response(JSON.stringify({ cns: [{ server_uuid: 'server-1', server_hostname: 'compute-1' }] }));
    });
    await expect(new TritonDiscovery(computeConfig).read(new AbortController().signal)).resolves.toMatchObject([
      { targets: ['server-1.example.net:9163'], labels: { __meta_triton_machine_alias: 'compute-1' } },
    ]);
  });

  test('reports unsuccessful, malformed and invalid-shaped discovery responses', async () => {
    const config = sdConfig('triton_sd_configs', {
      account: 'prom', role: 'cn', endpoint: 'triton.example', dns_suffix: 'example.net',
    });
    mockResponses(() => response('unavailable', { status: 503 }));
    await expect(new TritonDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('Triton discovery API returned HTTP 503: unavailable');
    mockResponses(() => response('', { status: 503 }));
    await expect(new TritonDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('Triton discovery API returned HTTP 503');

    mockResponses(() => response('{'));
    await expect(new TritonDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('Triton discovery API returned invalid JSON');

    mockResponses(() => response('[]'));
    await expect(new TritonDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('Triton discovery response must be an object');
  });

  test('defaults absent Triton fields and rejects invalid collection and string shapes', async () => {
    const config = sdConfig('triton_sd_configs', {
      account: 'prom', endpoint: 'triton.example', dns_suffix: 'example.net',
    });
    mockResponses(() => response(JSON.stringify({ containers: [{ vm_uuid: null, groups: null }] })));
    await expect(new TritonDiscovery(config).read(new AbortController().signal)).resolves.toMatchObject([{
      targets: ['.example.net:9163'],
      labels: {
        __meta_triton_machine_id: '', __meta_triton_machine_alias: '',
        __meta_triton_machine_brand: '', __meta_triton_machine_image: '',
        __meta_triton_server_id: '',
      },
    }]);

    mockResponses(() => response(JSON.stringify({ containers: null })));
    await expect(new TritonDiscovery(config).read(new AbortController().signal)).resolves.toEqual([]);
    mockResponses(() => response(JSON.stringify({ containers: {} })));
    await expect(new TritonDiscovery(config).read(new AbortController().signal)).rejects.toThrow('must be an array');
    mockResponses(() => response(JSON.stringify({ containers: [null] })));
    await expect(new TritonDiscovery(config).read(new AbortController().signal)).rejects.toThrow('must be an object');
    mockResponses(() => response(JSON.stringify({ containers: [{ vm_uuid: 42 }] })));
    await expect(new TritonDiscovery(config).read(new AbortController().signal)).rejects.toThrow('vm_uuid must be a string');
    mockResponses(() => response(JSON.stringify({ containers: [{ groups: 'metrics' }] })));
    await expect(new TritonDiscovery(config).read(new AbortController().signal)).rejects.toThrow('groups must be an array');
    mockResponses(() => response(JSON.stringify({ containers: [{ groups: [42] }] })));
    await expect(new TritonDiscovery(config).read(new AbortController().signal)).rejects.toThrow('groups[0] must be a string');

    const computeConfig = sdConfig('triton_sd_configs', {
      account: 'prom', role: 'cn', endpoint: 'triton.example', dns_suffix: 'example.net',
    });
    mockResponses(() => response(JSON.stringify({ cns: [{}] })));
    await expect(new TritonDiscovery(computeConfig).read(new AbortController().signal)).resolves.toMatchObject([{
      targets: ['.example.net:9163'], labels: { __meta_triton_machine_id: '', __meta_triton_machine_alias: '' },
    }]);
  });
});

describe('STACKIT discovery API', () => {
  test('reads servers and chooses public addresses while retaining private and user labels', async () => {
    const config = sdConfig('stackit_sd_configs', { project: 'team/project', endpoint: 'https://iaas.example/base', port: 9180 });
    mockResponses((url, init) => {
      expect(url.pathname).toBe('/base/v1/projects/team%2Fproject/servers');
      expect(url.searchParams.get('details')).toBe('true');
      expect(init.method).toBe('GET');
      return response(JSON.stringify({ items: [
        { id: 's1', name: 'api', availabilityZone: 'eu01-a', status: 'ACTIVE', powerStatus: 'ON', machineType: 'm1', nics: [{ networkName: 'private/net', ipv4: '10.0.0.50' }, { networkName: 'public', ipv4: '10.0.0.51', publicIp: '198.51.100.50' }], labels: { 'team/name': 'platform', ignored: 1 } },
        { id: 'no-ip', nics: [] },
      ] }));
    });
    const discovery = new StackitDiscovery(config);
    const groups = await discovery.read(new AbortController().signal);
    expect(groups[0]?.targets).toEqual(['198.51.100.50:9180']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_stackit_project: 'team/project',
      __meta_stackit_private_ipv4_private_net: '10.0.0.50',
      __meta_stackit_labelpresent_team_name: 'true',
      __meta_stackit_label_team_name: 'platform',
    });
    await discovery.close();
  });

  test('handles optional server fields and IPv4 or IPv6 NIC addresses', async () => {
    const config = sdConfig('stackit_sd_configs', { project: 'networking', endpoint: 'https://iaas.example', port: 9100 });
    mockResponses(() => response(JSON.stringify({ items: [
      { nics: null, labels: null },
      {
        nics: [
          { networkName: 'private-v6', ipv4: '2001:db8::1', publicIp: '[2001:db8::2]' },
          { networkName: 'empty', ipv4: '', publicIp: '' },
        ],
        labels: null,
      },
      { nics: [{ networkName: null, ipv4: '2001:db8::3' }] },
    ] })));
    const discovery = new StackitDiscovery(config);
    const groups = await discovery.read(new AbortController().signal);
    expect(groups.map((group) => group.targets[0])).toEqual(['[2001:db8::2]:9100', '[2001:db8::3]:9100']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_stackit_private_ipv4_private_v6: '2001:db8::1',
      __meta_stackit_public_ipv4: '[2001:db8::2]',
    });
    expect(groups[0]?.labels).not.toHaveProperty('__meta_stackit_private_ipv4_empty');
    expect(groups[1]?.labels).toMatchObject({ __meta_stackit_private_ipv4_: '2001:db8::3' });

    mockResponses(() => response('{"items":null}'));
    await expect(discovery.read(new AbortController().signal)).resolves.toEqual([]);
    mockResponses(() => response('{}'));
    await expect(discovery.read(new AbortController().signal)).resolves.toEqual([]);
    mockResponses(() => response('{"items":{}}'));
    await expect(discovery.read(new AbortController().signal)).rejects.toThrow('items must be an array');
    mockResponses(() => response('{"items":[{"nics":{}}]}'));
    await expect(discovery.read(new AbortController().signal)).rejects.toThrow('nics must be an array');
    mockResponses(() => response('', { status: 503 }));
    await expect(discovery.read(new AbortController().signal)).rejects.toThrow('STACKIT IaaS API returned HTTP 503');
    await discovery.close();
  });

  test('rejects malformed service-account and resource payloads', async () => {
    const config = sdConfig('stackit_sd_configs', { project: 'team' });
    const credentials = {
      credentials: { kid: 'kid', iss: 'issuer', sub: 'subject', aud: 'audience', privateKey: 'invalid-key', tokenEndpoint: 'not a URL' },
    };
    const keyConfig = sdConfig('stackit_sd_configs', { project: 'team', service_account_key: JSON.stringify(credentials) });
    await expect(new StackitDiscovery(keyConfig).read(new AbortController().signal)).rejects.toThrow('tokenEndpoint');
    mockResponses(() => response('{'));
    await expect(new StackitDiscovery(config).read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    mockResponses(() => response(JSON.stringify({ items: [null] })));
    await expect(new StackitDiscovery(config).read(new AbortController().signal)).rejects.toThrow('must be an object');
  });

  test('validates service-account requirements and API failures', async () => {
    const config = sdConfig('stackit_sd_configs', { project: 'team' });
    const credentials = (fields: Record<string, string>) => JSON.stringify({ credentials: fields });
    const validCredentials = { kid: 'kid', iss: 'issuer', sub: 'subject', aud: 'audience' };

    await expect(new StackitDiscovery({
      ...config, serviceAccountKey: credentials({ ...validCredentials, kid: '' }),
    }).read(new AbortController().signal)).rejects.toThrow('credentials.kid must be a non-empty string');
    await expect(new StackitDiscovery({
      ...config, serviceAccountKey: credentials(validCredentials),
    }).read(new AbortController().signal)).rejects.toThrow('requires a private key');
    await expect(new StackitDiscovery({
      ...config,
      serviceAccountKey: credentials({ ...validCredentials, privateKey: 'private-key' }),
      httpConfig: { bearerToken: 'other-token' },
    }).read(new AbortController().signal)).rejects.toThrow('cannot be combined with HTTP authentication');
    await expect(new StackitDiscovery({ ...config, privateKey: 'private-key' })
      .read(new AbortController().signal)).rejects.toThrow('require service-account key credentials');

    mockResponses(() => response('maintenance', { status: 503 }));
    await expect(new StackitDiscovery(config).read(new AbortController().signal))
      .rejects.toThrow('STACKIT IaaS API returned HTTP 503: maintenance');
  });

  test('loads service-account and private key files and reuses its client', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'prometheus-ts-stackit-'));
    try {
      writeFileSync(join(directory, 'service-account.json'), JSON.stringify({ credentials: {
        kid: 'key-id', iss: 'issuer', sub: 'subject', aud: 'audience',
      } }));
      writeFileSync(join(directory, 'private.pem'), 'test signing key');
      writeFileSync(join(directory, 'credentials.json'), JSON.stringify({
        STACKIT_SERVICE_ACCOUNT_KEY_PATH: 'service-account.json',
        private_key_path: 'private.pem',
      }));
      const config = sdConfig('stackit_sd_configs', { project: 'files', credentials_file_path: 'credentials.json' });
      mockResponses(() => response(JSON.stringify({ items: [{ nics: [{ networkName: 'net', ipv4: '192.0.2.5' }] }] })));
      const discovery = new StackitDiscovery(config, directory);
      await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([{ targets: ['192.0.2.5:80'] }]);
      await expect(discovery.read(new AbortController().signal)).resolves.toMatchObject([{ targets: ['192.0.2.5:80'] }]);
      expect(request).toHaveBeenCalledTimes(2);
      await discovery.close();

      writeFileSync(join(directory, 'token-credentials.json'), JSON.stringify({ service_account_token: 'service-token' }));
      const tokenConfig = sdConfig('stackit_sd_configs', { project: 'token', credentials_file_path: 'token-credentials.json' });
      const tokenDiscovery = new StackitDiscovery(tokenConfig, directory);
      await expect(tokenDiscovery.read(new AbortController().signal)).resolves.toMatchObject([{ targets: ['192.0.2.5:80'] }]);
      await tokenDiscovery.close();

      const tokenConflict = new StackitDiscovery({
        ...tokenConfig,
        httpConfig: { bearerToken: 'another-token' },
      }, directory);
      await expect(tokenConflict.read(new AbortController().signal)).rejects.toThrow('cannot be combined with HTTP authentication');
      await tokenConflict.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('covers token endpoint, credential type, and authentication validation paths', async () => {
    const config = sdConfig('stackit_sd_configs', { project: 'auth' });
    const credentials = (overrides: Record<string, unknown> = {}) => JSON.stringify({ credentials: {
      kid: 'kid', iss: 'issuer', sub: 'subject', aud: 'audience', privateKey: 'private-key', ...overrides,
    } });
    const invalidEndpoints = [
      'ftp://token.example',
      'https://user@token.example',
      'https://:password@token.example',
      'https://token.example/#fragment',
    ];
    for (const tokenEndpoint of invalidEndpoints) {
      const discovery = new StackitDiscovery({
        ...config,
        serviceAccountKey: credentials({ tokenEndpoint }),
      });
      await expect(discovery.read(new AbortController().signal)).rejects.toThrow('tokenEndpoint');
      await discovery.close();
    }

    const invalidCredentialType = new StackitDiscovery({
      ...config,
      serviceAccountKey: JSON.stringify({ credentials: { kid: 7, iss: 'issuer', sub: 'subject', aud: 'audience' } }),
    });
    await expect(invalidCredentialType.read(new AbortController().signal)).rejects.toThrow('credentials.kid must be a string');
    await invalidCredentialType.close();

    const baseKey = credentials({ tokenEndpoint: 'https://token.example/oauth' });
    const httpAuthentications = [
      { basicAuth: { username: 'user', password: 'password' } },
      { authorization: { type: 'Bearer', credentials: 'token' } },
      { bearerTokenFile: 'token-file' },
      { oauth2: {} },
    ];
    for (const httpConfig of httpAuthentications) {
      const discovery = new StackitDiscovery({ ...config, serviceAccountKey: baseKey, httpConfig } as any);
      await expect(discovery.read(new AbortController().signal)).rejects.toThrow('cannot be combined with HTTP authentication');
      await discovery.close();
    }

    const invalidJson = new StackitDiscovery({ ...config, serviceAccountKey: 'invalid' });
    const originalParse = JSON.parse;
    JSON.parse = (() => { throw 'invalid JSON source'; }) as typeof JSON.parse;
    try {
      await expect(invalidJson.read(new AbortController().signal)).rejects.toThrow('invalid JSON source');
    } finally {
      JSON.parse = originalParse;
      await invalidJson.close();
    }
  });

  test('closes the STACKIT client after successful or failed validation', async () => {
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);
    try {
      const config = sdConfig('stackit_sd_configs', { project: 'validate', endpoint: 'https://iaas.example' });
      await expect(validateStackitSdConfig(config, '/tmp')).resolves.toBeUndefined();
      expect(validate).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      validate.mockRejectedValueOnce(new Error('invalid STACKIT HTTP configuration'));
      await expect(validateStackitSdConfig(config, '/tmp')).rejects.toThrow('invalid STACKIT HTTP configuration');
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
      close.mockRestore();
    }
  });
});

describe('OVHcloud discovery API', () => {
  test('signs vps requests and chooses usable addresses and model labels', async () => {
    const config = sdConfig('ovhcloud_sd_configs', {
      endpoint: 'ovh-eu', application_key: 'app', application_secret: 'secret', consumer_key: 'consumer', service: 'vps',
    });
    mockResponses((url, init) => {
      expect(url.hostname).toBe('api.eu.ovhcloud.com');
      expect(new Headers(init.headers).get('x-ovh-application')).toBe('app');
      if (url.pathname.endsWith('/auth/time')) {return response(String(Math.floor(Date.now() / 1000)));}
      expect(new Headers(init.headers).get('x-ovh-consumer')).toBe('consumer');
      expect(new Headers(init.headers).get('x-ovh-signature')).toMatch(/^\$1\$/u);
      if (url.pathname.endsWith('/vps')) {return response(JSON.stringify(['vps-1']));}
      if (url.pathname.endsWith('/vps/vps-1/ips')) {return response(JSON.stringify(['0.0.0.0', '198.51.100.70/32', '2001:db8::70']));}
      return response(JSON.stringify({ name: 'vps-1', displayName: 'api', state: 'running', zone: 'GRA', cluster: 'c1', vcore: 4, memory: 8192, model: { offer: 'comfort', datacenter: ['gra'], vcore: 4, maximumAdditionnalIp: 8, version: '2026', name: 'm1', disk: 80, memory: 8192 } }));
    });
    const groups = await new OvhCloudDiscovery(config).read(new AbortController().signal);
    expect(groups[0]?.targets).toEqual(['198.51.100.70']);
    expect(groups[0]?.labels).toMatchObject({ __meta_ovhcloud_vps_ipv4: '198.51.100.70', __meta_ovhcloud_vps_ipv6: '2001:db8::70', __meta_ovhcloud_vps_datacenter: '[gra]', __meta_ovhcloud_vps_name: 'vps-1' });
  });

  test('rejects unusable IPs and invalid service response shapes', async () => {
    const config = sdConfig('ovhcloud_sd_configs', { endpoint: 'ovh-eu', application_key: 'app', application_secret: 'secret', consumer_key: 'consumer', service: 'dedicated_server' });
    mockResponses((url) => {
      if (url.pathname.endsWith('/auth/time')) {return response(String(Math.floor(Date.now() / 1000)));}
      if (url.pathname.endsWith('/dedicated/server')) {return response(JSON.stringify(['s1']));}
      if (url.pathname.endsWith('/ips')) {return response(JSON.stringify(['0.0.0.0', '::']));}
      return response(JSON.stringify({ name: 's1' }));
    });
    await expect(new OvhCloudDiscovery(config).read(new AbortController().signal)).rejects.toThrow('no usable IP addresses');
  });

  test('validates OVHcloud arrays and IP prefixes and applies VPS defaults', async () => {
    const config = sdConfig('ovhcloud_sd_configs', {
      endpoint: 'ovh-eu', application_key: 'app', application_secret: 'secret', consumer_key: 'consumer', service: 'vps',
    });
    const read = async (ips: unknown, names: unknown = ['vps-1'], details: unknown = { name: 'vps-1', model: null }) => {
      mockResponses((url) => {
        if (url.pathname.endsWith('/auth/time')) {return response(String(Math.floor(Date.now() / 1_000)));}
        if (url.pathname.endsWith('/vps')) {return response(JSON.stringify(names));}
        if (url.pathname.endsWith('/ips')) {return response(JSON.stringify(ips));}
        return response(JSON.stringify(details));
      });
      return new OvhCloudDiscovery(config).read(new AbortController().signal);
    };

    await expect(read({}, ['vps-1'])).rejects.toThrow('OVHcloud IP response must be an array');
    await expect(read([7])).rejects.toThrow('OVHcloud IP response[0] must be a string');
    await expect(read(['192.0.2.1/x'])).rejects.toThrow('invalid IP prefix');
    await expect(read(['192.0.2.1/32/extra'])).rejects.toThrow('invalid IP prefix');
    await expect(read(['missing-address/32'])).rejects.toThrow('invalid IP prefix');
    await expect(read(['192.0.2.1/33'])).rejects.toThrow('invalid IP prefix');
    await expect(read(['not-an-ip'])).rejects.toThrow('invalid IP address');
    await expect(read(['198.51.100.70'], [42])).rejects.toThrow('OVHcloud vps list[0] must be a string');
    await expect(read(['198.51.100.70'], {})).rejects.toThrow('OVHcloud vps list must be an array');

    const groups = await read(['198.51.100.70/24', '2001:db8::70/64', '2001:db8::70'], ['vps-1'], null);
    expect(groups[0]?.targets).toEqual(['[2001:db8::70]']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_ovhcloud_vps_datacenter: '[]',
      __meta_ovhcloud_vps_ipv4: '',
      __meta_ovhcloud_vps_ipv6: '2001:db8::70',
      __meta_ovhcloud_vps_name: '',
    });
  });

  test('builds dedicated server targets for IPv4 and IPv6 and boolean labels', async () => {
    const config = sdConfig('ovhcloud_sd_configs', {
      endpoint: 'ovh-eu', application_key: 'app', application_secret: 'secret', consumer_key: 'consumer', service: 'dedicated_server',
    });
    mockResponses((url) => {
      if (url.pathname.endsWith('/auth/time')) {return response(String(Math.floor(Date.now() / 1_000)));}
      if (url.pathname.endsWith('/dedicated/server')) {return response(JSON.stringify(['server-v6', 'server-v4']));}
      if (url.pathname.endsWith('/server-v6/ips')) {
        return response(JSON.stringify(['192.0.2.10/24', '2001:db8::10/64', '2001:db8::10']));
      }
      if (url.pathname.endsWith('/server-v4/ips')) {return response(JSON.stringify(['198.51.100.11/32', '::']));}
      if (url.pathname.endsWith('/server-v6')) {
        return response(JSON.stringify({ name: 'server-v6', noIntervention: true, linkSpeed: 100 }));
      }
      return response('null');
    });

    const groups = await new OvhCloudDiscovery(config).read(new AbortController().signal);
    expect(groups.map(({ targets }) => targets[0])).toEqual(['[2001:db8::10]', '198.51.100.11']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_ovhcloud_dedicated_server_ipv4: '',
      __meta_ovhcloud_dedicated_server_ipv6: '2001:db8::10',
      __meta_ovhcloud_dedicated_server_no_intervention: 'true',
    });
    expect(groups[1]?.labels).toMatchObject({
      __meta_ovhcloud_dedicated_server_name: '',
      __meta_ovhcloud_dedicated_server_no_intervention: 'false',
    });
  });

  test('reports server time, JSON, and API response failures', async () => {
    const config = sdConfig('ovhcloud_sd_configs', {
      endpoint: 'ovh-eu', application_key: 'app', application_secret: 'secret', consumer_key: 'consumer', service: 'vps',
    });
    const read = async (handler: (url: URL) => Response) => {
      mockResponses((url) => handler(url));
      return new OvhCloudDiscovery(config).read(new AbortController().signal);
    };
    const serverTime = String(Math.floor(Date.now() / 1_000));

    await expect(read((url) => url.pathname.endsWith('/auth/time')
      ? response('unavailable', { status: 503 })
      : response('[]'))).rejects.toThrow('HTTP 503: unavailable');
    await expect(read((url) => url.pathname.endsWith('/auth/time')
      ? response('', { status: 401 })
      : response('[]'))).rejects.toThrow('HTTP 401');
    await expect(read((url) => url.pathname.endsWith('/auth/time') ? response('0') : response('[]')))
      .rejects.toThrow('invalid server time');
    await expect(read((url) => url.pathname.endsWith('/auth/time') ? response(serverTime) : response('{')))
      .rejects.toThrow('invalid JSON');
    await expect(read((url) => url.pathname.endsWith('/auth/time')
      ? response(serverTime)
      : response('forbidden', { status: 403 }))).rejects.toThrow('HTTP 403: forbidden');
  });

  test('validates configuration and closes the OVHcloud client on both outcomes', async () => {
    const config = sdConfig('ovhcloud_sd_configs', {
      endpoint: 'ovh-eu', application_key: 'app', application_secret: 'secret', consumer_key: 'consumer', service: 'vps',
    });
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);
    try {
      await expect(validateOvhCloudSdConfig(config, process.cwd())).resolves.toBeUndefined();
      const failure = new Error('credentials are invalid');
      validate.mockRejectedValueOnce(failure);
      await expect(validateOvhCloudSdConfig(config, process.cwd())).rejects.toBe(failure);
      expect(validate).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      validate.mockRestore();
      close.mockRestore();
    }
  });
});
