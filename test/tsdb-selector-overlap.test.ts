import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  PromQLQueryEngine,
  PromQLQuerySampleLimitError,
} from '../src/promql/engine.js';
import type { QuerySelectorRange } from '../src/storage/interfaces.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

const metric = { name: '__name__', operator: '=', value: 'work' } as const;
const job = { name: 'job', operator: '=', value: 'api' } as const;
const labels = normalizeLabels([
  { name: metric.name, value: metric.value },
  { name: job.name, value: job.value },
  { name: 'cluster', value: 'one' },
]);
const sample = (timestamp: number) =>
  createSample({ labels, timestamp, value: timestamp - 1_000 });
const context = { checkTimeout: () => undefined };
let directory: string;
let database: TimeSeriesDatabase;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-overlap-'));
  database = await TimeSeriesDatabase.open({
    directory, blockDurationMs: 2_000, retentionDurationMs: 100_000,
  });
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

test('an identical PromQL query stays within its budget on a cache hit',
  async () => {
    await database.append(Array.from({ length: 100 }, (_, index) =>
      sample(1_000 + index)));
    const engine = new PromQLQueryEngine(database, { maxSamplesPerQuery: 250 });
    const query = 'work + work{job="api"}';
    const first = await engine.evaluateAsync(query, 1_100);
    expect(first).toMatchObject({ kind: 'vector', samples: [{ value: 198 }] });
    expect(await engine.evaluateAsync(query, 1_100)).toEqual(first);

    const history = 'sum_over_time(work[1s]) + work{job="api"}';
    await engine.evaluateAsync(history, 1_100);
    const limited = new PromQLQueryEngine(database, { maxSamplesPerQuery: 99 });
    await expect(limited.evaluateAsync(history, 1_100))
      .rejects.toBeInstanceOf(PromQLQuerySampleLimitError);
  });

test('charges overlapping ranges once without filling gaps or losing endpoints',
  async () => {
    await database.append(Array.from({ length: 600 }, (_, i) => sample(i + 1)));
    const selectors = [
      { start: 280, end: 450, matchers: [job] },
      { start: 500, end: 501, matchers: [metric] },
      { start: 1, end: 300, matchers: [metric] },
      { start: 3, end: 4, matchers: [job] },
    ];
    const times = [...Array.from({ length: 450 }, (_, i) => i + 1), 500, 501];
    await checkSelection(selectors, times);
  });

test('combines historical instants, stale markers and ranges in either order',
  async () => {
    await database.append([
      ...[10, 20, 30, 40, 50, 60].map(sample),
      createSample({ labels, timestamp: 70, value: NaN, stale: true }),
    ]);
    const instant = { start: 1, latestSampleOnly: true, matchers: [job] };
    const selectors = [
      { ...instant, end: 75 },
      { ...instant, end: 21 },
      { start: 30, end: 50, matchers: [metric] },
      { ...instant, end: 44 },
      { ...instant, end: 22 },
    ];
    for (const plan of [selectors, selectors.toReversed()]) {
      const prepared = await checkSelection(plan, [20, 30, 40, 50, 70]);
      expect(prepared.selectInstant([job], 75, 80)).toEqual([]);
      expect(prepared.selectInstant([job], 21, 80)).toEqual([sample(20)]);
    }
  });

async function checkSelection(
  selectors: readonly QuerySelectorRange[],
  expected: number[],
) {
  const prepare = async () => {
    let units = 0;
    let series = 0;
    const prepared = await database.prepareQuery(selectors, {
      ...context,
      onPreparedSampleUnits: (count) => {units += count;},
      onPreparedSeries: (count) => {series += count;},
    });
    const selected = prepared.selectRawRange!([], { start: 0, end: 1_000 });
    expect(selected[0]?.samples.map(({ timestamp }) => timestamp))
      .toEqual(expected);
    expect({ units, series }).toEqual({ units: expected.length, series: 1 });
    return prepared;
  };
  await prepare();
  return prepare();
}

test('reordered PromQL matchers and narrower filters see compacted data',
  async () => {
    await database.append([sample(1_004), sample(3_000)]);
    const query = 'work{job="api",cluster="one"} + ' +
      'work{cluster="one",job="api"}';
    const engine = new PromQLQueryEngine(database);
    const expected = await engine.evaluateAsync(query, 1_004);
    expect(expected).toMatchObject({ samples: [{ value: 8 }] });
    await database.compact();
    expect(database.blockMetadata()).toHaveLength(1);
    expect(await engine.evaluateAsync(query, 1_004)).toEqual(expected);

    const range = { start: 1_000, end: 1_500 };
    const prepared = await database.prepareQuery([
      { ...range, matchers: [metric] },
    ], context);
    expect(prepared.instantSeriesCountHint).toBe(1);
    expect(await prepared.estimateQueryCostAsync!([
      { ...range, matchers: [metric, job] },
    ], context)).toEqual({ seriesTouched: 1, samplesRead: 1 });
    expect(prepared.selectRange([job], range)[0]?.samples)
      .toEqual([sample(1_004)]);
    expect(prepared.selectRange([{ ...job, value: 'web' }], range)).toEqual([]);
  });

test('cache hits reserve the same label batches as fresh preparation',
  async () => {
    await database.append(Array.from({ length: 65 }, (_, index) =>
      createSample({
        labels: [...labels, { name: 'instance', value: String(index) }],
        timestamp: 1_000, value: index,
      })));
    const prepare = async () => {
      const batches: [number, number | undefined][] = [];
      await database.prepareQuery([
        { matchers: [metric], start: 0, end: 1_000 },
      ], {
        ...context,
        onPreparedSeries: (count, bytes) => {batches.push([count, bytes]);},
      });
      return batches;
    };
    const first = await prepare();
    expect(first.map(([count]) => count)).toEqual([64, 1]);
    expect(await prepare()).toEqual(first);
  });
