import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import * as prometheusConfig from '../src/config/index.js';
import * as durations from '../src/util/duration.js';
import * as prometheusRegex from '../src/util/prometheus-regex.js';
import { AlertmanagerNotifier } from '../src/notifier/index.js';
import { RemoteReadManager, RemoteWriteManager } from '../src/remote/index.js';
import { PrometheusQueryLog } from '../src/server/query-log.js';
import { PrometheusTracingManager } from '../src/tracing/manager.js';
import { RuleManager } from '../src/rules/manager.js';
import { ScrapeManager } from '../src/scrape/manager.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { SHUTTING_DOWN_NOTIFICATION, StatusNotifications } from '../src/server/notifications.js';
import { parseCliArguments, resolveExternalUrlForTls, runCli } from '../src/cli.js';

const servers: Server[] = [];
const directories: string[] = [];

afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  vi.restoreAllMocks();
  process.exitCode = 0;
});

function capture(stream: NodeJS.WriteStream): { output(): string; restore(): void } {
  let text = '';
  const spy = vi.spyOn(stream, 'write').mockImplementation((chunk) => {
    text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  });
  return { output: () => text, restore: () => spy.mockRestore() };
}

async function unusedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  if (!address || typeof address === 'string') {throw new Error('Expected a TCP listener address');}
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

function failEverySecondCall(
  target: object,
  methodName: string,
  error: Error,
  shouldCount: (receiver: unknown) => boolean = () => true,
): () => number {
  const object = target as Record<string, (...args: any[]) => any>;
  const original = object[methodName]!;
  let calls = 0;
  vi.spyOn(object, methodName).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (!shouldCount(this)) {return original.apply(this, args);}
    calls += 1;
    if (calls % 2 === 0) {return Promise.reject(error);}
    return original.apply(this, args);
  });
  return () => calls;
}

describe('server command-line arguments', () => {
  test('applies defaults, repeated listen addresses, external URL prefixes, and enabled features', () => {
    const options = parseCliArguments([
      '--web.listen-address=[::1]:9090',
      '--web.listen-address=127.0.0.1:9091',
      '--web.external-url=https://prom.example/base/',
      '--web.route-prefix=metrics',
      '--storage.agent.retention.min-time=2h',
      '--storage.agent.retention.max-time=1h',
      '--storage.tsdb.retention.size=2GB',
      '--query.convert-classic-histograms-from=nhcb',
      '--enable-feature=promql-native-histograms-as-classic,exemplar-storage,openmetrics2,search-api,otlp-deltatocumulative',
      '--web.enable-remote-write-receiver',
      '--web.enable-admin-api=true',
      '--web.enable-otlp-receiver=false',
      '--agent',
    ]);
    expect(options).toMatchObject({
      listenAddresses: [{ host: '::1', port: 9090 }, { host: '127.0.0.1', port: 9091 }],
      externalUrl: 'https://prom.example/base', routePrefix: '/metrics',
      agentRetentionMinMs: 7_200_000, agentRetentionMaxMs: 7_200_000,
      retentionSizeBytes: 2 * 1024 ** 3, enableNativeHistogramsAsClassic: true,
      enableExemplarStorage: true, enableOpenMetrics2: true, enableSearchApi: true,
      enableOtlpDeltaToCumulative: true, enableRemoteWriteReceiver: true, enableAdminApi: true,
      enableOtlpReceiver: false, agent: true,
    });
    expect(parseCliArguments([])).toMatchObject({ configFile: 'prometheus.yml', storagePath: 'data', listenAddresses: [{ host: '0.0.0.0', port: 9090 }] });
    expect(parseCliArguments([
      '--storage.agent.retention.min-time=1501ms', '--storage.agent.retention.max-time=1501ms',
    ]).statusFlags['storage.agent.retention.max-time'])
      .toBe('1501ms');
  });

  test('uses HTTPS for a generated external URL when TLS is enabled', () => {
    const defaults = parseCliArguments([]);
    expect(defaults.externalUrlExplicit).toBe(false);
    expect(resolveExternalUrlForTls(defaults.externalUrl, defaults.externalUrlExplicit, true))
      .toBe(defaults.externalUrl.replace(/^http:/u, 'https:'));
    expect(resolveExternalUrlForTls(defaults.externalUrl, defaults.externalUrlExplicit, false))
      .toBe(defaults.externalUrl);

    const explicit = parseCliArguments(['--web.external-url=http://prom.example/metrics']);
    expect(explicit.externalUrlExplicit).toBe(true);
    expect(resolveExternalUrlForTls(explicit.externalUrl, explicit.externalUrlExplicit, true))
      .toBe('http://prom.example/metrics');
  });

  test('validates argument syntax, feature conflicts, sizes, and URL paths', () => {
    const invalid = [
      [['unexpected'], 'Unexpected argument'],
      [['--'], 'Flag name is empty'],
      [['--unknown'], 'Unknown flag'],
      [['--help=true'], 'does not accept a value'],
      [['--agent=maybe'], 'must be true or false'],
      [['--config.file'], 'needs a value'],
      [['--web.listen-address=host'], 'Invalid listen address'],
      [['--web.listen-address=[::1:9090'], 'Invalid listen address'],
      [['--web.listen-address=host]:9090'], 'Invalid listen address'],
      [['--web.listen-address=[host]:9090'], 'Invalid listen address'],
      [['--web.listen-address=[]:9090'], 'Invalid listen address'],
      [['--web.listen-address=host:65536'], 'Invalid port'],
      [['--log.level=trace'], '--log.level must be one of'],
      [['--web.external-url=ftp://prom.example'], 'HTTP or HTTPS'],
      [['--web.external-url=http://[invalid'], 'absolute HTTP or HTTPS URL'],
      [['--web.external-url=http://user:pass@prom.example'], 'without credentials'],
      [['--web.route-prefix=/metrics?x=1'], 'without a query'],
      [['--web.route-prefix=//other.example/metrics'], 'without a query or fragment'],
      [['--web.route-prefix=/%2e%2e/private'], 'dot segments'],
      [['--web.route-prefix=/%ZZ'], 'valid URL path encoding'],
      [['--storage.agent.retention.min-time=0s'], 'must be positive'],
      [['--query.timeout=0s'], 'must be positive'],
      [['--query.max-samples=0'], 'positive safe integer'],
      [['--query.max-concurrency=0'], 'positive safe integer'],
      [['--query.max-in-flight-samples=-1'], 'non-negative safe integer'],
      [['--web.remote-read.max-request-bytes=0'], 'positive safe integer'],
      [['--web.otlp.max-request-bytes=0'], 'positive safe integer'],
      [['--web.otlp.max-concurrent-requests=0'], 'positive safe integer'],
      [['--rules.max-concurrent-evals=0'], 'positive safe integer'],
      [['--web.max-notifications-subscribers=-1'], 'non-negative safe integer'],
      [['--web.search.max-limit=-1'], 'non-negative safe integer'],
      [['--web.cors.origin=['], 'valid RE2 expression'],
      [['--enable-feature=unknown'], 'Unsupported feature'],
      [['--enable-feature=otlp-deltatocumulative,otlp-native-delta-ingestion'], 'cannot be enabled together'],
      [['--query.convert-classic-histograms-from='], 'must be nhcb'],
      [['--query.convert-classic-histograms-from=prometheus'], 'only supports nhcb'],
      [['--query.convert-classic-histograms-from=nhcb'], 'requires --enable-feature'],
    ] as const;
    for (const [args, message] of invalid) {expect(() => parseCliArguments(args)).toThrow(message);}
  });

  test('maps the complete feature set and optional runtime flags', () => {
    const options = parseCliArguments([
      '--agent', '--web.enable-remote-write-receiver', '--web.enable-admin-api', '--web.enable-admin-api=false',
      '--web.enable-otlp-receiver=true', '--web.enable-lifecycle',
      '--config.file', 'custom.yml', '--storage.tsdb.path', 'blocks', '--storage.agent.path', 'agent-blocks',
      '--storage.tsdb.out-of-order-time-window=30s', '--storage.tsdb.retention.time=30d',
      '--storage.tsdb.retention.size=1TB', '--query.timeout=45s', '--query.max-samples=1000',
      '--query.max-concurrency=3', '--rules.max-concurrent-evals=2', '--web.search.max-limit=0',
      '--web.max-notifications-subscribers=0', '--web.cors.origin=^https://.*\\.example$',
      '--web.external-url=https://prom.example/prometheus/',
      '--enable-feature=promql-experimental-functions,promql-duration-expr,promql-unquoted-utf8-names,promql-binop-fill-modifiers,promql-delayed-name-removal,promql-native-histograms-as-classic,query-cost,promql-per-step-stats,search-api,use-start-timestamps,st-storage,st-synthesis,created-timestamp-zero-ingestion,concurrent-rule-eval,otlp-deltatocumulative,openmetrics2,zstd-scrape,metadata-relabeling,type-and-unit-labels,auto-recording-metadata,exemplar-storage,memory-snapshot-on-shutdown',
      '--query.convert-classic-histograms-from=nhcb',
    ]);
    expect(options).toMatchObject({
      configFile: 'custom.yml', storagePath: 'blocks', agentStoragePath: 'agent-blocks', agent: true,
      enableRemoteWriteReceiver: true, enableAdminApi: false, enableOtlpReceiver: true, enableLifecycle: true,
      enableExperimentalFunctions: true, enableUnquotedUTF8Names: true, enablePromQLBinopFillModifiers: true,
      enableDelayedNameRemoval: true, enableNativeHistogramsAsClassic: true, enableQueryCost: true,
      enablePerStepStats: true, enableSearchApi: true, storeStartTimestamps: true, synthesizeStartTimestamps: true,
      createdTimestampZeroIngestion: true, enableConcurrentRuleEval: true, enableOtlpDeltaToCumulative: true,
      enableOpenMetrics2: true, enableZstdScrape: true, enableMetadataRelabeling: true, enableTypeAndUnitLabels: true,
      enableAutoRecordingMetadata: true, enableExemplarStorage: true, enableMemorySnapshotOnShutdown: true,
      outOfOrderWindowMs: 30_000, retentionDurationMs: 30 * 24 * 60 * 60 * 1_000,
      retentionSizeBytes: 1_099_511_627_776, webSearchMaxLimit: 0, webMaxNotificationSubscribers: 0,
      routePrefix: '/prometheus',
    });
  });

  test('covers optional parser fallbacks and repeated feature flags', () => {
    const parseDuration = vi.spyOn(durations, 'parseDuration').mockReturnValue(1.5);
    try {
      const options = parseCliArguments([
        '--storage.agent.retention.min-time=1ms',
        '--storage.agent.retention.max-time=1ms',
        '--storage.tsdb.out-of-order-time-window=1ms',
        '--storage.tsdb.retention.time=1ms',
        '--storage.tsdb.retention.size=1B',
        '--enable-feature=promql-native-histograms-as-classic',
        '--enable-feature=search-api',
        '--web.route-prefix=/',
      ]);
      expect(options.agentRetentionMaxMs).toBe(1.5);
      expect(options.statusFlags['storage.agent.retention.max-time']).toBe('1.5ms');
      expect(options.statusFlags['enable-feature']).toBe('promql-native-histograms-as-classic,search-api');
      expect(options.statusFlags['query.convert-classic-histograms-from']).toBe('nhcb');
      expect(options.routePrefix).toBe('/');
      expect(options.outOfOrderWindowMs).toBe(1.5);
      expect(options.retentionDurationMs).toBe(1.5);
      expect(options.retentionSizeBytes).toBe(1);
    } finally {
      parseDuration.mockRestore();
    }
  });

  test('normalizes failures raised by URL and regex constructors', () => {
    const NativeUrl = URL;
    vi.stubGlobal('URL', class extends NativeUrl {
      constructor(input: string | URL, base?: string | URL) {
        if (String(input) === '/throw-from-url') {throw new Error('injected URL failure');}
        super(input, base);
      }
    });
    try {
      expect(() => parseCliArguments(['--web.route-prefix=/throw-from-url']))
        .toThrow('--web.route-prefix must be a URL path');
    } finally {
      vi.unstubAllGlobals();
    }

    const compileRegex = vi.spyOn(prometheusRegex, 'compilePrometheusRegex').mockImplementation(() => {
      throw 'injected regex failure';
    });
    try {
      expect(() => parseCliArguments([])).toThrow('--web.cors.origin must be a valid RE2 expression: injected regex failure');
    } finally {
      compileRegex.mockRestore();
    }
  });

  test('prints help and version without initializing runtime services', async () => {
    const output = capture(process.stdout);
    try {
      await runCli(['--help']);
      expect(output.output()).toContain('prometheus-ts');
      expect(output.output()).toContain('--web.enable-admin-api');
      output.restore();
      const version = capture(process.stdout);
      try {
        await runCli(['--version']);
        expect(version.output()).toMatch(/^prometheus-ts \d+\.\d+\.\d+\n$/u);
      } finally {
        version.restore();
      }
    } finally {
      output.restore();
    }
  });

  test('closes startup resources when the configured database path is a file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-startup-error-'));
    directories.push(directory);
    const configFile = join(directory, 'prometheus.yml');
    const storagePath = join(directory, 'not-a-directory');
    await writeFile(configFile, 'scrape_configs: []\n');
    await writeFile(storagePath, 'occupied');

    await expect(runCli([
      `--config.file=${configFile}`,
      `--storage.tsdb.path=${storagePath}`,
      '--web.listen-address=127.0.0.1:0',
    ])).rejects.toThrow();
  });

  test('closes runtime services when a manager fails before the maintenance timer starts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-manager-start-error-'));
    directories.push(directory);
    const configFile = join(directory, 'prometheus.yml');
    await writeFile(configFile, 'scrape_configs: []\n');
    const start = vi.spyOn(RemoteWriteManager.prototype, 'start').mockRejectedValue(new Error('remote writer start failed'));
    await expect(runCli([
      `--config.file=${configFile}`,
      `--storage.tsdb.path=${join(directory, 'storage')}`,
      '--web.listen-address=127.0.0.1:0',
    ])).rejects.toThrow('remote writer start failed');
    expect(start).toHaveBeenCalledOnce();
  });

  test('starts the HTTP server, scrapes a target, serves a query, and shuts down cleanly', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-runtime-'));
    directories.push(directory);
    const metrics = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      response.end('# HELP runtime_metric A scrape target metric\n# TYPE runtime_metric gauge\nruntime_metric{source="fixture"} 7\n');
    });
    servers.push(metrics);
    await new Promise<void>((resolve, reject) => {
      metrics.once('error', reject);
      metrics.listen(0, '127.0.0.1', resolve);
    });
    const metricsAddress = metrics.address();
    if (!metricsAddress || typeof metricsAddress === 'string') {throw new Error('Expected metrics listener address');}

    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    const probeAddress = probe.address();
    if (!probeAddress || typeof probeAddress === 'string') {throw new Error('Expected probe listener address');}
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const configFile = join(directory, 'prometheus.yml');
    const rulesFile = join(directory, 'rules.yml');
    await writeFile(rulesFile, [
      'groups:', '  - name: fixture', '    rules:', '      - record: runtime_recorded', '        expr: runtime_metric', '',
    ].join('\n'));
    const configSource = [
      'global:',
      '  scrape_interval: 1s',
      '  scrape_timeout: 500ms',
      'rule_files:',
      '  - rules.yml',
      'scrape_configs:',
      '  - job_name: fixture',
      '    static_configs:',
      `      - targets: ["127.0.0.1:${metricsAddress.port}"]`,
    ].join('\n');
    await writeFile(configFile, configSource);
    const storagePath = join(directory, 'storage');
    let settled = false;
    let startupError: unknown;
    const running = runCli([
      `--config.file=${configFile}`,
      `--storage.tsdb.path=${storagePath}`,
      `--web.listen-address=127.0.0.1:${probeAddress.port}`,
      '--web.enable-lifecycle',
    ]).then(() => { settled = true; }, (error: unknown) => { startupError = error; settled = true; });
    const baseUrl = `http://127.0.0.1:${probeAddress.port}`;
    try {
      let queryResponse: Response | undefined;
      const deadline = Date.now() + 8_000;
      while (!settled && Date.now() < deadline) {
        try {
          const response = await fetch(`${baseUrl}/api/v1/query?query=runtime_metric`);
          if (response.ok) {
            const body = await response.json() as { status?: string; data?: { result?: unknown[] } };
            if (body.status === 'success' && (body.data?.result?.length ?? 0) > 0) {
              queryResponse = response;
              break;
            }
          }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (startupError !== undefined) {throw startupError;}
      expect(queryResponse).toBeDefined();
      const body = await (await fetch(`${baseUrl}/api/v1/query?query=runtime_metric`)).json() as {
        status: string;
        data: { result: Array<{ metric: Record<string, string>; value: [number, string] }> };
      };
      expect(body.status).toBe('success');
      expect(body.data.result[0]).toMatchObject({ metric: { __name__: 'runtime_metric', source: 'fixture' }, value: [expect.any(Number), '7'] });
      expect(await (await fetch(`${baseUrl}/metrics`)).text()).toContain('prometheus_engine_query_log_enabled');

      const successfulReload = await fetch(`${baseUrl}/-/reload`, { method: 'POST' });
      expect(successfulReload.status).toBe(200);

      const hangupOutput = capture(process.stderr);
      try {
        process.emit('SIGHUP');
        expect((await fetch(`${baseUrl}/-/reload`, { method: 'POST' })).status).toBe(200);
        expect(hangupOutput.output()).toContain('Prometheus configuration reloaded.');
      } finally {
        hangupOutput.restore();
      }

      await writeFile(rulesFile, [
        'groups:', '  - name: fixture-updated', '    rules:', '      - record: runtime_recorded', '        expr: runtime_metric * 2', '',
      ].join('\n'));
      const failedRuntimeReload = configSource.replace(
        'scrape_interval: 1s',
        `scrape_interval: 2s\n  query_log_file: ${JSON.stringify(join(directory, 'missing', 'queries.log'))}`,
      );
      await writeFile(configFile, failedRuntimeReload);
      const rolledBackReload = await fetch(`${baseUrl}/-/reload`, { method: 'POST' });
      expect(rolledBackReload.status).toBe(500);
      const runtimeAfterRollback = await (await fetch(`${baseUrl}/api/v1/status/runtimeinfo`)).json() as {
        data?: { reloadConfigSuccess?: boolean };
      };
      expect(runtimeAfterRollback.data?.reloadConfigSuccess).toBe(false);
      expect((await fetch(`${baseUrl}/api/v1/query?query=runtime_metric`)).status).toBe(200);

      await writeFile(configFile, configSource);
      expect((await fetch(`${baseUrl}/-/reload`, { method: 'POST' })).status).toBe(200);
      await writeFile(configFile, 'scrape_configs: [\n');
      const failedReload = await fetch(`${baseUrl}/-/reload`, { method: 'POST' });
      expect(failedReload.status).toBe(500);
      await writeFile(configFile, configSource);
      expect((await fetch(`${baseUrl}/-/reload`, { method: 'POST' })).status).toBe(200);
      expect((await fetch(`${baseUrl}/-/quit`, { method: 'POST' })).status).toBe(200);
    } finally {
      if (!settled) {process.emit('SIGINT');}
      await running;
    }
    expect(settled).toBe(true);
    expect(startupError).toBeUndefined();
  });

  test('starts and shuts down in Agent mode with the restricted query surface', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-agent-runtime-'));
    directories.push(directory);
    const configFile = join(directory, 'prometheus.yml');
    await writeFile(configFile, 'scrape_configs: []\n');
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    const probeAddress = probe.address();
    if (!probeAddress || typeof probeAddress === 'string') {throw new Error('Expected probe listener address');}
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const output = capture(process.stdout);
    const errorOutput = capture(process.stderr);
    let settled = false;
    let startupError: unknown;
    const running = runCli([
      `--config.file=${configFile}`,
      `--storage.agent.path=${join(directory, 'agent-storage')}`,
      `--web.listen-address=127.0.0.1:${probeAddress.port}`,
      '--agent',
    ]).then(() => { settled = true; }, (error: unknown) => { startupError = error; settled = true; });
    const baseUrl = `http://127.0.0.1:${probeAddress.port}`;
    try {
      let ready = false;
      const deadline = Date.now() + 8_000;
      while (!settled && Date.now() < deadline) {
        try {
          ready = (await fetch(`${baseUrl}/-/ready`)).status === 200;
          if (ready) {break;}
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (startupError !== undefined) {throw startupError;}
      expect(ready).toBe(true);
      expect(output.output()).toContain('prometheus-ts listening on');
      expect((await fetch(`${baseUrl}/api/v1/query?query=vector(1)`)).status).toBe(404);
      process.emit('SIGHUP');
      const reloadDeadline = Date.now() + 5_000;
      while (!errorOutput.output().includes('Prometheus configuration reloaded.') && Date.now() < reloadDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errorOutput.output()).toContain('Prometheus configuration reloaded.');
    } finally {
      process.emit('SIGINT');
      await running;
      output.restore();
      errorOutput.restore();
    }
    expect(settled).toBe(true);
    expect(startupError).toBeUndefined();
  });

  test('starts with retention overrides, query limits, exemplars, and HTTPS', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-https-'));
    directories.push(directory);
    const port = await unusedPort();
    const configFile = join(directory, 'prometheus.yml');
    const webConfigFile = join(directory, 'web.yml');
    await writeFile(configFile, 'global:\n  query_max_duration: 30s\nscrape_configs: []\n');
    await writeFile(webConfigFile, [
      'tls_server_config:',
      `  cert_file: ${JSON.stringify(join(process.cwd(), 'test/fixtures/web-config-test-cert.pem'))}`,
      `  key_file: ${JSON.stringify(join(process.cwd(), 'test/fixtures/web-config-test-key.pem'))}`,
      'http_server_config:',
      '  http2: false',
    ].join('\n'));

    const output = capture(process.stdout);
    const errorOutput = capture(process.stderr);
    let settled = false;
    let startupError: unknown;
    const running = runCli([
      `--config.file=${configFile}`,
      `--storage.tsdb.path=${join(directory, 'storage')}`,
      `--web.config.file=${webConfigFile}`,
      `--web.listen-address=127.0.0.1:${port}`,
      '--storage.tsdb.out-of-order-time-window=1s',
      '--storage.tsdb.retention.time=2d',
      '--storage.tsdb.retention.size=1GB',
      '--enable-feature=exemplar-storage',
    ]).then(() => { settled = true; }, (error: unknown) => { startupError = error; settled = true; });
    try {
      const deadline = Date.now() + 8_000;
      while (!settled && !output.output().includes('prometheus-ts listening on') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (startupError !== undefined) {throw startupError;}
      expect(output.output()).toContain(`prometheus-ts listening on https://127.0.0.1:${port}`);
      const flagsBody = await new Promise<string>((resolve, reject) => {
        const request = httpsRequest(`https://127.0.0.1:${port}/api/v1/status/flags`, {
          rejectUnauthorized: false,
        }, (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
          response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
        request.once('error', reject);
        request.end();
      });
      const flags = JSON.parse(flagsBody) as { data: Readonly<Record<string, string>> };
      const defaultUrl = parseCliArguments([`--web.listen-address=127.0.0.1:${port}`]).externalUrl;
      expect(flags.data['web.external-url'])
        .toBe(resolveExternalUrlForTls(defaultUrl, false, true));
      process.emit('SIGHUP');
      const reloadDeadline = Date.now() + 5_000;
      while (!errorOutput.output().includes('Prometheus configuration reloaded.') && Date.now() < reloadDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errorOutput.output()).toContain('Prometheus configuration reloaded.');
    } finally {
      if (!settled) {process.emit('SIGINT');}
      await running;
      output.restore();
      errorOutput.restore();
    }
    expect(settled).toBe(true);
    expect(startupError).toBeUndefined();
  });

  test('cleans up initialized services when startup wiring fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-wiring-error-'));
    directories.push(directory);
    const configFile = join(directory, 'prometheus.yml');
    await writeFile(configFile, 'scrape_configs: []\n');
    const original = Object.getOwnPropertyDescriptor(Object.prototype, 'ruleManager');
    const queryLogClose = vi.spyOn(PrometheusQueryLog.prototype, 'close').mockRejectedValue(new Error('injected query-log close failure'));
    Object.defineProperty(Object.prototype, 'ruleManager', {
      configurable: true,
      set() { throw new Error('Injected runtime wiring failure'); },
    });
    try {
      await expect(runCli([
        `--config.file=${configFile}`,
        `--storage.tsdb.path=${join(directory, 'storage')}`,
        '--web.listen-address=127.0.0.1:0',
      ])).rejects.toThrow('Injected runtime wiring failure');
    } finally {
      if (original) {Object.defineProperty(Object.prototype, 'ruleManager', original);}
      else {delete (Object.prototype as { ruleManager?: unknown }).ruleManager;}
    }
    expect(queryLogClose).toHaveBeenCalledOnce();
  });

  test('reports aggregated errors when reload rollback fails across services', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-rollback-errors-'));
    directories.push(directory);
    const configFile = join(directory, 'prometheus.yml');
    const rulesFile = join(directory, 'rules.yml');
    await writeFile(rulesFile, [
      'groups:', '  - name: initial', '    rules:', '      - record: runtime_recorded', '        expr: vector(1)', '',
    ].join('\n'));
    const initialConfig = [
      'global:', '  scrape_interval: 1s', '  scrape_timeout: 500ms',
      'rule_files:', '  - rules.yml', 'scrape_configs:', '  - job_name: empty', '    honor_labels: false',
      '    static_configs: []', '',
    ].join('\n');
    await writeFile(configFile, initialConfig);

    const output = capture(process.stdout);
    const errorOutput = capture(process.stderr);
    let settled = false;
    let startupError: unknown;
    const running = runCli([
      `--config.file=${configFile}`,
      `--storage.tsdb.path=${join(directory, 'storage')}`,
      '--web.listen-address=127.0.0.1:0',
    ]).then(() => { settled = true; }, (error: unknown) => { startupError = error; settled = true; });
    const readyDeadline = Date.now() + 8_000;
    while (!settled && !output.output().includes('prometheus-ts listening on') && Date.now() < readyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (startupError !== undefined) {throw startupError;}
    expect(output.output()).toContain('prometheus-ts listening on');

    const notifierReloadError = new Error('notifier rollback failed');
    const remoteWriteReloadError = new Error('remote write rollback failed');
    const remoteReadReloadError = new Error('remote read rollback failed');
    const rulesReloadError = new Error('rules rollback failed');
    const databaseReconfigureError = new Error('database rollback failed');
    const tracingConfigureError = new Error('tracing rollback failed');
    const rollbackCallCounts = [
      failEverySecondCall(
        ScrapeManager.prototype,
        'reload',
        new Error('scrape rollback failed'),
        (receiver) => (receiver as { discoveryOnly: boolean }).discoveryOnly === false,
      ),
      failEverySecondCall(AlertmanagerNotifier.prototype, 'reload', notifierReloadError),
      failEverySecondCall(RemoteWriteManager.prototype, 'reload', remoteWriteReloadError),
      failEverySecondCall(RemoteReadManager.prototype, 'reload', remoteReadReloadError),
      failEverySecondCall(RuleManager.prototype, 'reload', rulesReloadError),
      failEverySecondCall(TimeSeriesDatabase.prototype, 'reconfigure', databaseReconfigureError),
      failEverySecondCall(PrometheusTracingManager.prototype, 'configure', tracingConfigureError),
    ];
    vi.spyOn(PrometheusQueryLog.prototype, 'configure').mockRejectedValueOnce(new Error('query log apply failed'));

    await writeFile(rulesFile, [
      'groups:', '  - name: updated', '    rules:', '      - record: runtime_recorded', '        expr: vector(2)', '',
    ].join('\n'));
    await writeFile(configFile, initialConfig.replace('honor_labels: false', 'honor_labels: true'));
    process.emit('SIGHUP');
    try {
      const reloadDeadline = Date.now() + 8_000;
      while (!errorOutput.output().includes('rollback was incomplete') && Date.now() < reloadDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errorOutput.output()).toContain('Prometheus configuration reload failed: Configuration reload failed and runtime rollback was incomplete');
      expect(rollbackCallCounts.map((readCalls) => readCalls())).toEqual([2, 2, 2, 2, 2, 2, 2]);
    } finally {
      process.emit('SIGINT');
      await running;
      output.restore();
      errorOutput.restore();
      vi.restoreAllMocks();
    }
    expect(startupError).toBeUndefined();
  });

  test('covers early rollback exits and missing retention-size configuration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-early-rollback-'));
    directories.push(directory);
    const configFile = join(directory, 'prometheus.yml');
    const initialConfig = [
      'scrape_configs:', '  - job_name: empty', '    honor_labels: false', '    static_configs: []', '',
    ].join('\n');
    await writeFile(configFile, initialConfig);
    const parsedInitial = await prometheusConfig.loadPrometheusConfig(configFile, {
      preferStartTimestampProtocols: false,
      enableOpenMetrics2: false,
    });
    vi.spyOn(prometheusConfig, 'loadPrometheusConfig')
      .mockResolvedValueOnce({ ...parsedInitial, retentionSizeBytes: undefined });
    const output = capture(process.stdout);
    const errors = capture(process.stderr);
    let settled = false;
    let startupError: unknown;
    const running = runCli([
      `--config.file=${configFile}`,
      `--storage.tsdb.path=${join(directory, 'storage')}`,
      '--web.listen-address=127.0.0.1:0',
    ]).then(() => { settled = true; }, (error: unknown) => { startupError = error; settled = true; });
    try {
      const startDeadline = Date.now() + 8_000;
      while (!settled && !output.output().includes('prometheus-ts listening on') && Date.now() < startDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (startupError !== undefined) {throw startupError;}
      expect(output.output()).toContain('prometheus-ts listening on');

      await writeFile(configFile, initialConfig.replace('honor_labels: false', 'honor_labels: true'));
      const scrapeReload = vi.spyOn(ScrapeManager.prototype, 'reload')
        .mockRejectedValueOnce(new Error('scrape apply failed'));
      process.emit('SIGHUP');
      const scrapeDeadline = Date.now() + 5_000;
      while (!errors.output().includes('scrape apply failed') && Date.now() < scrapeDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errors.output()).toContain('Prometheus configuration reload failed: scrape apply failed');
      expect(scrapeReload).toHaveBeenCalledTimes(2);
      await writeFile(configFile, initialConfig);

      const notifierReload = vi.spyOn(AlertmanagerNotifier.prototype, 'reload')
        .mockRejectedValueOnce(new Error('notifier apply failed'));
      process.emit('SIGHUP');
      const notifierDeadline = Date.now() + 5_000;
      while (!errors.output().includes('notifier apply failed') && Date.now() < notifierDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errors.output()).toContain('Prometheus configuration reload failed: notifier apply failed');
      expect(notifierReload).toHaveBeenCalledTimes(2);

      const loaderFailure = vi.spyOn(prometheusConfig, 'loadPrometheusConfig').mockRejectedValueOnce('reload string failure');
      process.emit('SIGHUP');
      const stringFailureDeadline = Date.now() + 5_000;
      while (!errors.output().includes('reload string failure') && Date.now() < stringFailureDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errors.output()).toContain('Prometheus configuration reload failed: reload string failure');
      loaderFailure.mockRestore();

      const parsed = await prometheusConfig.loadPrometheusConfig(configFile, {
        preferStartTimestampProtocols: false,
        enableOpenMetrics2: false,
      });
      const loaderWithMissingRetentionSize = vi.spyOn(prometheusConfig, 'loadPrometheusConfig')
        .mockResolvedValueOnce({ ...parsed, retentionSizeBytes: undefined });
      process.emit('SIGHUP');
      const successDeadline = Date.now() + 5_000;
      while (!errors.output().includes('Prometheus configuration reloaded.') && Date.now() < successDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errors.output()).toContain('Prometheus configuration reloaded.');
      expect(loaderWithMissingRetentionSize).toHaveBeenCalledOnce();

      const remoteReadReload = vi.spyOn(RemoteReadManager.prototype, 'reload')
        .mockRejectedValueOnce(new Error('remote read apply failed'));
      process.emit('SIGHUP');
      const remoteReadDeadline = Date.now() + 5_000;
      while (!errors.output().includes('remote read apply failed') && Date.now() < remoteReadDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errors.output()).toContain('Prometheus configuration reload failed: remote read apply failed');
      expect(remoteReadReload).toHaveBeenCalledTimes(2);
    } finally {
      process.emit('SIGINT');
      await running;
      output.restore();
      errors.restore();
    }
    expect(settled).toBe(true);
    expect(startupError).toBeUndefined();
  });

  test('skips scraper rollback when remote-read reload fails first', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-read-first-'));
    directories.push(directory);
    const configFile = join(directory, 'prometheus.yml');
    await writeFile(configFile, 'scrape_configs: []\n');
    const output = capture(process.stdout);
    const errors = capture(process.stderr);
    let settled = false;
    let startupError: unknown;
    const running = runCli([
      `--config.file=${configFile}`,
      `--storage.tsdb.path=${join(directory, 'storage')}`,
      '--web.listen-address=127.0.0.1:0',
    ]).then(() => { settled = true; }, (error: unknown) => { startupError = error; settled = true; });
    try {
      const startDeadline = Date.now() + 8_000;
      while (!settled && !output.output().includes('prometheus-ts listening on') && Date.now() < startDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (startupError !== undefined) {throw startupError;}
      const reload = vi.spyOn(RemoteReadManager.prototype, 'reload')
        .mockRejectedValueOnce(new Error('remote read fails before scraper'));
      process.emit('SIGHUP');
      const reloadDeadline = Date.now() + 5_000;
      while (!errors.output().includes('remote read fails before scraper') && Date.now() < reloadDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(errors.output()).toContain('Prometheus configuration reload failed: remote read fails before scraper');
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      process.emit('SIGINT');
      await running;
      output.restore();
      errors.restore();
    }
    expect(settled).toBe(true);
    expect(startupError).toBeUndefined();
  });

  test('reports web-config reload and tracing shutdown failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-callbacks-'));
    directories.push(directory);
    const configFile = join(directory, 'prometheus.yml');
    const webConfigFile = join(directory, 'web.yml');
    await writeFile(configFile, [
      'tracing:', '  client_type: http', '  endpoint: https://collector.example:4318',
      '  sampling_fraction: 0', 'scrape_configs: []', '',
    ].join('\n'));
    await writeFile(webConfigFile, 'http_server_config:\n  http2: false\n');
    const port = await unusedPort();
    const output = capture(process.stdout);
    const errors = capture(process.stderr);
    const statusAddOriginal = StatusNotifications.prototype.add;
    vi.spyOn(StatusNotifications.prototype, 'add').mockImplementation(function (text) {
      if (text === SHUTTING_DOWN_NOTIFICATION) {return;}
      return statusAddOriginal.call(this, text);
    });
    const shutdown = vi.spyOn(TracerProvider.prototype, 'shutdown').mockRejectedValue(new Error('trace shutdown injection'));
    let settled = false;
    let startupError: unknown;
    const running = runCli([
      `--config.file=${configFile}`,
      `--storage.tsdb.path=${join(directory, 'storage')}`,
      `--web.config.file=${webConfigFile}`,
      `--web.listen-address=127.0.0.1:${port}`,
    ]).then(() => { settled = true; }, (error: unknown) => { startupError = error; settled = true; });
    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 8_000;
      let ready = false;
      while (!settled && Date.now() < deadline) {
        try {
          ready = (await fetch(`${baseUrl}/-/ready`)).status === 200;
          if (ready) {break;}
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      if (startupError !== undefined) {throw startupError;}
      expect(ready).toBe(true);
      await writeFile(webConfigFile, 'tls_server_config: []\n');
      await new Promise((resolve) => setTimeout(resolve, 225));
      await fetch(`${baseUrl}/metrics`);
      expect(errors.output()).toContain('Web configuration reload rejected: tls_server_config must be a mapping');
    } finally {
      process.emit('SIGINT');
      await running;
      output.restore();
      errors.restore();
    }
    expect(shutdown).toHaveBeenCalledOnce();
    expect(errors.output()).toContain('Tracing exporter shutdown failed: trace shutdown injection');
    expect(settled).toBe(true);
    expect(startupError).toBeUndefined();
  });

  test('reports startup compaction, replay, and scheduled maintenance failures', async () => {
    const scenarios: Array<Readonly<{
      startupCompaction: unknown;
      bootstrap: unknown;
      maintenance: readonly [unknown, unknown];
      messages: readonly string[];
    }>> = [
      {
        startupCompaction: new Error('startup compaction error'),
        bootstrap: new Error('bootstrap error'),
        maintenance: [new Error('scheduled compaction error'), 'scheduled compaction string'],
        messages: [
          'TSDB startup maintenance failed: startup compaction error',
          'Remote write startup replay failed: bootstrap error',
          'TSDB maintenance failed: scheduled compaction error',
          'TSDB maintenance failed: scheduled compaction string',
        ],
      },
      {
        startupCompaction: 'startup compaction string',
        bootstrap: 'bootstrap string',
        maintenance: ['scheduled compaction string', new Error('scheduled compaction error')],
        messages: [
          'TSDB startup maintenance failed: startup compaction string',
          'Remote write startup replay failed: bootstrap string',
          'TSDB maintenance failed: scheduled compaction string',
          'TSDB maintenance failed: scheduled compaction error',
        ],
      },
    ];

    for (const scenario of scenarios) {
      const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cli-maintenance-'));
      directories.push(directory);
      const configFile = join(directory, 'prometheus.yml');
      await writeFile(configFile, 'scrape_configs: []\n');
      const output = capture(process.stdout);
      const errors = capture(process.stderr);
      let maintenanceCallback: (() => void) | undefined;
      const nativeSetInterval = globalThis.setInterval;
      const setIntervalHandler: typeof setInterval = (handler, timeout, ...args) => {
        if (timeout === 60_000) {maintenanceCallback = handler as () => void;}
        return nativeSetInterval(handler, timeout, ...args);
      };
      vi.spyOn(globalThis, 'setInterval').mockImplementation(setIntervalHandler);
      vi.spyOn(TimeSeriesDatabase.prototype, 'compact')
        .mockRejectedValueOnce(scenario.startupCompaction)
        .mockRejectedValueOnce(scenario.maintenance[0])
        .mockRejectedValueOnce(scenario.maintenance[1]);
      vi.spyOn(RemoteWriteManager.prototype, 'needsBootstrap').mockReturnValue(true);
      vi.spyOn(RemoteWriteManager.prototype, 'bootstrap').mockRejectedValue(scenario.bootstrap);

      let settled = false;
      let startupError: unknown;
      const running = runCli([
        `--config.file=${configFile}`,
        `--storage.tsdb.path=${join(directory, 'storage')}`,
        '--web.listen-address=127.0.0.1:0',
      ]).then(() => { settled = true; }, (error: unknown) => { startupError = error; settled = true; });
      try {
        const deadline = Date.now() + 8_000;
        while (!settled && !output.output().includes('prometheus-ts listening on') && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (startupError !== undefined) {throw startupError;}
        expect(output.output()).toContain('prometheus-ts listening on');
        expect(maintenanceCallback).toBeDefined();
        for (const message of scenario.messages.slice(0, 2)) {
          const replayDeadline = Date.now() + 3_000;
          while (!errors.output().includes(message) && Date.now() < replayDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(errors.output()).toContain(message);
        }
        maintenanceCallback!();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(errors.output()).toContain(scenario.messages[2]);
        maintenanceCallback!();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(errors.output()).toContain(scenario.messages[3]);
      } finally {
        process.emit('SIGINT');
        await running;
        output.restore();
        errors.restore();
        vi.restoreAllMocks();
      }
      expect(settled).toBe(true);
      expect(startupError).toBeUndefined();
    }
  });
});
