import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import type { AlertmanagerConfig } from '../src/config/index.js';
import { AlertmanagerNotifier } from '../src/notifier/index.js';
import { AlertmanagerDiscoveryManager } from '../src/notifier/discovery.js';
import { createTargets } from '../src/notifier/targets.js';
import type { AlertStatus } from '../src/rules/manager.js';
import type { DiscoveredGroup } from '../src/scrape/targets.js';

const servers: Server[] = [];

test('keeps valid discovered Alertmanager targets alongside invalid ones', () => {
  const config = parsePrometheusConfig({ alerting: {
    alertmanagers: [{}],
  } });
  const targets = createTargets(config.alertmanagerConfigs, [[{
    jobName: 'alerts',
    group: { targets: ['ftp://bad.example', 'good.example:9093'], labels: {} },
  }]]);
  expect(targets.map(({ url }) => url))
    .toEqual(['http://good.example:9093/api/v2/alerts']);
});

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {await new Promise((resolve) => setTimeout(resolve, 10));}
  expect(predicate()).toBe(true);
}

async function alertmanager(failureBody = 'maintenance'): Promise<{
  address: string;
  requests: Array<{ path: string | undefined; payload: unknown; count: number }>;
  failNext: (value: boolean) => void;
}> {
  const requests: Array<{ path: string | undefined; payload: unknown; count: number }> = [];
  let failure = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));}
    const bytes = Buffer.concat(chunks);
    requests.push({
      path: request.url,
      payload: JSON.parse(bytes.toString('utf8')) as unknown,
      count: bytes.length,
    });
    if (failure) {response.writeHead(503).end(failureBody);}
    else {response.writeHead(200).end();}
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {throw new Error('Expected a TCP address');}
  return {
    address: `127.0.0.1:${address.port}`,
    requests,
    failNext: (value) => { failure = value; },
  };
}

function status(name: string, state: AlertStatus['state'] = 'firing'): AlertStatus {
  const now = Date.now();
  return {
    name,
    state,
    labels: { alertname: name, job: 'api' },
    annotations: { summary: `${name} fired` },
    activeAt: now - 2_000,
    firedAt: state === 'firing' ? now - 1_000 : undefined,
    value: 3,
  };
}

describe('Alertmanager notifier', () => {
  test('sends firing and resolved alerts, merges labels, relabels, retries failures, and reloads', async () => {
    const receiver = await alertmanager();
    const config = parsePrometheusConfig({ alerting: {
      alert_relabel_configs: [{ source_labels: ['alertname'], regex: 'Ignored', action: 'drop' }],
      alertmanagers: [{
        scheme: 'http', path_prefix: '/alerts/', timeout: '1s',
        static_configs: [{ targets: [receiver.address], labels: { region: 'west' } }],
      }],
    } });
    const notifier = new AlertmanagerNotifier(
      config.alertmanagerConfigs,
      { cluster: 'prod', job: 'external' },
      config.alertRelabelConfigs,
      1_000,
    );
    expect(notifier.targets).toEqual([{ url: `http://${receiver.address}/alerts/api/v2/alerts` }]);
    await notifier.start();
    notifier.update([status('Ignored'), status('High')], Date.now());
    await waitFor(() => notifier.getMetrics().sent === 1);
    expect(notifier.getMetrics()).toMatchObject({ alertmanagers: 1, activeAlerts: 1, resolvedAlerts: 0, sent: 1, errors: 0 });
    const sent = receiver.requests[0]?.payload as Array<{ labels: Record<string, string>; annotations: Record<string, string>; endsAt: string }>;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      labels: { alertname: 'High', job: 'api', cluster: 'prod' },
      annotations: { summary: 'High fired' },
    });
    expect(receiver.requests[0]?.path).toBe('/alerts/api/v2/alerts');
    expect(receiver.requests[0]?.count).toBeGreaterThan(0);

    notifier.update([], Date.now());
    await waitFor(() => notifier.getMetrics().sent === 2);
    expect(notifier.getMetrics()).toMatchObject({ activeAlerts: 0, resolvedAlerts: 1 });
    const resolved = receiver.requests[1]?.payload as Array<{ endsAt: string }>;
    expect(resolved[0]?.endsAt).not.toBe('');

    receiver.failNext(true);
    notifier.update([status('High')], Date.now());
    await waitFor(() => notifier.getMetrics().errors === 1);
    receiver.failNext(false);
    notifier.update([status('High')], Date.now());
    await waitFor(() => notifier.getMetrics().sent === 3);
    expect(notifier.getMetrics()).toMatchObject({ sent: 3, errors: 1, activeAlerts: 1 });

    await notifier.reload([], {}, [], 1_000);
    expect(notifier.getMetrics().alertmanagers).toBe(0);
    await notifier.stop();
    await notifier.stop();
  });

  test('prepares without endpoints and validates malformed target addressing', async () => {
    const empty = new AlertmanagerNotifier([]);
    await empty.prepare();
    await empty.prepare();
    await empty.start();
    expect(empty.getMetrics()).toMatchObject({ alertmanagers: 0, sent: 0 });
    await empty.stop();

    const config = parsePrometheusConfig({ alerting: {
      alertmanagers: [{ static_configs: [{ targets: ['http://user:password@example.test:9093'] }] }],
    } });
    expect(() => new AlertmanagerNotifier(config.alertmanagerConfigs)).toThrow('credentials must be configured');
  });

  test('validates discovered target protocols, paths, TLS requirements, and conflicting settings', () => {
    const unsupportedProtocol = parsePrometheusConfig({ alerting: {
      alertmanagers: [{ static_configs: [{ targets: ['ftp://alerts.example:9093'] }] }],
    } });
    expect(() => new AlertmanagerNotifier(unsupportedProtocol.alertmanagerConfigs)).toThrow('Unsupported Alertmanager target protocol');

    const relabeledScheme = parsePrometheusConfig({ alerting: { alertmanagers: [{
      static_configs: [{ targets: ['alerts.example:9093'] }],
      relabel_configs: [{ source_labels: ['__address__'], target_label: '__scheme__', replacement: 'ftp' }],
    }] } });
    expect(() => new AlertmanagerNotifier(relabeledScheme.alertmanagerConfigs)).toThrow('scheme must be http or https');
    const relabeledPath = parsePrometheusConfig({ alerting: { alertmanagers: [{
      static_configs: [{ targets: ['alerts.example:9093'] }],
      relabel_configs: [{ source_labels: ['__address__'], target_label: '__alerts_path__', replacement: 'relative' }],
    }] } });
    expect(() => new AlertmanagerNotifier(relabeledPath.alertmanagerConfigs)).toThrow('absolute URL path');

    expect(() => parsePrometheusConfig({ alerting: {
      alertmanagers: [{ path_prefix: 'relative', static_configs: [{ targets: ['alerts.example:9093'] }] }],
    } })).toThrow('absolute URL path');

    const tlsOnHttp = parsePrometheusConfig({ alerting: {
      alertmanagers: [{
        static_configs: [{ targets: ['alerts.example:9093'] }],
        http_config: { tls_config: { insecure_skip_verify: true } },
      }],
    } });
    expect(() => new AlertmanagerNotifier(tlsOnHttp.alertmanagerConfigs)).toThrow('requires an https target');

    const conflicting = parsePrometheusConfig({ alerting: { alertmanagers: [
      { static_configs: [{ targets: ['alerts.example:9093'] }] },
      { static_configs: [{ targets: ['alerts.example:9093'] }], http_config: { proxy_url: 'http://proxy.example:8080' } },
    ] } });
    expect(() => new AlertmanagerNotifier(conflicting.alertmanagerConfigs)).toThrow('conflicting http_config');

    const dropped = parsePrometheusConfig({ alerting: { alertmanagers: [{
      static_configs: [{ targets: ['alerts.example:9093'] }],
      relabel_configs: [{ source_labels: ['__address__'], regex: '.*', action: 'drop' }],
    }] } });
    expect(new AlertmanagerNotifier(dropped.alertmanagerConfigs).targets).toEqual([]);
  });

  test('builds targets from relabeled labels and keeps the shortest duplicate timeout', async () => {
    const overridden = parsePrometheusConfig({ alerting: { alertmanagers: [{
      scheme: 'https',
      static_configs: [{
        targets: ['ignored.example:9093'],
        labels: { __address__: 'override.example:9093', __scheme__: 'https', __alerts_path__: '/custom' },
      }],
    }] } });
    const overrideNotifier = new AlertmanagerNotifier(overridden.alertmanagerConfigs);
    expect(overrideNotifier.targets).toEqual([{ url: 'https://override.example:9093/custom' }]);

    const fallback = parsePrometheusConfig({ alerting: { alertmanagers: [{
      scheme: 'https', path_prefix: '/fallback/',
      static_configs: [{ targets: ['alerts.example:9093'] }],
      relabel_configs: [{ regex: '^__(scheme|alerts_path)__$', action: 'labeldrop' }],
    }] } });
    expect(new AlertmanagerNotifier(fallback.alertmanagerConfigs).targets).toEqual([{
      url: 'https://alerts.example:9093/fallback/api/v2/alerts',
    }]);

    const duplicates = parsePrometheusConfig({ alerting: { alertmanagers: [
      { timeout: '2s', static_configs: [{ targets: ['duplicate.example:9093'] }] },
      { timeout: '1s', static_configs: [{ targets: ['duplicate.example:9093'] }] },
      { timeout: '3s', static_configs: [{ targets: ['duplicate.example:9093'] }] },
    ] } });
    const duplicateNotifier = new AlertmanagerNotifier(duplicates.alertmanagerConfigs);
    expect(duplicateNotifier.targets).toEqual([{ url: 'http://duplicate.example:9093/api/v2/alerts' }]);
    expect((duplicateNotifier as unknown as { endpoints: readonly { timeoutMs: number }[] }).endpoints[0]?.timeoutMs)
      .toBe(1_000);
    await duplicateNotifier.stop();

    const missingAddress = parsePrometheusConfig({ alerting: { alertmanagers: [{
      static_configs: [{ targets: ['alerts.example:9093'] }],
      relabel_configs: [{ regex: '^__address__$', action: 'labeldrop' }],
    }] } });
    expect(() => new AlertmanagerNotifier(missingAddress.alertmanagerConfigs)).toThrow('removed __address__');
  });

  test('adds discovered target metadata and reuses or closes synchronized clients', async () => {
    const config = parsePrometheusConfig({ alerting: { alertmanagers: [{ scheme: 'https' }] } });
    const notifier = new AlertmanagerNotifier(config.alertmanagerConfigs);
    const groups: readonly (readonly DiscoveredGroup[])[] = [[{
      jobName: 'alertmanager-discovery-0',
      group: { targets: ['alerts.example:9093'], labels: {} },
      filePath: '/etc/prometheus/targets.json',
    }]];
    const privateNotifier = notifier as unknown as {
      updateDiscoveredGroups(value: readonly (readonly DiscoveredGroup[])[]): Promise<void>;
      syncEndpoints(value: readonly { url: string; timeoutMs: number; httpConfig?: AlertmanagerConfig['httpConfig'] }[]): Promise<void>;
      endpoints: readonly { url: string; timeoutMs: number; httpConfig?: AlertmanagerConfig['httpConfig'] }[];
      lastErrors: Map<string, string>;
    };
    await privateNotifier.updateDiscoveredGroups(groups);
    expect(notifier.targets).toEqual([{ url: 'https://alerts.example:9093/api/v2/alerts' }]);
    await privateNotifier.syncEndpoints(privateNotifier.endpoints);
    privateNotifier.lastErrors.set(notifier.targets[0]!.url, 'old delivery error');
    await privateNotifier.syncEndpoints(privateNotifier.endpoints);
    expect(privateNotifier.lastErrors.size).toBe(1);
    await privateNotifier.updateDiscoveredGroups([]);
    expect(notifier.targets).toEqual([]);
    expect(privateNotifier.lastErrors.size).toBe(0);
    await notifier.stop();
  });

  test('tracks refiring and expired alerts while filling only empty labels', async () => {
    const notifier = new AlertmanagerNotifier([], { job: 'external', cluster: 'west' });
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      const missingAlertName = { ...status('NoName'), labels: { job: 'api' } };
      notifier.update([missingAlertName], 10_000);
      expect(notifier.getMetrics().activeAlerts).toBe(0);

      const firing = { ...status('High'), labels: { alertname: 'High', job: '' }, firedAt: undefined };
      notifier.update([firing], 10_000);
      const active = (notifier as unknown as { active: Map<string, { labels: Record<string, string>; startsAt: string }> }).active;
      expect([...active.values()][0]).toMatchObject({
        labels: { alertname: 'High', job: 'external', cluster: 'west' },
        startsAt: new Date(firing.activeAt).toISOString(),
      });

      notifier.update([status('High', 'pending')], 11_000);
      expect(notifier.getMetrics()).toMatchObject({ activeAlerts: 0, resolvedAlerts: 1 });
      notifier.update([firing], 12_000);
      expect(notifier.getMetrics()).toMatchObject({ activeAlerts: 1, resolvedAlerts: 0 });
      notifier.update([], 13_000);
      expect(notifier.getMetrics().resolvedAlerts).toBe(1);
      now.mockReturnValue(1_000_001);
      await (notifier as unknown as { sendCurrentAlerts(signal: AbortSignal): Promise<void> })
        .sendCurrentAlerts(new AbortController().signal);
      expect(notifier.getMetrics().resolvedAlerts).toBe(0);
      notifier.update([firing], 1_000_001);
      notifier.update([], 1_000_002);
      now.mockReturnValue(2_000_002);
      notifier.update([], 2_000_002);
      expect(notifier.getMetrics().resolvedAlerts).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  test('handles aborted and non-Error delivery failures without duplicate logs', async () => {
    const notifier = new AlertmanagerNotifier([]);
    const endpoint = { url: 'http://alerts.example:9093/api/v2/alerts', timeoutMs: 1_000 };
    const privateNotifier = notifier as unknown as {
      endpoints: readonly typeof endpoint[];
      requestSettings: Map<string, { client: { request: () => Promise<Response> }; httpConfigKey: string }>;
      sendCurrentAlerts(signal: AbortSignal): Promise<void>;
    };
    privateNotifier.endpoints = [endpoint];
    privateNotifier.requestSettings.set(endpoint.url, {
      client: { request: async () => { throw 'transport unavailable'; } }, httpConfigKey: '{}',
    });
    notifier.update([status('High')], Date.now());
    let output = '';
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    try {
      const signal = new AbortController().signal;
      await privateNotifier.sendCurrentAlerts(signal);
      await privateNotifier.sendCurrentAlerts(signal);
      expect(notifier.getMetrics().errors).toBe(2);
      expect(output.match(/transport unavailable/gu)).toHaveLength(1);

      for (const reason of [null, new Error('stopped')]) {
        await privateNotifier.sendCurrentAlerts({ aborted: true, reason } as AbortSignal);
      }
      expect(notifier.getMetrics().errors).toBe(2);

      privateNotifier.requestSettings.clear();
      await privateNotifier.sendCurrentAlerts(signal);
      expect(notifier.getMetrics().errors).toBe(3);
    } finally {
      stderr.mockRestore();
      await notifier.stop();
    }
  });

  test('invokes the periodic resend callback and keeps start idempotent', async () => {
    vi.useFakeTimers();
    const notifier = new AlertmanagerNotifier([]);
    const internal = notifier as unknown as {
      running: boolean;
      endpoints: readonly { url: string; timeoutMs: number }[];
      debounceTimer: NodeJS.Timeout | undefined;
      startDelivery(): void;
    };
    internal.running = true;
    internal.endpoints = [{ url: 'http://alerts.example:9093/api/v2/alerts', timeoutMs: 1_000 }];
    try {
      internal.startDelivery();
      await notifier.start();
      await vi.advanceTimersByTimeAsync(30_000);
      internal.debounceTimer = setTimeout(() => undefined, 60_000);
      await notifier.stop();
      expect(notifier.getMetrics()).toMatchObject({ alertmanagers: 1, activeAlerts: 0 });
    } finally {
      vi.useRealTimers();
      await notifier.stop();
    }
  });

  test('reloads while stopped and restores settings after a discovery failure', async () => {
    const notifier = new AlertmanagerNotifier([]);
    const internal = notifier as unknown as { discoveryManager: AlertmanagerDiscoveryManager };
    await notifier.reload([], {}, [], 1_000);
    const reload = vi.spyOn(internal.discoveryManager, 'reload')
      .mockRejectedValueOnce(new Error('discovery reload failed'))
      .mockResolvedValueOnce();
    const replacement = parsePrometheusConfig({ alerting: {
      alertmanagers: [{ static_configs: [{ targets: ['alerts.example:9093'] }] }],
    } });
    await expect(notifier.reload(replacement.alertmanagerConfigs, {}, [], 2_000))
      .rejects.toThrow('discovery reload failed');
    expect(reload).toHaveBeenCalledTimes(2);
    expect(notifier.targets).toEqual([]);
    await notifier.stop();
  });

  test('closes prepared clients when validation fails', async () => {
    const config = parsePrometheusConfig({ alerting: { alertmanagers: [{
      http_config: { basic_auth: { username: 'prometheus', password_file: '/missing/alertmanager-password' } },
    }] } });
    const notifier = new AlertmanagerNotifier(config.alertmanagerConfigs);
    const close = vi.fn(async () => undefined);
    (notifier as unknown as {
      requestSettings: Map<string, { client: { close: () => Promise<void> }; httpConfigKey: string }>;
    }).requestSettings.set('http://existing.example', { client: { close }, httpConfigKey: '{}' });
    await expect(notifier.prepare()).rejects.toThrow();
    expect(close).toHaveBeenCalledOnce();
    await notifier.stop();
  });

  test('closes previously created clients when endpoint preparation fails', async () => {
    const config = parsePrometheusConfig({ alerting: { alertmanagers: [
      { static_configs: [{ targets: ['first.example:9093'] }] },
      {
        static_configs: [{ targets: ['second.example:9093'] }],
        http_config: { basic_auth: { username: 'prometheus', password_file: '/missing/alertmanager-password' } },
      },
    ] } });
    const notifier = new AlertmanagerNotifier(config.alertmanagerConfigs);
    const syncEndpoints = (notifier as unknown as {
      syncEndpoints(value: readonly { url: string; timeoutMs: number; httpConfig?: AlertmanagerConfig['httpConfig'] }[]): Promise<void>;
      endpoints: readonly { url: string; timeoutMs: number; httpConfig?: AlertmanagerConfig['httpConfig'] }[];
    }).syncEndpoints.bind(notifier);
    await expect(syncEndpoints((notifier as unknown as {
      endpoints: readonly { url: string; timeoutMs: number; httpConfig?: AlertmanagerConfig['httpConfig'] }[];
    }).endpoints)).rejects.toThrow();
    await notifier.stop();
  });

  test('reports an Alertmanager error without a response body', async () => {
    const receiver = await alertmanager('');
    const config = parsePrometheusConfig({ alerting: {
      alertmanagers: [{ static_configs: [{ targets: [receiver.address] }] }],
    } });
    const notifier = new AlertmanagerNotifier(config.alertmanagerConfigs);
    try {
      await notifier.start();
      receiver.failNext(true);
      notifier.update([status('EmptyFailure')], Date.now());
      await waitFor(() => notifier.getMetrics().errors === 1);
      expect(notifier.getMetrics()).toMatchObject({ sent: 0, errors: 1 });
    } finally {
      await notifier.stop();
    }
  });

  test('closes failed HTTP clients and restores active endpoints after a rejected reload', async () => {
    const receiver = await alertmanager();
    const initial = parsePrometheusConfig({ alerting: {
      alertmanagers: [{ static_configs: [{ targets: [receiver.address] }] }],
    } });
    const unavailableCredential = parsePrometheusConfig({ alerting: {
      alertmanagers: [{
        static_configs: [{ targets: [receiver.address] }],
        http_config: { basic_auth: { username: 'prometheus', password_file: '/missing/alertmanager-password' } },
      }],
    } });
    const notifier = new AlertmanagerNotifier(initial.alertmanagerConfigs);
    await notifier.start();
    try {
      await expect(notifier.reload(
        unavailableCredential.alertmanagerConfigs,
        { cluster: 'new' },
        [],
        2_000,
      )).rejects.toThrow();
      expect(notifier.targets).toEqual([{ url: `http://${receiver.address}/api/v2/alerts` }]);
      expect(notifier.getMetrics().alertmanagers).toBe(1);
    } finally {
      await notifier.stop();
    }
  });

  test('reports errors while building an alert delivery cycle', async () => {
    const receiver = await alertmanager();
    const config = parsePrometheusConfig({ alerting: {
      alertmanagers: [{ static_configs: [{ targets: [receiver.address] }] }],
    } });
    const notifier = new AlertmanagerNotifier(config.alertmanagerConfigs);
    let output = '';
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    });
    const sendCurrentAlerts = vi.spyOn(notifier as unknown as { sendCurrentAlerts(signal: AbortSignal): Promise<void> }, 'sendCurrentAlerts')
      .mockRejectedValue(new Error('simulated cycle failure'));
    try {
      await notifier.start();
      await waitFor(() => output.includes('Alertmanager delivery cycle failed: simulated cycle failure'));
      expect(notifier.getMetrics()).toMatchObject({ sent: 0, errors: 0 });
      sendCurrentAlerts.mockRejectedValueOnce('simulated string failure');
      (notifier as unknown as { requestSend(): void }).requestSend();
      await waitFor(() => output.includes('Alertmanager delivery cycle failed: simulated string failure'));
    } finally {
      stderr.mockRestore();
      await notifier.stop();
    }
  });

  test('publishes discovered Alertmanager groups by their configuration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-alertmanager-discovery-'));
    const targetsFile = join(directory, 'targets.json');
    await writeFile(targetsFile, JSON.stringify([{ targets: ['alerts.example:9093'], labels: { region: 'west' } }]));
    const config = parsePrometheusConfig({ alerting: { alertmanagers: [{
      file_sd_configs: [{ files: [targetsFile], refresh_interval: '1s' }],
    }] } });
    const updates: unknown[] = [];
    const manager = new AlertmanagerDiscoveryManager(
      config.alertmanagerConfigs,
      directory,
      (groups) => { updates.push(groups); },
    );
    try {
      await manager.start();
      await waitFor(() => updates.some((groups) => {
        const first = (groups as Array<Array<{ group: { targets: readonly string[] } }>>)[0];
        return first?.some(({ group }) => group.targets.includes('alerts.example:9093')) ?? false;
      }));
      expect(updates).toContainEqual([[expect.objectContaining({
        jobName: 'alertmanager-discovery-0',
        group: expect.objectContaining({ targets: ['alerts.example:9093'], labels: { region: 'west' } }),
      })]]);
    } finally {
      await manager.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('restores Alertmanager discovery settings when a scrape reload fails', async () => {
    const manager = new AlertmanagerDiscoveryManager([], process.cwd(), () => undefined);
    const scrapeManager = (manager as unknown as { manager: { reload: (...args: never[]) => Promise<void> } }).manager;
    vi.spyOn(scrapeManager, 'reload').mockRejectedValue(new Error('discovery reload failed'));
    const replacement = parsePrometheusConfig({ alerting: {
      alertmanagers: [{ static_configs: [{ targets: ['alerts.example:9093'] }] }],
    } });

    await expect(manager.reload(replacement.alertmanagerConfigs)).rejects.toThrow('discovery reload failed');
    expect((manager as unknown as { configs: readonly unknown[] }).configs).toEqual([]);
    expect((manager as unknown as { jobNames: readonly string[] }).jobNames).toEqual([]);
    await manager.stop();
  });

  test('ignores groups from removed Alertmanager jobs and keeps its storage inert', async () => {
    const updates: unknown[] = [];
    const manager = new AlertmanagerDiscoveryManager([], process.cwd(), (groups) => { updates.push(groups); });
    const publish = (manager as unknown as {
      publish(groups: readonly DiscoveredGroup[]): Promise<void>;
    }).publish.bind(manager);

    await publish([{ jobName: 'removed-job', group: { targets: [], labels: {} } }]);
    expect(updates).toEqual([[]]);

    const storage = (manager as unknown as {
      manager: { storage: { append(samples: readonly unknown[]): Promise<void> } };
    }).manager.storage;
    await expect(storage.append([])).resolves.toBeUndefined();
    await manager.stop();
  });

  test('fills omitted Alertmanager discovery fields with empty lists', async () => {
    const manager = new AlertmanagerDiscoveryManager([{} as AlertmanagerConfig], process.cwd(), () => undefined);
    await expect(manager.validate()).resolves.toBeUndefined();
    await manager.stop();
  });
});
