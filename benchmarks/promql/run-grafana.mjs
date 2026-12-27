import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parsePrometheusConfig } from '../../dist/config/index.js';
import { createExemplar } from '../../dist/model/exemplar.js';
import { normalizeLabels } from '../../dist/model/labels.js';
import { createSample } from '../../dist/model/sample.js';
import { PromQLQueryEngine } from '../../dist/promql/engine.js';
import {
  closeHttpServer, createPrometheusHttpServer, listen,
} from '../../dist/server/http.js';
import { TimeSeriesDatabase } from '../../dist/tsdb/database.js';

assert.ok(process.env.GRAFANA_HOME, 'Set GRAFANA_HOME to a Grafana release');
const home = resolve(process.env.GRAFANA_HOME);
const host = '127.0.0.1';
const start = Date.UTC(2025, 0, 1);
const end = start + 300_000;
const jobs = ['api', 'worker'];
const metric = 'http_requests_total';
const step = 15_000;

async function seed(database) {
  const series = jobs.map((job) => normalizeLabels([
    { name: '__name__', value: metric }, { name: 'job', value: job },
  ]));
  const samples = series.flatMap((labels, index) =>
    Array.from({ length: 41 }, (_, i) => createSample({
      labels, timestamp: start + (i - 20) * step,
      value: 100 + (index + 1) * i * 15,
    })));
  await database.appendWithExemplars(samples, [createExemplar({
    seriesLabels: series[0], timestamp: end - step, value: 11,
    labels: [{ name: 'trace_id', value: 'sample-trace' }],
  })]);
}

async function provision(directory, port) {
  const path = join(directory, 'provisioning', 'datasources');
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'test.yaml'), `apiVersion: 1
datasources:
  - name: Local Prometheus
    uid: prom-ts
    type: prometheus
    access: proxy
    url: http://${host}:${port}
    jsonData:
      httpMethod: POST
      timeInterval: 15s
      prometheusType: Prometheus
      prometheusVersion: 3.17.0
      exemplarTraceIdDestinations:
        - name: trace_id
          url: http://localhost/trace
`);
}

async function checkQueries(url) {
  async function api(path, options) {
    const response = await fetch(url + '/api/' + path, {
      signal: AbortSignal.timeout(30_000), ...options,
    });
    const body = await response.text();
    assert.ok(response.ok, path + ' ' + body);
    return JSON.parse(body);
  }
  const health = await api('datasources/uid/prom-ts/health');
  assert.equal(health.status, 'OK');
  const panel = {
    datasource: { type: 'prometheus', uid: 'prom-ts' },
    intervalMs: step, maxDataPoints: 1000, format: 'time_series',
  };
  const { results } = await api('ds/query', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      from: String(start), to: String(end),
      queries: [{
        ...panel, refId: 'A', range: true, instant: false, exemplar: true,
        expr: 'sum by (job) (rate(http_requests_total{job=~"api|worker"}[1m]))',
      }, {
        ...panel, refId: 'B', range: false, instant: true,
        expr: 'sum(http_requests_total)',
      }],
    }),
  });
  assert.ok(!results.A.error, results.A.error);
  assert.ok(!results.B.error, results.B.error);
  const frames = results.A.frames;
  const times = Array.from({ length: 21 }, (_, i) => start + i * step);
  for (const [index, job] of jobs.entries()) {
    const frame = frames.find(({ schema }) =>
      schema.fields.some((field) => field.labels?.job === job));
    assert.deepEqual(frame.data.values, [times, times.map(() => index + 1)]);
  }
  const trace = frames.find(({ schema }) => schema.name === 'exemplar');
  const id = trace.schema.fields.findIndex(
    (field) => field.name === 'trace_id',
  );
  assert.deepEqual(trace.data.values[id], ['sample-trace']);
  assert.equal(results.B.frames[0].data.values[1][0], 2_000);

  const proxy = 'datasources/proxy/uid/prom-ts/api/v1/';
  const labels = await api(proxy + 'label/job/values?match%5B%5D=' + metric);
  assert.deepEqual(labels.data, jobs);
  const series = await api(proxy + 'series', {
    method: 'POST',
    body: new URLSearchParams({ 'match[]': metric, limit: '1' }),
  });
  assert.equal(series.data.length, 1);
  assert.deepEqual(series.warnings, ['results truncated due to limit']);
  const traces = await api(proxy + 'query_exemplars', {
    method: 'POST', body: new URLSearchParams({
      query: 'max_over_time(rate(http_requests_total[1m])[5m:15s])',
      start: String(start / 1000), end: String(end / 1000),
    }),
  });
  assert.equal(traces.data[0].exemplars[0].labels.trace_id, 'sample-trace');
}

async function runGrafana(directory) {
  const socket = createServer().listen(0, host);
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  const url = 'http://' + host + ':' + port;
  const child = spawn(join(home, 'bin', 'grafana'), [
    'server', '--homepath', home,
  ], {
    cwd: home, env: {
      PATH: process.env.PATH, HOME: directory, GOMAXPROCS: '2',
      GF_SERVER_HTTP_ADDR: host, GF_SERVER_HTTP_PORT: String(port),
      GF_PATHS_DATA: join(directory, 'data'),
      GF_PATHS_LOGS: join(directory, 'logs'),
      GF_PATHS_PLUGINS: join(directory, 'plugins'),
      GF_PATHS_PROVISIONING: join(directory, 'provisioning'),
      GF_AUTH_ANONYMOUS_ENABLED: 'true', GF_AUTH_ANONYMOUS_ORG_ROLE: 'Viewer',
      GF_SECURITY_DISABLE_INITIAL_ADMIN_CREATION: 'true',
      GF_PLUGINS_PREINSTALL_DISABLED: 'true',
      GF_PLUGINS_PUBLIC_KEY_RETRIEVAL_DISABLED: 'true',
      GF_ANALYTICS_REPORTING_ENABLED: 'false',
      GF_ANALYTICS_CHECK_FOR_UPDATES: 'false',
      GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES: 'false',
      GF_UNIFIED_ALERTING_ENABLED: 'false',
    },
  });
  let log = '';
  const record = (data) => {log = (log + data).slice(-4_096);};
  child.stdout.on('data', record);
  child.stderr.on('data', record);
  await once(child, 'spawn');
  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && child.exitCode === null) {
      const ready = await fetch(url + '/api/health', {
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
      await ready?.body?.cancel();
      if (ready?.ok) {
        await checkQueries(url);
        console.log('Grafana data source, panels, variables and traces passed');
        return;
      }
      await sleep(250);
    }
    throw new Error('Grafana startup failed\n' + log);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      try {await exited;} finally {clearTimeout(timer);}
    }
  }
}

const directory = await mkdtemp(join(tmpdir(), 'grafana-check-'));
let database;
let server;
try {
  database = await TimeSeriesDatabase.open({
    directory: join(directory, 'tsdb'), maxExemplars: 10,
  });
  await seed(database);
  server = createPrometheusHttpServer({
    database, queryEngine: new PromQLQueryEngine(database),
    config: parsePrometheusConfig({}), enableExemplarStorage: true,
    scrapeManager: { getTargetMetadata: () => [] },
  });
  await listen(server, { host, port: 0 });
  await provision(directory, server.address().port);
  await runGrafana(directory);
} finally {
  if (server?.listening) {await closeHttpServer(server);}
  await database?.close();
  await rm(directory, { recursive: true, force: true });
}
