import { expect, test } from 'vitest';
import { UpstreamStorage } from '../benchmarks/promql/upstream-storage.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample } from '../src/model/sample.js';
import {
  parsePromQL, PromQLQueryEngine, type Expression,
} from '../src/promql/index.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'up' },
  { name: 'job', value: 'api' },
]);

function engineWithSamples(samples: readonly FloatSample[]) {
  return new PromQLQueryEngine({
    selectRange: () => [{ labels, samples }],
    selectInstant: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  });
}

test.each([
  ['changes(up[4s])', 1_000],
  ['changes(up[2s])', 5_000],
  ['changes(up[3s] offset 2s)', 2_000],
  ['changes(up[4s] @ 4)', 1_000],
  ['changes(up[4s] anchored)', 1_000],
  ['sum by (job) (changes(up[5s]))', 1_000],
] as const)('matches instant %s over gaps and special floats', async (
  query, step,
) => {
  const storage = new UpstreamStorage();
  const values = [
    1, NaN, NaN, -0, 0, 1, 0, undefined, undefined, undefined,
    undefined, undefined, 1, 1, Infinity, Infinity, -Infinity, 0, 1, 0, 0,
  ];
  for (const [index, value] of values.entries()) {
    if (value !== undefined) {
      storage.add(createSample({ labels, timestamp: index * 1_000, value }));
    }
  }
  storage.finishLoad();
  for (const enableDelayedNameRemoval of [false, true]) {
    const engine = new PromQLQueryEngine(storage, { enableDelayedNameRemoval });
    const expected = [];
    for (let time = 0; time <= 20_000; time += step) {
      const instant = engine.evaluate(query, time);
      if (instant.kind !== 'vector') {throw new Error('Expected vector');}
      expected.push(...instant.samples);
    }
    const sync = engine.evaluateRange(query, 0, 20_000, step);
    const asyncResult = await engine.evaluateRangeAsync(query, 0, 20_000, step);
    for (const range of [sync, asyncResult]) {
      expect(range.series).toHaveLength(1);
      expect(range.series[0]!.samples).toEqual(expected);
    }
  }
});

test('does not rescan overlapping changes windows above 262144 samples', async () => {
  let reads = 0;
  const samples = Array.from({ length: 262_145 }, (_, index) => ({
    labels, timestamp: index, value: index % 2,
  }));
  // The middle sample is present in every window.
  samples[131_072] = {
    labels, timestamp: 131_072,
    get value() {reads += 1; return 0;},
  };
  const engine = engineWithSamples(samples);
  const query = 'changes(up[131073ms])';
  for (const asyncMode of [false, true]) {
    reads = 0;
    const range = asyncMode
      ? await engine.evaluateRangeAsync(query, 131_072, 262_144, 16_384)
      : engine.evaluateRange(query, 131_072, 262_144, 16_384);
    expect(range.series[0]?.samples)
      .toMatchObject(new Array(9).fill({ value: 131_072 }));
    expect(reads).toBeLessThanOrEqual(4);
  }
});

test('keeps changes independent of a second call sharing the selector', async () => {
  const storage = new UpstreamStorage();
  for (const [index, value] of [0, 1, 1, 0, 1, 1, 0, 0].entries()) {
    storage.add(createSample({ labels, timestamp: index * 1_000, value }));
  }
  storage.finishLoad();
  const engine = new PromQLQueryEngine(storage);
  const selector = parsePromQL('up[4s]');
  const expression: Expression = {
    kind: 'binary', operator: '+', bool: false,
    left: { kind: 'call', name: 'count_over_time', arguments: [selector] },
    right: { kind: 'call', name: 'changes', arguments: [selector] },
  };
  const sync = engine.evaluateRange(expression, 3_000, 7_000, 1_000);
  const asyncResult = await engine.evaluateRangeAsync(
    expression, 3_000, 7_000, 1_000,
  );
  for (const range of [sync, asyncResult]) {
    expect(range.series[0]?.samples)
      .toMatchObject([6, 6, 6, 6, 5].map((value) => ({ value })));
  }
});

test('allows cancellation inside a single large changes window', async () => {
  const controller = new AbortController();
  const samples = Array.from({ length: 65_536 }, (_, index) => ({
    labels, timestamp: index, value: index % 2,
  }));
  samples[0] = {
    labels, timestamp: 0,
    get value() {
      setImmediate(() => controller.abort(new Error('stop changes')));
      return 0;
    },
  };
  const engine = engineWithSamples(samples);
  await expect(engine.evaluateRangeAsync(
    'changes(up[2m])', 65_535, 65_535, 1_000, { signal: controller.signal },
  )).rejects.toThrow('stop changes');
});
