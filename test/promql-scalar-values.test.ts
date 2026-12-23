import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { getLabel, normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = (kind: string) => normalizeLabels([
  { name: '__name__', value: 'mixed' }, { name: 'kind', value: kind },
]);
const histogram = createNativeHistogramSample({
  labels: labels('histogram'), timestamp: 1_000,
  histogram: {
    representation: 'float', schema: 0, count: 1, sum: 1,
    zeroCount: 1, zeroThreshold: 0.1, negativeSpans: [], negativeCounts: [],
    positiveSpans: [], positiveCounts: [], customValues: [],
  },
});
const float = createSample({
  labels: labels('float'), timestamp: 1_000, value: 7,
});
const storage: Queryable = {
  selectInstant: () => [histogram, float],
  selectRange: () => [], selectSeries: () => [],
  labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(storage, {
  enableExperimentalFunctions: true,
});

test('scalar ignores histograms and requires exactly one float', async () => {
  const expected = { kind: 'scalar', value: 7 };
  expect(engine.evaluate('scalar(mixed)', 1_000)).toEqual(expected);
  expect(await engine.evaluateAsync('scalar(mixed)', 1_000)).toEqual(expected);
  const multiple = new PromQLQueryEngine({
    ...storage, selectInstant: () => [float, float, histogram],
  });
  expect(multiple.evaluate('scalar(mixed)', 1_000)).toEqual({
    kind: 'scalar', value: Number.NaN,
  });
});

// min_of and max_of follow the min and max aggregators: NaN only results
// when both arguments are NaN, and equal values keep the first argument.
test.each([
  ['min_of(NaN, 3)', 3],
  ['min_of(3, NaN)', 3],
  ['max_of(NaN, 3)', 3],
  ['max_of(3, NaN)', 3],
  ['min_of(NaN, NaN)', Number.NaN],
  ['max_of(NaN, NaN)', Number.NaN],
  ['min_of(NaN, -Inf)', -Infinity],
  ['max_of(Inf, NaN)', Infinity],
  ['min_of(0, -0)', 0],
  ['min_of(-0, 0)', -0],
  ['max_of(-0, 0)', -0],
  ['max_of(0, -0)', 0],
])('evaluates %s with Prometheus scalar semantics', async (query, value) => {
  const expected = { kind: 'scalar', value };
  expect(engine.evaluate(query, 1_000)).toEqual(expected);
  expect(await engine.evaluateAsync(query, 1_000)).toEqual(expected);
});

test('sorts equal values and NaNs consistently in both directions', async () => {
  const values = [NaN, NaN, 1, -1, -0, 0, Infinity, -Infinity];
  const samples = values.map((value, index) => createSample({
    labels: normalizeLabels([
      { name: '__name__', value: 'mixed' },
      { name: 'index', value: String(index) },
    ]),
    timestamp: 1_000, value,
  }));
  const sorted = new PromQLQueryEngine({
    ...storage, selectInstant: () => samples,
  });
  for (const [name, order] of [
    ['sort', [7, 3, 4, 5, 2, 6, 0, 1]],
    ['sort_desc', [6, 2, 4, 5, 3, 7, 0, 1]],
  ] as const) {
    const result = sorted.evaluate(`${name}(mixed)`, 1_000);
    expect(await sorted.evaluateAsync(`${name}(mixed)`, 1_000)).toEqual(result);
    if (result.kind !== 'vector') {throw new Error('Expected a vector');}
    expect(result.samples.map(({ labels }) => getLabel(labels, 'index')))
      .toEqual(order.map(String));
  }
  expect(() => sorted.evaluate('topk(Inf, mixed)', 1_000))
    .toThrow('overflows int64');
  await expect(sorted.evaluateAsync('topk(Inf, mixed)', 1_000))
    .rejects.toThrow('overflows int64');
});
