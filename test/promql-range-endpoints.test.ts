import { expect, test } from 'vitest';
import { UpstreamStorage } from '../benchmarks/promql/upstream-storage.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'depth' },
  { name: 'job', value: 'api' },
]);

function mixedStorage(): Queryable {
  const storage = new UpstreamStorage();
  storage.add(createSample({ labels, timestamp: 0, value: -0 }));
  storage.add(createNativeHistogramSample({
    labels, timestamp: 1_250, startTimestamp: 750,
    histogram: {
      representation: 'integer', schema: 0,
      count: 1n, sum: 1, zeroCount: 0n, zeroThreshold: 0,
      negativeSpans: [], negativeDeltas: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveDeltas: [1n],
      customValues: [],
    },
  }));
  storage.add(createSample({ labels, timestamp: 2_500, value: NaN }));
  storage.add(createSample({
    labels, timestamp: 3_000, value: NaN, stale: true,
  }));
  storage.add(createSample({ labels, timestamp: 8_000, value: 42 }));
  storage.finishLoad();
  return Object.assign(storage, {
    async *iterateRawRange(
      ...args: Parameters<UpstreamStorage['selectRange']>
    ) {
      yield* storage.selectRawRange(...args);
    },
  });
}

test.each([
  'absent_over_time(depth{job="api"}[2s])',
  'absent_over_time(depth[2s] offset 1s)',
  'absent_over_time(depth[2s] @ 5)',
  'first_over_time(depth[2s])',
  'last_over_time(depth[2s])',
  'first_over_time(depth[2s] @ 3)',
  'ts_of_first_over_time(depth[2s] offset 1s)',
  'ts_of_last_over_time(depth[2s])',
  'sum by (job) (last_over_time(depth[2s]))',
  'last_over_time((depth + 1)[2s:1s])',
])('matches instant %s over stale samples and gaps', async (query) => {
  for (const enableDelayedNameRemoval of [true, false]) {
    const engine = new PromQLQueryEngine(mixedStorage(), {
      enableExperimentalFunctions: true, enableDelayedNameRemoval,
    });
    const expected: Sample[] = [];
    for (let time = 0; time <= 10_000; time += 250) {
      const instant = engine.evaluate(query, time);
      if (instant.kind !== 'vector') {throw new Error('Expected vector');}
      expected.push(...instant.samples);
    }
    const sync = engine.evaluateRange(query, 0, 10_000, 250);
    const asyncResult = await engine.evaluateRangeAsync(query, 0, 10_000, 250);
    for (const result of [sync, asyncResult]) {
      expect(result.series).toHaveLength(1);
      expect(result.series[0]!.samples).toEqual(expected);
    }
  }
});

test('stops probing cached series at the first in-window sample', async () => {
  let probes = 0;
  const engine = new PromQLQueryEngine({
    selectRange: () => [
      { labels, samples: [{ labels, timestamp: 1_000, value: NaN }] },
      { labels: [], samples: [{
        labels: [], value: 2,
        get timestamp() {probes += 1; return 2_000;},
      }] },
    ],
    selectInstant: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  });
  const query = 'absent_over_time(depth[2s])';
  const sync = engine.evaluateRange(query, 1_000, 2_000, 250);
  const asyncResult = await engine.evaluateRangeAsync(query, 1_000, 2_000, 250);
  expect(sync.series).toEqual([]);
  expect(asyncResult.series).toEqual([]);
  expect(probes).toBe(0);
});

test('checks later series across disjoint windows', async () => {
  const storage = new UpstreamStorage();
  storage.add(createSample({ labels, timestamp: 0, value: 1 }));
  const other = [...labels, { name: 'instance', value: 'two' }];
  for (const timestamp of [1_000, 2_000, 4_000, 5_000, 5_500, 6_000, 8_000]) {
    storage.add(createSample({ labels: other, timestamp, value: timestamp }));
  }
  storage.finishLoad();
  const engine = new PromQLQueryEngine(storage);
  const functions = ['absent_over_time', 'first_over_time', 'last_over_time'];
  for (const name of functions) {
    const query = `${name}(depth[1s])`;
    const expected = engine.evaluateRange(query, 0, 9_000, 3_000, {
      includeQueryStats: true,
    });
    const sync = engine.evaluateRange(query, 0, 9_000, 3_000);
    const asyncResult = await engine.evaluateRangeAsync(query, 0, 9_000, 3_000);
    expect(sync).toEqual(expected);
    expect(asyncResult).toEqual(expected);
  }
});

test('allows cancellation during a large endpoint window', async () => {
  const controller = new AbortController();
  const samples = Array.from({ length: 32_768 }, (_, timestamp) => ({
    labels, timestamp, value: timestamp,
  }));
  samples[1] = {
    labels, value: 1,
    get timestamp() {
      setImmediate(() => controller.abort(new Error('stop endpoint')));
      return 1;
    },
  };
  const engine = new PromQLQueryEngine({
    selectRange: () => [{ labels, samples }],
    selectInstant: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  });
  await expect(engine.evaluateRangeAsync(
    'last_over_time(depth[1m])', 32_767, 32_767, 1_000,
    { signal: controller.signal },
  )).rejects.toThrow('stop endpoint');
});

test.each(['first_over_time', 'last_over_time'])(
  '%s does not copy or rescan the middle of overlapping windows',
  async (name) => {
    const samples = Array.from({ length: 256 }, (_, timestamp) => ({
      labels, timestamp, value: timestamp,
    }));
    let reads = 0;
    const middle = samples[128]!;
    Object.defineProperty(samples, 128, {
      get() {reads += 1; return middle;},
    });
    const engine = new PromQLQueryEngine({
      selectRange: () => [{ labels, samples }],
      selectInstant: () => [], selectSeries: () => [],
      labelNames: () => [], labelValues: () => [],
    });
    const query = `${name}(depth[192ms])`;
    for (const asyncMode of [false, true]) {
      reads = 0;
      const range = asyncMode
        ? await engine.evaluateRangeAsync(query, 191, 255, 1)
        : engine.evaluateRange(query, 191, 255, 1);
      expect(range.series[0]!.samples).toHaveLength(65);
      expect(reads).toBeLessThanOrEqual(4);
    }
  },
);
