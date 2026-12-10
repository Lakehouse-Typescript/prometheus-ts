import { mkdtemp, readFile, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  parseSearchExpression,
  scoreSearchExpression,
  scoreSearchValue,
  type SearchBooleanExpression,
  type SearchMatchOptions,
} from '../src/server/search.js';
import {
  CONFIGURATION_UNSUCCESSFUL_NOTIFICATION,
  SHUTTING_DOWN_NOTIFICATION,
  STARTING_UP_NOTIFICATION,
  StatusNotifications,
} from '../src/server/notifications.js';
import { PrometheusQueryLog } from '../src/server/query-log.js';
import type { PromQLQueryLogEntry } from '../src/promql/query-log.js';
import { parseSelfMetricFamilies } from '../src/server/self-metrics.js';
import { renderPrometheusPage } from '../src/server/ui.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function searchOptions(
  fuzzAlgorithm: SearchMatchOptions['fuzzAlgorithm'],
  searches: readonly string[],
  extras: Partial<Omit<SearchMatchOptions, 'fuzzAlgorithm' | 'searches'>> = {},
): SearchMatchOptions {
  return { fuzzAlgorithm, searches, fuzzThreshold: 0, caseSensitive: false, ...extras };
}

describe('server search helpers', () => {
  test('scores substring, left-biased, subsequence, and Jaro-Winkler matches', () => {
    expect(scoreSearchValue('Prometheus Server', searchOptions('substring', ['metheus']))).toBe(1);
    expect(scoreSearchValue('Prometheus Server', searchOptions('substring', ['PROMETHEUS'], { caseSensitive: true }))).toBeUndefined();
    expect(scoreSearchValue('Prometheus Server', searchOptions('substring_left', ['server']))).toBeLessThan(1);
    expect(scoreSearchValue('abc', searchOptions('substring_left', ['abc']))).toBe(1);
    expect(scoreSearchValue('Prometheus Server', searchOptions('subsequence', ['pms']))).toBeGreaterThan(0);
    expect(scoreSearchValue('Prometheus Server', searchOptions('subsequence', ['prometheus']))).toBe(1);
    expect(scoreSearchValue('ab', searchOptions('subsequence', ['abcd']))).toBeUndefined();
    expect(scoreSearchValue('xyz', searchOptions('subsequence', ['abc']))).toBeUndefined();
    expect(scoreSearchValue('martha', searchOptions('jarowinkler', ['marhta'], { fuzzThreshold: 90 }))).toBeGreaterThan(0.9);
    expect(scoreSearchValue('martha', searchOptions('jarowinkler', ['zzzzzz'], { fuzzThreshold: 90 }))).toBeUndefined();
    expect(scoreSearchValue('anything', searchOptions('substring', ['', '']))).toBe(1);
    expect(scoreSearchValue('a', searchOptions('substring', ['', 'b']))).toBeUndefined();
  });

  test('parses boolean precedence, quoted escapes, and rejects invalid expressions', () => {
    expect(parseSearchExpression('cpu OR memory AND NOT "disk\\\\usage"')).toEqual({
      kind: 'or',
      left: { kind: 'term', value: 'cpu' },
      right: {
        kind: 'and',
        left: { kind: 'term', value: 'memory' },
        right: { kind: 'not', expression: { kind: 'term', value: 'disk\\usage' } },
      },
    });
    expect(parseSearchExpression('"say \\"hello\\""')).toEqual({ kind: 'term', value: 'say "hello"' });
    expect(() => parseSearchExpression('')).toThrow('must contain a search term');
    expect(() => parseSearchExpression('""')).toThrow('terms must not be empty');
    expect(() => parseSearchExpression('"unfinished')).toThrow('unterminated quoted term');
    expect(() => parseSearchExpression('"bad\\n"')).toThrow('only supports');
    expect(() => parseSearchExpression('foo AND')).toThrow('expected a search term');
    expect(() => parseSearchExpression('(foo OR bar')).toThrow('missing a closing parenthesis');
    expect(() => parseSearchExpression('foo bar')).toThrow('unexpected token');
    expect(() => parseSearchExpression('NOT foo')).toThrow('positive term');
    expect(() => parseSearchExpression('x '.repeat(2_100))).toThrow('4096-byte limit');
    expect(() => parseSearchExpression(`${'('.repeat(17)}x${')'.repeat(17)}`)).toThrow('16-level nesting');
    expect(() => parseSearchExpression(Array.from({ length: 33 }, () => 'x').join(' OR '))).toThrow('32-term limit');
  });

  test('scores accepted boolean paths and excludes negative-only matches', () => {
    const expression = parseSearchExpression('prometheus AND (server OR exporter)');
    const options = searchOptions('substring', [], { fuzzThreshold: 0 });
    expect(scoreSearchExpression('Prometheus server', expression, options)).toBe(1);
    expect(scoreSearchExpression('Prometheus exporter', expression, options)).toBe(1);
    expect(scoreSearchExpression('Prometheus database', expression, options)).toBeUndefined();

    const notFoo: SearchBooleanExpression = { kind: 'not', expression: { kind: 'term', value: 'foo' } };
    expect(scoreSearchExpression('bar', notFoo, options)).toBeUndefined();
    const alternatives: SearchBooleanExpression = {
      kind: 'or',
      left: { kind: 'term', value: 'prom' },
      right: { kind: 'term', value: 'server' },
    };
    expect(scoreSearchExpression('Prometheus server', alternatives, options)).toBe(1);
  });
});

describe('status notifications', () => {
  test('replays active notifications, streams updates, and tracks subscribers', async () => {
    expect([CONFIGURATION_UNSUCCESSFUL_NOTIFICATION, STARTING_UP_NOTIFICATION, SHUTTING_DOWN_NOTIFICATION])
      .toEqual(expect.arrayContaining([expect.any(String)]));
    const notifications = new StatusNotifications(2);
    notifications.add('starting');
    const first = notifications.subscribe();
    const second = notifications.subscribe();
    expect(notifications.getMetrics()).toMatchObject({ activeSubscribers: 2, updatesSentTotal: 0, updatesDroppedTotal: 0 });
    expect(notifications.subscribe()).toBeUndefined();
    expect(first).toBeDefined();
    const iterator = first?.events[Symbol.asyncIterator]();
    await expect(iterator?.next()).resolves.toMatchObject({ value: { text: 'starting', active: true }, done: false });
    const waiting = iterator?.next();
    notifications.add('reloading');
    await expect(waiting).resolves.toMatchObject({ value: { text: 'reloading', active: true }, done: false });
    notifications.delete('starting');
    notifications.delete('missing');
    await expect(iterator?.next()).resolves.toMatchObject({ value: { text: 'starting', active: false }, done: false });
    expect(notifications.get()).toHaveLength(1);
    expect(notifications.getMetrics()).toMatchObject({ activeSubscribers: 2, updatesSentTotal: 4, updatesDroppedTotal: 0 });
    first?.unsubscribe();
    second?.unsubscribe();
    await expect(iterator?.next()).resolves.toMatchObject({ done: true });
    expect(notifications.getMetrics().activeSubscribers).toBe(0);
  });

  test('bounds subscriber queues and rejects invalid limits', async () => {
    expect(() => new StatusNotifications(-1)).toThrow(RangeError);
    expect(() => new StatusNotifications(1.5)).toThrow(RangeError);
    expect(new StatusNotifications(0).subscribe()).toBeUndefined();
    const notifications = new StatusNotifications(1);
    const subscriber = notifications.subscribe();
    for (let index = 0; index < 66; index += 1) {notifications.add(`notice-${index}`);}
    expect(notifications.getMetrics()).toMatchObject({ updatesSentTotal: 66, updatesDroppedTotal: 2 });
    const iterator = subscriber?.events[Symbol.asyncIterator]();
    for (let index = 0; index < 64; index += 1) {
      await expect(iterator?.next()).resolves.toMatchObject({ value: { text: `notice-${index}` }, done: false });
    }
    subscriber?.unsubscribe();
    await expect(iterator?.next()).resolves.toMatchObject({ done: true });
  });
});

describe('Prometheus query log', () => {
  test('serializes queued entries and handles configure, close, and encoding failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-query-log-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'queries.jsonl');
    const logger = new PrometheusQueryLog();
    expect(logger.getMetrics()).toEqual({ enabled: false, failures: 0 });
    await logger.configure(path);
    const entry: PromQLQueryLogEntry = {
      params: { query: 'up', time: 1 },
      stats: { timings: { eval: 0.1 } },
      ts: '2026-01-01T00:00:00Z',
      httpRequest: { clientIP: '127.0.0.1', method: 'GET', path: '/api/v1/query' },
    };
    logger.log(entry);
    await logger.configure(path);
    logger.log({ ...entry, traceID: 'trace-1' });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    logger.log(cyclic as unknown as PromQLQueryLogEntry);
    await logger.close();
    expect(logger.getMetrics()).toEqual({ enabled: false, failures: 1 });
    logger.log(entry);
    await logger.close();
    const lines = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([entry, { ...entry, traceID: 'trace-1' }]);
    await expect(logger.configure(join(directory, 'missing', 'queries.jsonl'))).rejects.toThrow();
    expect(logger.getMetrics().enabled).toBe(false);
  });

  test('keeps the active file when a replacement cannot close and counts write failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-query-log-recovery-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'queries.jsonl');
    const replacementPath = join(directory, 'replacement.jsonl');
    const logger = new PrometheusQueryLog();
    await logger.configure(path);

    const originalHandle = (logger as unknown as { fileHandle: FileHandle }).fileHandle;
    const close = vi.spyOn(originalHandle, 'close').mockRejectedValueOnce(new Error('close failed'));
    await expect(logger.configure(replacementPath)).rejects.toThrow('close failed');
    expect(logger.getMetrics().enabled).toBe(true);
    await logger.close();
    close.mockRestore();

    await logger.configure(path);
    const activeHandle = (logger as unknown as { fileHandle: FileHandle }).fileHandle;
    const append = vi.spyOn(activeHandle, 'appendFile').mockRejectedValueOnce(new Error('disk full'));
    logger.log({ params: { query: 'up' }, ts: '2026-01-01T00:00:00Z' });
    await logger.close();
    expect(logger.getMetrics()).toEqual({ enabled: false, failures: 1 });
    append.mockRestore();
  });
});

describe('self metric family conversion', () => {
  test('filters families and converts scalar, histogram, and summary data to JSON-compatible metrics', () => {
    const families = parseSelfMetricFamilies([
      '# HELP active Active work',
      '# TYPE active gauge',
      'active{job="api",instance="local"} NaN',
      '# HELP latency Latency',
      '# TYPE latency histogram',
      'latency_bucket{job="api",le="+Inf"} 3',
      'latency_bucket{job="api",le="0.5"} 2',
      'latency_sum{job="api"} +Inf',
      'latency_count{job="api"} 3',
      '# HELP queue Queue',
      '# TYPE queue summary',
      'queue{job="api",quantile="0.9"} 4',
      'queue{job="api",quantile="0.5"} 2',
      'queue_sum{job="api"} 6',
      'queue_count{job="api"} 2',
      '# HELP orphan Orphan',
      '# TYPE orphan gauge',
    ].join('\n'), 1_000, '^(active|latency|queue)$');
    expect(families.map((family) => family.name)).toEqual(['active', 'latency', 'queue']);
    expect(families[0]).toMatchObject({ type: 'GAUGE', metric: [{ gauge: { value: 'NaN' } }] });
    expect(families[1]).toMatchObject({ metric: [{ histogram: {
      sampleCount: '3', sampleSum: 'Infinity', bucket: [
        { upperBound: 0.5, cumulativeCount: '2' }, { upperBound: Infinity, cumulativeCount: '3' },
      ],
    } }] });
    expect(families[2]).toMatchObject({ metric: [{ summary: {
      sampleCount: '2', sampleSum: 6, quantile: [{ quantile: 0.5, value: 2 }, { quantile: 0.9, value: 4 }],
    } }] });
    expect(parseSelfMetricFamilies('# TYPE unrelated gauge\nunrelated 1', 0, '^active$')).toEqual([]);
    expect(() => parseSelfMetricFamilies('# TYPE active gauge\nactive 1', 0, '(')).toThrow('Invalid metric_name_pattern');
  });

  test('validates histogram and summary numeric fields', () => {
    expect(() => parseSelfMetricFamilies([
      '# TYPE bad histogram', 'bad_bucket{le="0"} 1.5',
    ].join('\n'), 0)).toThrow('outside the safe integer range');
    expect(() => parseSelfMetricFamilies([
      '# TYPE bad histogram', 'bad_bucket{le="oops"} 1',
    ].join('\n'), 0)).toThrow('Invalid histogram bucket bound');
    expect(() => parseSelfMetricFamilies([
      '# TYPE bad summary', 'bad{quantile="oops"} 1',
    ].join('\n'), 0)).toThrow('Invalid summary quantile');
  });
});

describe('embedded Prometheus pages', () => {
  test('renders the query and agent pages with an escaped route prefix', () => {
    const queryPage = renderPrometheusPage(false, '/metrics?view="<main>&');
    expect(queryPage).toContain("input.id='query-input'");
    expect(queryPage).toContain('/metrics?view=&quot;&lt;main&gt;&amp;');
    const agentPage = renderPrometheusPage(true, '/agent');
    expect(agentPage).toContain('Scraping and forwarding');
    expect(agentPage).not.toContain('__PROMETHEUS_ROUTE_PREFIX__');
    expect(renderPrometheusPage(false, '/')).toContain('name="prometheus-route-prefix" content=""');
    expect(renderPrometheusPage(true, "/it's")).toContain("/it&#39;s");
  });
});
