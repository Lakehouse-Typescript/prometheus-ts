import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Session } from 'node:inspector';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { normalizeLabels, type Label } from '../../src/model/labels.js';
import { createSample, type Sample } from '../../src/model/sample.js';
import {
  PromQLQueryEngine,
  type PromQLValue,
} from '../../src/promql/engine.js';
import type {
  PromQLRangeResult,
} from '../../src/promql/engine/engine-query-cost.js';
import { TimeSeriesDatabase } from '../../src/tsdb/database.js';

type Workload = Readonly<{
  name: string;
  mode: 'instant' | 'range';
  query?: string;
  queryParts?: readonly string[];
}>;
type ResolvedWorkload = Readonly<{
  name: string;
  mode: 'instant' | 'range';
  query: string;
}>;
type SeriesDefinition = Readonly<{
  labels: readonly Label[];
  valueAt: (sampleIndex: number) => number;
}>;
type Summary = { count: number; sum: number; min: number; max: number };
type BenchmarkResult = Readonly<{
  name: string;
  mode: Workload['mode'];
  query: string;
  medianMs: number;
  iterations: number;
  count: number;
  sum: number;
}>;

function inspectorPost<T>(session: Session, method: string): Promise<T> {
  return new Promise((resolve, reject) => {
    session.post(method, (error, result) => {
      if (error) {reject(error);}
      else {resolve(result as T);}
    });
  });
}

const instanceCount = 300;
const sampleCount = 240;
const sampleIntervalMs = 15_000;
const startMs = 1_700_000_000_000;
const endMs = startMs + sampleCount * sampleIntervalMs;
const rangeStartMs = endMs - 30 * 60_000;
const rangeStepMs = sampleIntervalMs;
const routes = ['/catalog', '/checkout', '/search', '/orders'] as const;
const statuses = ['200', '400', '500'] as const;
const bucketBounds = ['0.1', '0.25', '0.5', '1', '+Inf'] as const;
const bucketFractions = [0.2, 0.55, 0.85, 0.97, 1] as const;

function labels(
  metric: string,
  values: Readonly<Record<string, string>>,
): readonly Label[] {
  return normalizeLabels([
    { name: '__name__', value: metric },
    ...Object.entries(values).map(([name, value]) => ({ name, value })),
  ]);
}

function buildSeriesDefinitions(): readonly SeriesDefinition[] {
  const definitions: SeriesDefinition[] = [];
  const add = (
    seriesLabels: readonly Label[],
    valueAt: SeriesDefinition['valueAt'],
  ): void => {
    definitions.push({ labels: seriesLabels, valueAt });
  };

  for (let index = 0; index < instanceCount; index += 1) {
    const job = index % 5 === 0 ? 'worker' : 'api';
    const instance = `${job}-${String(index).padStart(4, '0')}`;
    const region = index % 2 === 0 ? 'us-east' : 'eu-west';
    const route = routes[index % routes.length]!;
    const status = statuses[index % statuses.length]!;
    const base = { job, instance, region };
    const requestLabels = labels('http_requests_total', {
      ...base,
      route,
      status,
    });
    const errorLabels = labels('http_errors_total', { ...base, route, status });
    const requestRate = 1 + index % 9;
    const errorRate = 1 + index % 3;
    const requestBase = 1_000 + index * 10;

    add(labels('up', base), () => index % 97 === 0 ? 0 : 1);
    add(
      labels('target_info', {
        ...base,
        cluster: index % 2 === 0 ? 'prod-east' : 'prod-west',
      }),
      () => 1,
    );
    add(
      labels('cpu_usage_ratio', base),
      (sampleIndex) => ((index * 11 + sampleIndex * 7) % 101) / 100,
    );
    add(
      labels('memory_usage_bytes', base),
      (sampleIndex) => 100_000_000 + index * 100_000 + sampleIndex * 512,
    );
    add(
      requestLabels,
      (sampleIndex) => requestBase + sampleIndex * requestRate,
    );
    add(
      errorLabels,
      (sampleIndex) => 100 + index * 2 + sampleIndex * errorRate,
    );
    add(
      labels('http_request_duration_seconds_count', { ...base, route, status }),
      (sampleIndex) => requestBase + sampleIndex * requestRate,
    );
    add(labels('http_request_duration_seconds_sum', { ...base, route, status }),
      (sampleIndex) => 50 + index + sampleIndex * requestRate * 0.25);

    for (
      let bucketIndex = 0;
      bucketIndex < bucketBounds.length;
      bucketIndex += 1
    ) {
      const bound = bucketBounds[bucketIndex]!;
      const fraction = bucketFractions[bucketIndex]!;
      add(
        labels('http_request_duration_seconds_bucket', {
          ...base,
          route,
          status,
          le: bound,
        }),
        (sampleIndex) =>
          requestBase + sampleIndex * Math.floor(requestRate * fraction),
      );
    }
  }

  return definitions;
}

function buildSamples(
  definitions: readonly SeriesDefinition[],
  sampleIndex: number,
): Sample[] {
  const timestamp = startMs + sampleIndex * sampleIntervalMs;
  return definitions.map((definition) =>
    createSample({
      labels: definition.labels,
      timestamp,
      value: definition.valueAt(sampleIndex),
    }),
  );
}

function addValue(summary: Summary, value: number): void {
  summary.count += 1;
  summary.sum += value;
  summary.min = Math.min(summary.min, value);
  summary.max = Math.max(summary.max, value);
}

function summarizeValue(value: PromQLValue | PromQLRangeResult): Summary {
  const summary: Summary = { count: 0, sum: 0, min: Infinity, max: -Infinity };
  if ('kind' in value) {
    if (value.kind === 'scalar') {addValue(summary, value.value);}
    else if (value.kind === 'vector') {
      for (const sample of value.samples) {
        if ('value' in sample) {addValue(summary, sample.value);}
      }
    } else if (value.kind === 'matrix') {
      for (const series of value.series) {
        for (const sample of series.samples) {
          if ('value' in sample) {addValue(summary, sample.value);}
        }
      }
    }
  } else {
    for (const series of value.series) {
      for (const sample of series.samples) {
        if ('value' in sample) {addValue(summary, sample.value);}
      }
    }
  }
  if (summary.count === 0) {summary.min = 0; summary.max = 0;}
  return summary;
}

function median(values: readonly number[]): number {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.floor(ordered.length / 2)]!;
}

async function loadWorkloads(): Promise<readonly ResolvedWorkload[]> {
  const definitions = JSON.parse(
    await readFile(new URL('./workloads.json', import.meta.url), 'utf8'),
  ) as Workload[];
  const workloads = definitions.map((definition) => {
    const query = definition.query ?? definition.queryParts?.join('');
    if (query === undefined) {
      throw new TypeError('A benchmark query is required');
    }
    return { name: definition.name, mode: definition.mode, query };
  });
  const filter = process.env.PROMQL_BENCH_FILTER;
  return filter
    ? workloads.filter((workload) => workload.name.includes(filter))
    : workloads;
}

async function main(): Promise<void> {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-promql-bench-'),
  );
  let database: TimeSeriesDatabase | undefined;
  try {
    database = await TimeSeriesDatabase.open({
      directory,
      blockDurationMs: 24 * 60 * 60_000,
      maxBlockDurationMs: 24 * 60 * 60_000,
      retentionDurationMs: 0,
    });
    const definitions = buildSeriesDefinitions();
    process.stderr.write(
      `[typescript] loading ${definitions.length} series x ` +
        `${sampleCount + 1} samples\n`,
    );
    for (let sampleIndex = 0; sampleIndex <= sampleCount; sampleIndex += 1) {
      await database.append(buildSamples(definitions, sampleIndex));
    }
    process.stderr.write('[typescript] fixture ready\n');

    const engine = new PromQLQueryEngine(database);
    const workloads = await loadWorkloads();
    if (workloads.length === 0) {
      throw new Error('PROMQL_BENCH_FILTER did not match a workload');
    }
    const targetMs = Number(process.env.PROMQL_BENCH_TARGET_MS ?? 75);
    const trialCount = Number(process.env.PROMQL_BENCH_TRIALS ?? 7);
    const results: BenchmarkResult[] = [];

    for (const [workloadIndex, workload] of workloads.entries()) {
      process.stderr.write(
        `[typescript] ${workloadIndex + 1}/${workloads.length} ` +
          `${workload.name}\n`,
      );
      const execute = async (): Promise<Summary> =>
        summarizeValue(
          workload.mode === 'instant'
            ? await engine.evaluateAsync(workload.query, endMs)
            : await engine.evaluateRangeAsync(
                workload.query,
                rangeStartMs,
                endMs,
                rangeStepMs,
              ),
        );
      let summary: Summary = { count: 0, sum: 0, min: 0, max: 0 };
      for (let index = 0; index < 5; index += 1) {summary = await execute();}

      const calibrationStart = performance.now();
      for (let index = 0; index < 3; index += 1) {summary = await execute();}
      const calibrationMs = (performance.now() - calibrationStart) / 3;
      const iterations = Math.max(
        1,
        Math.min(2_000, Math.ceil(targetMs / Math.max(calibrationMs, 0.001))),
      );
      const trials: number[] = [];
      const profilePath = process.env.PROMQL_BENCH_PROFILE;
      const profileSession =
        profilePath && workloadIndex === 0 ? new Session() : undefined;
      if (profileSession) {
        profileSession.connect();
        await inspectorPost(profileSession, 'Profiler.enable');
        await inspectorPost(profileSession, 'Profiler.start');
      }

      for (let trial = 0; trial < trialCount; trial += 1) {
        const started = performance.now();
        for (let iteration = 0; iteration < iterations; iteration += 1) {
          summary = await execute();
        }
        trials.push((performance.now() - started) / iterations);
      }
      if (profileSession && profilePath) {
        const profileResult = await inspectorPost<{ profile: unknown }>(
          profileSession,
          'Profiler.stop',
        );
        profileSession.disconnect();
        await writeFile(profilePath, JSON.stringify(profileResult.profile));
      }

      const result = {
        name: workload.name,
        mode: workload.mode,
        query: workload.query,
        medianMs: median(trials),
        iterations,
        count: summary.count,
        sum: summary.sum,
      } satisfies BenchmarkResult;
      results.push(result);
      process.stderr.write(
        `[typescript] ${workload.name}: ${result.medianMs.toFixed(3)} ms/op\n`,
      );
    }

    process.stdout.write(`${JSON.stringify({
      runtime: 'typescript',
      node: process.version,
      series: definitions.length,
      samplesPerSeries: sampleCount + 1,
      results,
    })}\n`);
  } finally {
    await database?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

await main();
