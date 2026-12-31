import {
  monitorEventLoopDelay, performance, PerformanceObserver,
} from 'node:perf_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { writeHeapSnapshot } from 'node:v8';

const { values } = parseArgs({ options: {
  build: { type: 'string', default: 'dist' },
  series: { type: 'string', default: '10000' },
  samples: { type: 'string', default: '46' },
  runs: { type: 'string', default: '10' },
  'scrape-ms': { type: 'string', default: '2000' },
  'time-step-ms': { type: 'string', default: '0' },
  'duration-ms': { type: 'string', default: '0' },
  'max-rss-mib': { type: 'string', default: '0' },
  'heap-snapshot': { type: 'string' },
  'gc-stages': { type: 'boolean', default: false },
  transport: { type: 'string', default: 'both' },
  workloads: {
    type: 'string', default: 'tiny,regex,sum,topk,count,histogram,range',
  },
  profile: { type: 'boolean', default: false },
  stats: { type: 'boolean', default: false },
} });

function integer(name, minimum) {
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`--${name} must be an integer of at least ${minimum}`);
  }
  return value;
}

const seriesCount = integer('series', 3);
const sampleCount = integer('samples', 2);
const runs = integer('runs', 1);
const scrapeMs = integer('scrape-ms', 0);
const timeStepMs = integer('time-step-ms', 0);
const durationMs = integer('duration-ms', 0);
const maxRssMiB = integer('max-rss-mib', 0);
const queryOptions = values.stats ? { includeQueryStats: true } : {};
if (values['gc-stages'] && !globalThis.gc) {
  throw new Error('--gc-stages requires node --expose-gc');
}
if (!['direct', 'http', 'both'].includes(values.transport)) {
  throw new Error('--transport must be direct, http, or both');
}

const build = pathToFileURL(resolve(values.build) + '/');
const load = (path) => import(new URL(path, build));
const [
  databaseModule, engineModule, labelsModule, sampleModule, configModule,
  serverModule,
] = await Promise.all([
    load('tsdb/database.js'), load('promql/engine.js'), load('model/labels.js'),
    load('model/sample.js'), load('config/index.js'), load('server/http.js'),
  ]);
const { TimeSeriesDatabase } = databaseModule;
const { PromQLQueryEngine } = engineModule;
const { normalizeLabels } = labelsModule;
const { createSample } = sampleModule;

const responseProfiling = values.profile
  ? await Promise.all([
      load('server/http-query-utils.js'), load('server/http-response.js'),
    ])
  : undefined;

async function profileResponse(engine, query, range, end) {
  const [queryUtils, responseUtils] = responseProfiling;
  // Keep --build comparisons with releases that predate streaming.
  const matrix = queryUtils.streamTimeSeries
    ?? queryUtils.serializeTimeSeriesAsync;
  const instant = queryUtils.serializeInstant
    ?? queryUtils.serializeInstantAsync;
  const context = { checkTimeout() {} };
  const started = performance.now();
  const value = range
    ? await engine.evaluateRangeAsync(
        query, end - 60_000, end, 2000, queryOptions,
      )
    : await engine.evaluateAsync(query, end, queryOptions);
  const evaluated = performance.now();
  const data = range
    ? {
        resultType: 'matrix',
        result: await matrix(value.series, context),
      }
    : (await instant(value, end, 0, context)).data;
  const serialized = performance.now();
  let bytes = 0;
  const sink = {
    destroyed: false,
    writeHead() {},
    write(chunk) { bytes += chunk.length; return true; },
    end() {},
    destroy(error) { throw error ?? new Error('Response sink closed'); },
  };
  await responseUtils.sendJsonAsync(
    sink, 200, { status: 'success', data }, new AbortController().signal,
  );
  return {
    evaluationMs: evaluated - started, conversionMs: serialized - evaluated,
    jsonEncodingMs: performance.now() - serialized, bytes };
}

const phases = new Map();
let recording = false;
function instrument(prototype, name) {
  const original = prototype[name];
  if (typeof original !== 'function') {
    throw new Error(`Missing profiling method ${name}`);
  }
  prototype[name] = async function (...args) {
    if (!recording) {
      return original.apply(this, args);
    }
    const start = performance.now();
    try {
      return await original.apply(this, args);
    } finally {
      const phase = phases.get(name) ?? { calls: 0, ms: 0 };
      phase.calls++;
      phase.ms += performance.now() - start;
      phases.set(name, phase);
    }
  };
}

function instrumentSync(prototype, name) {
  const original = prototype[name];
  if (typeof original !== 'function') {
    throw new Error(`Missing profiling method ${name}`);
  }
  prototype[name] = function (...args) {
    if (!recording) {return original.apply(this, args);}
    const start = performance.now();
    try {
      return original.apply(this, args);
    } finally {
      const phase = phases.get(name) ?? { calls: 0, ms: 0 };
      phase.calls++;
      phase.ms += performance.now() - start;
      phases.set(name, phase);
    }
  };
}

if (values.profile) {
  const [preparation, state, cost, execution] = await Promise.all([
    load('tsdb/database/services/query-preparation.js'),
    load('tsdb/database/services/query-preparation-state.js'),
    load('promql/engine/engine-estimate-query-cost-async.js'),
    load('promql/engine/engine-evaluate-with-storage.js'),
  ]);
  instrument(
    preparation.DatabaseQueryPreparationService.prototype, 'prepareQuery',
  );
  for (const name of ['prepareHeadSamples', 'prepareBlockSamples',
    'normalizePreparedSeries', 'indexPreparedSeriesByMatcher']) {
    instrument(state.DatabaseQueryPreparationStateService.prototype, name);
  }
  instrumentSync(cost.PromQLQueryCostService.prototype, 'parseQuery');
  instrumentSync(
    cost.PromQLQueryCostService.prototype, 'collectSelectorRanges',
  );
  instrument(
    execution.PromQLQueryExecutionService.prototype, 'evaluateWithStorageAsync',
  );
}

const workloads = {
  tiny: ['rate(http_requests_total{group="tiny"}[30s])'],
  regex: ['rate(http_requests_total{instance=~"instance-[0-2]"}[30s])'],
  sum: ['sum by (job) (http_requests_total)'],
  topk: ['topk(3, http_requests_total)'],
  count: ['count(http_requests_total)'],
  histogram: [
    'histogram_quantile(0.9, sum by (le) ' +
      '(rate(http_request_duration_seconds_bucket[30s])))',
  ],
  range: ['rate(http_requests_total{group="tiny"}[30s])', true],
  vector: ['http_requests_total'],
  graph: ['http_requests_total', true],
  rates: ['rate(http_requests_total[30s])', true],
  changes: ['changes(http_requests_total[1m])', true],
  absent: ['absent_over_time(http_requests_total[5m])', true],
  first: ['first_over_time(http_requests_total[5m])', true],
  last: ['last_over_time(http_requests_total[5m])', true],
  grouped: ['sum by (job) (rate(http_requests_total[30s]))', true],
};
const selected = values.workloads.split(',');
for (const name of selected) {
  if (!Object.hasOwn(workloads, name)) {
    throw new Error(`Unknown workload ${name}`);
  }
}

function percentile(times, fraction) {
  const sorted = [...times].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

const directory = await mkdtemp(join(tmpdir(), 'prometheus-performance-'));
const delay = monitorEventLoopDelay({ resolution: 10 });
const gc = { count: 0, ms: 0 };
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    gc.count++;
    gc.ms += entry.duration;
  }
});
observer.observe({ entryTypes: ['gc'] });
delay.enable();
let database;
let server;
let timer;
let pendingScrape;
let scrapeError;
let nextScrapeAt;
let scheduledTimestamp;
const scrapes = { scheduled: 0, completed: 0, skipped: 0, elapsedMs: 0 };
const beforeSeed = process.memoryUsage();
function checkMemory() {
  if (maxRssMiB && process.resourceUsage().maxRSS > maxRssMiB * 1024) {
    throw new Error(`Peak RSS exceeded ${maxRssMiB} MiB`);
  }
}
try {
  database = await TimeSeriesDatabase.open({ directory });
  const engine = new PromQLQueryEngine(database);
  const labels = Array.from(
    { length: seriesCount }, (_, index) => normalizeLabels([
    { name: '__name__', value: 'http_requests_total' },
    { name: 'instance', value: `instance-${index}` },
    { name: 'group', value: index < 3 ? 'tiny' : 'other' },
    { name: 'job', value: index % 2 ? 'api' : 'worker' },
    ]),
  );
  for (const le of ['0.1', '1', '+Inf']) {
    labels.push(normalizeLabels([
      { name: '__name__', value: 'http_request_duration_seconds_bucket' },
      { name: 'le', value: le },
    ]));
  }
  let timestamp = Date.now() - 2000 - (sampleCount - 1) * 2000;
  async function scrape(time, iteration) {
    const samples = labels.map((seriesLabels, index) => createSample({
      labels: seriesLabels,
      timestamp: time,
      value: (index < seriesCount ? index + 1 : (index - seriesCount + 1) * 100)
        + iteration * (index < seriesCount
          ? index % 3 + 1
          : (index - seriesCount + 1) * 10),
    }));
    await database.append(samples);
  }
  const seedStarted = performance.now();
  for (let index = 0; index < sampleCount; index++) {
    await scrape(timestamp + index * 2000, index);
    checkMemory();
  }
  const seedMs = performance.now() - seedStarted;
  timestamp += (sampleCount - 1) * 2000;
  const afterSeed = process.memoryUsage();
  if (values['gc-stages']) {globalThis.gc();}
  const afterSeedGc = values['gc-stages'] ? process.memoryUsage() : undefined;
  if (values['heap-snapshot']) {
    writeHeapSnapshot(`${values['heap-snapshot']}-seed.heapsnapshot`);
  }
  server = serverModule.createPrometheusHttpServer({
    database, queryEngine: engine,
    config: configModule.parsePrometheusConfig({}), scrapeManager: {},
  });
  await new Promise((resolveListen) =>
    server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP listener');
  }
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  if (scrapeMs) {
    let iteration = sampleCount;
    nextScrapeAt = performance.now() + scrapeMs;
    scheduledTimestamp = timestamp;
    timer = setInterval(() => {
      const periods = Math.max(
        1, Math.floor((performance.now() - nextScrapeAt) / scrapeMs) + 1,
      );
      nextScrapeAt += periods * scrapeMs;
      scheduledTimestamp += periods * scrapeMs;
      scrapes.scheduled += periods;
      if (pendingScrape) {scrapes.skipped += periods; return;}
      scrapes.skipped += periods - 1;
      const next = scheduledTimestamp;
      const started = performance.now();
      pendingScrape = scrape(next, iteration++).then(() => {
        timestamp = next;
        scrapes.completed++;
      }).catch((error) => {
        scrapeError = error;
      }).finally(() => {
        pendingScrape = undefined;
      });
      pendingScrape = pendingScrape.finally(() => {
        scrapes.elapsedMs += performance.now() - started;
      });
    }, scrapeMs);
  }
  const transports = values.transport === 'both'
    ? ['direct', 'http']
    : [values.transport];
  const results = [];
  const executors = [];
  let queryOffset = 0;
  const measurementStarted = performance.now();
  const cpuStarted = process.cpuUsage();
  for (const name of selected) {
    const [query, range] = workloads[name];
    async function execute(transport) {
      const end = timestamp + queryOffset;
      queryOffset += timeStepMs;
      if (transport === 'direct') {
        return range
          ? engine.evaluateRangeAsync(
              query, end - 60_000, end, 2000, queryOptions,
            )
          : engine.evaluateAsync(query, end, queryOptions);
      }
      const params = new URLSearchParams({ query });
      if (values.stats) {params.set('stats', 'true');}
      if (range) {
        params.set('start', String((end - 60_000) / 1000));
        params.set('end', String(end / 1000));
        params.set('step', '2');
      } else {
        params.set('time', String(end / 1000));
      }
      const endpoint = range ? 'query_range' : 'query';
      const response = await fetch(`${base}/${endpoint}?${params}`);
      const body = await response.text();
      if (!response.ok) {throw new Error(body);}
      return body;
    }
    executors.push({ name, execute });
    const timings = new Map(transports.map((transport) => [transport, []]));
    const cpuTimings = new Map(transports.map((transport) => [transport, []]));
    recording = values.profile;
    for (const transport of transports) {
      await execute(transport);
    }
    recording = false;
    for (let run = 0; run < runs; run++) {
      const order = run % 2 ? [...transports].reverse() : transports;
      for (const transport of order) {
        recording = values.profile;
        const start = performance.now();
        const cpuStart = process.cpuUsage();
        await execute(transport);
        const used = process.cpuUsage(cpuStart);
        checkMemory();
        timings.get(transport).push(performance.now() - start);
        cpuTimings.get(transport).push((used.user + used.system) / 1000);
        recording = false;
      }
    }
    for (const [transport, times] of timings) {
      const cpuTimes = cpuTimings.get(transport);
      results.push({
        name, transport, p50Ms: percentile(times, 0.5),
        p95Ms: percentile(times, 0.95),
        cpuP50Ms: percentile(cpuTimes, 0.5),
        cpuP95Ms: percentile(cpuTimes, 0.95),
      });
    }
  }
  const soak = [];
  if (durationMs) {
    const until = performance.now() + durationMs;
    const timings = new Map();
    do {
      for (const { name, execute } of executors) {
        for (const transport of transports) {
          const key = `${name}/${transport}`;
          const times = timings.get(key) ?? [];
          const start = performance.now();
          await execute(transport);
          checkMemory();
          times.push(performance.now() - start);
          timings.set(key, times);
          if (performance.now() >= until) {break;}
        }
        if (performance.now() >= until) {break;}
      }
    } while (performance.now() < until);
    for (const [key, times] of timings) {
      const [name, transport] = key.split('/');
      soak.push({ name, transport, count: times.length,
        p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95) });
    }
  }
  const queryElapsedMs = performance.now() - measurementStarted;
  const cpu = process.cpuUsage(cpuStarted);
  clearInterval(timer);
  if (timer && nextScrapeAt <= performance.now()) {
    const missed = Math.floor(
      (performance.now() - nextScrapeAt) / scrapeMs,
    ) + 1;
    scrapes.scheduled += missed;
    scrapes.skipped += missed;
  }
  await pendingScrape;
  if (scrapeError) {throw scrapeError;}
  await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
  const afterQueries = process.memoryUsage();
  globalThis.gc?.();
  const afterGc = process.memoryUsage();
  if (values['heap-snapshot']) {
    writeHeapSnapshot(`${values['heap-snapshot']}-queries.heapsnapshot`);
  }
  const responseProfiles = {};
  if (values.profile) {
    for (const name of selected) {
      const [query, range] = workloads[name];
      responseProfiles[name] = await profileResponse(
        engine, query, range, timestamp,
      );
    }
  }
  console.log(JSON.stringify({
    seriesCount: labels.length, sampleCount, scrapeMs, stats: values.stats,
    results,
    seedMs, queryElapsedMs, cpu, scrapes, soak,
    phases: values.profile ? Object.fromEntries(phases) : undefined,
    responseProfiles: values.profile ? responseProfiles : undefined,
    memory: { beforeSeed, afterSeed, afterSeedGc, afterQueries, afterGc,
      peakRssKiB: process.resourceUsage().maxRSS }, gc,
    eventLoopDelayMs: { p99: delay.percentile(99) / 1e6, max: delay.max / 1e6 },
  }, null, 2));
} finally {
  clearInterval(timer);
  await pendingScrape;
  observer.disconnect();
  delay.disable();
  if (server?.listening) {
    await new Promise((resolveClose, reject) =>
      server.close((error) => error ? reject(error) : resolveClose()));
  }
  await database?.close();
  await rm(directory, { recursive: true, force: true });
}
