import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { EventLoopMetrics } from '../src/server/event-loop-metrics.js';
import { renderRuntimeMetrics } from '../src/server/http-runtime-metrics.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, readFile: vi.fn(original.readFile),
    readdir: vi.fn(original.readdir) };
});

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const directories: string[] = [];
const databases: TimeSeriesDatabase[] = [];
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(databases.splice(0).map((database) => database.close()));
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-process-'));
  directories.push(directory);
  const database = await TimeSeriesDatabase.open({ directory });
  databases.push(database);
  return database;
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...platform, value });
}

async function procFiles(status: string, limits: string) {
  const original = await vi.importActual<typeof import('node:fs/promises')>(
    'node:fs/promises',
  );
  vi.mocked(readFile).mockImplementation(((path, options) => {
    if (path === '/proc/self/status') {return Promise.resolve(status);}
    if (path === '/proc/self/limits') {return Promise.resolve(limits);}
    return original.readFile(path, options);
  }) as typeof readFile);
  vi.mocked(readdir).mockImplementation(((path, options) => {
    if (path === '/proc/self/fd') {return Promise.resolve(['0', '1', '2']);}
    return original.readdir(path, options);
  }) as typeof readdir);
}

test('renders Linux process, request and query metrics', async () => {
  const database = await fixture();
  setPlatform('linux');
  await procFiles('VmSize: 42 kB\nThreads: 3\n',
    'Max open files 100 200 files\nMax address space 8192 unlimited bytes\n');
  vi.stubEnv('PROMETHEUS_TS_BRANCH', ' feature\nbranch ');
  const engine = new PromQLQueryEngine(database, {
    enableQueryCost: true, enablePerStepStats: true,
  });
  const output = await renderRuntimeMetrics(
    database, undefined, undefined, undefined, undefined, undefined, engine,
    undefined, () => ({ enabled: true, failures: 2 }), undefined, undefined,
    new Map([
      ['z', new Map([[500, 2], [200, 1]])], ['a"b', new Map([[200, 3]])],
    ]),
    new Map([['query', { count: 2, sum: 0.5, buckets: [1, 2] }]]),
    'v"1', new EventLoopMetrics(),
  );
  for (const line of [
    'process_virtual_memory_bytes 43008', 'process_open_fds 3',
    'process_max_fds 100', 'process_virtual_memory_max_bytes 8192',
    'process_threads 3', 'prometheus_engine_query_log_failures_total 2',
    'prometheus_engine_query_samples_total',
    'prometheus_engine_query_rejected_total',
    'prometheus_http_requests_total{handler="a\\"b",code="200"} 3',
    'prometheus_http_requests_total{handler="z",code="200"} 1',
    'prometheus_http_request_duration_seconds_bucket' +
      '{handler="query",le="+Inf"} 2',
    'prometheus_ts_build_info{version="v\\"1"} 1',
  ]) {expect(output).toContain(line);}
  expect(output).toContain('branch="feature\\nbranch"');
  expect(output.indexOf('handler="z",code="200"'))
    .toBeLessThan(output.indexOf('handler="z",code="500"'));
});

test('omits unavailable process metrics on other platforms or without proc',
  async () => {
    const database = await fixture();
    const render = () => renderRuntimeMetrics(
      database, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      new Map(), new Map(), undefined, new EventLoopMetrics(),
    );
    setPlatform('darwin');
    expect(await render()).not.toContain('process_open_fds ');
    setPlatform('linux');
    await procFiles(
      'Name: test\n', 'Max open files unlimited unlimited files\n',
    );
    const partial = await render();
    expect(partial).toContain('process_open_fds 3');
    expect(partial).not.toContain('process_max_fds ');
    expect(partial).not.toContain('process_threads ');
    const original = await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
    vi.mocked(readFile).mockImplementation(((path, options) =>
      path === '/proc/self/status' || path === '/proc/self/limits'
        ? Promise.reject(new Error('proc unavailable'))
        : original.readFile(path, options)) as typeof readFile);
    expect(await render()).not.toContain('process_open_fds ');
  });
