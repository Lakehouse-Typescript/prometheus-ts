import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const dnsMocks = vi.hoisted(() => ({
  resolve4: vi.fn(async (_name: string) => [] as string[]),
  resolve6: vi.fn(async (_name: string) => [] as string[]),
  resolveSrv: vi.fn(async (_name: string) => [] as { name: string; port: number; priority: number; weight: number }[]),
  resolveMx: vi.fn(async (_name: string) => [] as { exchange: string; priority: number }[]),
  resolveNs: vi.fn(async (_name: string) => [] as string[]),
  cancel: vi.fn(),
}));
const resolverConfigMock = vi.hoisted(() => ({ readFile: vi.fn(), enabled: false }));

vi.mock('node:dns/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:dns/promises')>();
  return {
    ...original,
    Resolver: class {
      resolve4(name: string) { return dnsMocks.resolve4(name); }
      resolve6(name: string) { return dnsMocks.resolve6(name); }
      resolveSrv(name: string) { return dnsMocks.resolveSrv(name); }
      resolveMx(name: string) { return dnsMocks.resolveMx(name); }
      resolveNs(name: string) { return dnsMocks.resolveNs(name); }
      cancel() { dnsMocks.cancel(); }
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    readFile: ((...args: Parameters<typeof original.readFile>) => {
      if (args[0].toString() === '/etc/resolv.conf' && resolverConfigMock.enabled) {
        return resolverConfigMock.readFile(...args);
      }
      return original.readFile(...args);
    }) as typeof original.readFile,
  };
});

import type { DnsSdConfig, HttpSdConfig } from '../src/config/index.js';
import { parsePrometheusConfig } from '../src/config/index.js';
import { resolveDnsTargetGroups } from '../src/discovery/dns.js';
import { parseTargetGroups, readFileTargetGroups } from '../src/discovery/file.js';
import { readHttpTargetGroups, validateHttpSdConfig } from '../src/discovery/http.js';
import { checkServiceDiscovery } from '../src/discovery/check.js';
import type { HttpClient } from '../src/util/http-client.js';

const directories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.clearAllMocks();
  resolverConfigMock.readFile.mockReset();
  resolverConfigMock.enabled = false;
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-discovery-'));
  directories.push(directory);
  return directory;
}

function dnsConfig(type: DnsSdConfig['type'], extra: Partial<DnsSdConfig> = {}): DnsSdConfig {
  return { names: ['service.example.'], type, port: 8080, refreshIntervalMs: 1_000, ...extra };
}

function dnsError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

describe('file service discovery', () => {
  test('parses target groups and rejects malformed shapes and labels', async () => {
    expect(parseTargetGroups([{ targets: ['a:80'], labels: { zone: 'west' }, extension: true }], 'inline', { rejectUnknownFields: false })).toEqual([
      { targets: ['a:80'], labels: { zone: 'west' } },
    ]);
    expect(() => parseTargetGroups({}, 'inline')).toThrow('sequence of target groups');
    expect(() => parseTargetGroups([null], 'inline')).toThrow('must be a mapping');
    expect(() => parseTargetGroups([{ targets: [], extra: true }], 'inline')).toThrow('not a supported target-group field');
    expect(() => parseTargetGroups([{ targets: 'a:80' }], 'inline')).toThrow('targets must be a sequence');
    expect(() => parseTargetGroups([{ targets: [''] }], 'inline')).toThrow('non-empty string');
    expect(() => parseTargetGroups([{ targets: ['a'], labels: [] }], 'inline')).toThrow('labels must be a mapping');
    expect(() => parseTargetGroups([{ targets: ['a'], labels: { zone: 2 } }], 'inline')).toThrow('must be a string');

    const directory = await temporaryDirectory();
    const path = join(directory, 'targets.yaml');
    await writeFile(path, '- targets: ["api:9090"]\n  labels:\n    team: platform\n');
    await expect(readFileTargetGroups(path)).resolves.toEqual([{ targets: ['api:9090'], labels: { team: 'platform' } }]);
    await writeFile(path, 'not: a sequence');
    await expect(readFileTargetGroups(path)).rejects.toThrow('sequence of target groups');
  });
});

describe('DNS service discovery', () => {
  test('formats A, AAAA, SRV, MX, and NS target groups with record labels', async () => {
    dnsMocks.resolve4.mockResolvedValueOnce(['192.0.2.10', '192.0.2.11']);
    await expect(resolveDnsTargetGroups(dnsConfig('A'), new AbortController().signal)).resolves.toEqual([{
      targets: ['192.0.2.10:8080', '192.0.2.11:8080'], labels: { __meta_dns_name: 'service.example.' },
    }]);

    dnsMocks.resolve6.mockResolvedValueOnce(['2001:db8::1']);
    await expect(resolveDnsTargetGroups(dnsConfig('AAAA'), new AbortController().signal)).resolves.toEqual([{
      targets: ['[2001:db8::1]:8080'], labels: { __meta_dns_name: 'service.example.' },
    }]);

    dnsMocks.resolveSrv.mockResolvedValueOnce([
      { name: 'backend.example.', port: 9000, priority: 1, weight: 2 },
      { name: '.', port: 80, priority: 1, weight: 1 },
    ]);
    await expect(resolveDnsTargetGroups(dnsConfig('SRV'), new AbortController().signal)).resolves.toEqual([{
      targets: ['backend.example:9000'], labels: {
        __meta_dns_name: 'service.example.', __meta_dns_srv_record_target: 'backend.example.', __meta_dns_srv_record_port: '9000',
      },
    }]);

    dnsMocks.resolveMx.mockResolvedValueOnce([{ exchange: 'mail.example.', priority: 5 }, { exchange: '.', priority: 10 }]);
    await expect(resolveDnsTargetGroups(dnsConfig('MX'), new AbortController().signal)).resolves.toEqual([{
      targets: ['mail.example:8080'], labels: { __meta_dns_name: 'service.example.', __meta_dns_mx_record_target: 'mail.example.' },
    }]);

    dnsMocks.resolveNs.mockResolvedValueOnce(['ns.example.', '.']);
    await expect(resolveDnsTargetGroups(dnsConfig('NS'), new AbortController().signal)).resolves.toEqual([{
      targets: ['ns.example:8080'], labels: { __meta_dns_name: 'service.example.', __meta_dns_ns_record_target: 'ns.example.' },
    }]);
  });

  test('handles missing answers, optional ports, resolver errors, and cancellation', async () => {
    dnsMocks.resolve4.mockRejectedValueOnce(dnsError('ENODATA'));
    await expect(resolveDnsTargetGroups(dnsConfig('A', { port: undefined }), new AbortController().signal)).resolves.toEqual([]);
    dnsMocks.resolveSrv.mockResolvedValueOnce([{ name: 'backend.example.', port: 0, priority: 0, weight: 0 }]);
    await expect(resolveDnsTargetGroups(dnsConfig('SRV', { port: undefined }), new AbortController().signal)).resolves.toEqual([{
      targets: ['backend.example:0'], labels: {
        __meta_dns_name: 'service.example.', __meta_dns_srv_record_target: 'backend.example.', __meta_dns_srv_record_port: '0',
      },
    }]);
    dnsMocks.resolve4.mockRejectedValueOnce(dnsError('EIO'));
    await expect(resolveDnsTargetGroups(dnsConfig('A'), new AbortController().signal)).rejects.toThrow('EIO');
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    await expect(resolveDnsTargetGroups(dnsConfig('A'), controller.signal)).rejects.toThrow('already cancelled');
    expect(dnsMocks.cancel).not.toHaveBeenCalled();
  });

  test('uses resolver search options and advances through empty candidates', async () => {
    resolverConfigMock.enabled = true;
    resolverConfigMock.readFile.mockResolvedValueOnce([
      'domain fallback.example',
      'options rotate',
      'options ndots:invalid',
      'options ndots:-1',
      'options ndots:1',
      'search example.test example.test',
    ].join('\n'));
    dnsMocks.resolve4.mockImplementation(async (name) => {
      if (name === 'api.example.test') {return [];}
      if (name === 'api') {return ['198.51.100.10'];}
      if (name === 'api.example') {return ['198.51.100.11'];}
      return [];
    });
    const names = ['api', 'api.example'];
    try {
      await expect(resolveDnsTargetGroups(dnsConfig('A', { names }), new AbortController().signal)).resolves.toMatchObject([
        { targets: ['198.51.100.10:8080'] },
        { targets: ['198.51.100.11:8080'] },
      ]);
      expect(dnsMocks.resolve4.mock.calls.map(([name]) => name).sort()).toEqual([
        'api', 'api.example', 'api.example.test',
      ]);
    } finally {
      dnsMocks.resolve4.mockImplementation(async () => []);
    }
  });

  test('uses resolver defaults on config read failure and skips empty records without ports', async () => {
    resolverConfigMock.enabled = true;
    resolverConfigMock.readFile.mockResolvedValue('');
    resolverConfigMock.readFile.mockRejectedValueOnce(new Error('resolver config unavailable'));
    dnsMocks.resolve4.mockResolvedValueOnce([]);
    await expect(resolveDnsTargetGroups(dnsConfig('A'), new AbortController().signal)).resolves.toEqual([]);

    dnsMocks.resolveMx.mockResolvedValueOnce([{ exchange: 'mail.example.', priority: 1 }]);
    await expect(resolveDnsTargetGroups(dnsConfig('MX', { port: undefined }), new AbortController().signal))
      .resolves.toEqual([]);

    dnsMocks.resolve4.mockRejectedValueOnce(new Error('resolver failed without a code'));
    await expect(resolveDnsTargetGroups(dnsConfig('A'), new AbortController().signal))
      .rejects.toThrow('resolver failed without a code');
  });

  test('cancels resolver work when the caller aborts during resolver configuration read', async () => {
    resolverConfigMock.enabled = true;
    let finishRead: ((value: string) => void) | undefined;
    resolverConfigMock.readFile.mockImplementationOnce(() => new Promise<string>((resolve) => {
      finishRead = resolve;
    }));
    const controller = new AbortController();
    const reason = new Error('stop DNS lookup');
    const pending = resolveDnsTargetGroups(dnsConfig('A'), controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(reason);
    finishRead?.('search example.test');
    await expect(pending).rejects.toBe(reason);
    expect(dnsMocks.cancel).toHaveBeenCalledTimes(1);
  });
});

describe('HTTP service discovery', () => {
  function client(response: Response): HttpClient {
    return { request: vi.fn(async () => response), close: vi.fn() } as unknown as HttpClient;
  }

  test('validates JSON target responses and adds canonical source labels', async () => {
    const config: HttpSdConfig = { url: 'https://sd.example:443/targets', refreshIntervalMs: 60_000 };
    const success = client(new Response(JSON.stringify([{ targets: ['api:9090'], labels: { team: 'platform', __meta_url: 'old' }, ignored: true }]), {
      status: 200, headers: { 'content-type': 'Application/JSON; charset=utf-8' },
    }));
    await expect(readHttpTargetGroups(config, process.cwd(), new AbortController().signal, success)).resolves.toEqual([{
      targets: ['api:9090'], labels: { team: 'platform', __meta_url: 'https://sd.example/targets' },
    }]);
    expect(success.request).toHaveBeenCalledWith(config.url, expect.objectContaining({
      headers: expect.objectContaining({ accept: 'application/json', 'x-prometheus-refresh-interval-seconds': '60' }),
    }));
    expect(success.close).not.toHaveBeenCalled();

    await expect(readHttpTargetGroups(config, '', new AbortController().signal, client(new Response('oops', { status: 503 }))))
      .rejects.toThrow('HTTP 503');
    await expect(readHttpTargetGroups(config, '', new AbortController().signal, client(new Response('{}', { status: 200 }))))
      .rejects.toThrow('requires application/json');
    await expect(readHttpTargetGroups(config, '', new AbortController().signal, client(new Response('{', {
      status: 200, headers: { 'content-type': 'application/json' },
    })))).rejects.toThrow('invalid JSON');
    await expect(readHttpTargetGroups(config, '', new AbortController().signal, client(new Response('{}', {
      status: 200, headers: { 'content-type': 'application/json' },
    })))).rejects.toThrow('sequence of target groups');
    await validateHttpSdConfig(config, process.cwd());
  });
});

describe('service discovery checks', () => {
  test('observes file-discovered targets and reports invalid jobs, timeouts, and source failures', async () => {
    const directory = await temporaryDirectory();
    await writeFile(join(directory, 'targets.json'), JSON.stringify([
      { targets: ['api:9090'], labels: { zone: 'west' } },
      { targets: ['api:9090'], labels: { zone: 'west' } },
    ]));
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'api', file_sd_configs: [{ files: ['targets.json'], refresh_interval: '1h' }],
    }] });
    const inspections = await checkServiceDiscovery(config, 'api', directory, 250);
    expect(inspections).toHaveLength(1);
    expect(inspections[0]?.discoveredLabels).toContainEqual({ name: '__address__', value: 'api:9090' });
    expect(inspections[0]?.discoveredLabels).toContainEqual({ name: '__meta_filepath', value: join(directory, 'targets.json') });
    await expect(checkServiceDiscovery(config, 'missing', directory, 10)).rejects.toThrow('does not exist');
    await expect(checkServiceDiscovery(config, 'api', directory, -1)).rejects.toThrow('non-negative safe integer');
    const noJobs = parsePrometheusConfig({ scrape_configs: [] });
    await expect(checkServiceDiscovery(noJobs, 'missing', directory, 10)).rejects.toThrow('(none)');
    await expect(checkServiceDiscovery(config, 'api', directory, 0)).resolves.toEqual([]);
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER);
    try {
      await expect(checkServiceDiscovery(config, 'api', directory, 1)).rejects.toThrow('safe timer range');
    } finally {
      dateNow.mockRestore();
    }

    await writeFile(join(directory, 'broken.yaml'), '- targets: [\n');
    const brokenConfig = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'broken', file_sd_configs: [{ files: ['broken.yaml'], refresh_interval: '1h' }],
    }] });
    await expect(checkServiceDiscovery(brokenConfig, 'broken', directory, 250)).rejects.toThrow('file_sd_configs[0]');
    await expect(checkServiceDiscovery(brokenConfig, 'broken', directory, 0)).resolves.toEqual([]);
  });

  test('checks DNS and HTTP discovered targets through their refresh loops', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify([{ targets: ['http-target:8080'], labels: { source: 'http' } }]));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('HTTP discovery fixture did not bind a TCP address');}

    resolverConfigMock.enabled = true;
    resolverConfigMock.readFile.mockResolvedValue('options ndots:1\n');
    dnsMocks.resolve4.mockResolvedValueOnce(['192.0.2.24']);
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'mixed',
      dns_sd_configs: [{ names: ['service.example.'], type: 'A', port: 9090, refresh_interval: '1h' }],
      http_sd_configs: [{ url: `http://127.0.0.1:${address.port}/targets`, refresh_interval: '1h' }],
    }] });
    const inspections = await checkServiceDiscovery(
      config, 'mixed', process.cwd(), 5_000,
    );
    expect(inspections.map(({ discoveredLabels }) => discoveredLabels.find(({ name }) => name === '__address__')?.value))
      .toEqual(expect.arrayContaining(['192.0.2.24:9090', 'http-target:8080']));
    expect(inspections.find(({ discoveredLabels }) => discoveredLabels.some(({ name, value }) => name === '__meta_url'
      && value.endsWith('/targets')))).toBeDefined();
  });
});
