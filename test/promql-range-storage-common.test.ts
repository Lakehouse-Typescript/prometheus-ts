import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import type { PromQLQueryContext } from
  '../src/promql/engine/engine-query-cost.js';
import {
  getOrCreateRangeOutputTarget, insertQuantileSample, removeQuantileSample,
  replaceQuantileSample, summarizePreparedRangeSamples,
  type RangeOutputTarget, type RangeSeriesMap,
} from '../src/promql/engine/engine-range-storage-common.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const context = { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;
const sample = (timestamp: number, value: number) =>
  createSample({ labels, timestamp, value });

test('recomputes summaries when samples or their array can change', async () => {
  const mutable = { ...sample(1, 2) };
  const samples = Object.freeze([mutable, sample(2, 4)]);
  expect(await summarizePreparedRangeSamples(samples, context)).toMatchObject({
    allNonnegativeFiniteFloats: true, minimumPositiveValue: 2,
    maximumPositiveValue: 4, uniformTimestampStepMs: 1,
  });
  mutable.value = -2;
  expect(await summarizePreparedRangeSamples(samples, context)).toMatchObject({
    allNonnegativeFiniteFloats: false, minimumPositiveValue: 4,
  });
  const mutableArray = [sample(1, 1), sample(2, 2)];
  await summarizePreparedRangeSamples(mutableArray, context);
  mutableArray.push(sample(2, Infinity));
  const updated = await summarizePreparedRangeSamples(mutableArray, context);
  expect(updated).toMatchObject({
    allNonnegativeFiniteFloats: false, uniformTimestampStepMs: undefined,
  });
});

test('summarizes mixed histogram ranges and caches immutable samples', async () => {
  const histogram = createNativeHistogramSample({
    labels, timestamp: 2,
    histogram: {
      representation: 'float', schema: 0, count: 1, sum: 1,
      zeroCount: 1, zeroThreshold: 1, negativeSpans: [], negativeCounts: [],
      positiveSpans: [], positiveCounts: [], customValues: [],
    },
  });
  const samples = Object.freeze([sample(1, 0), histogram, sample(4, NaN)]);
  const summary = await summarizePreparedRangeSamples(samples, context);
  expect(summary).toMatchObject({
    containsHistograms: true, allNonnegativeFiniteFloats: false,
    minimumPositiveValue: Infinity, maximumPositiveValue: 0,
    uniformTimestampStepMs: undefined,
  });
  expect(await summarizePreparedRangeSamples(samples, context)).toBe(summary);
});

test('rejects duplicate output labels at the same evaluation time', () => {
  const series: RangeSeriesMap = new Map();
  const targets: (RangeOutputTarget | undefined)[] = [];
  const target = getOrCreateRangeOutputTarget(
    series, targets, 0, 'a', labels, 1,
  );
  target.lastTimestamp = 1;
  expect(() => getOrCreateRangeOutputTarget(series, targets, 0, 'a', labels, 1))
    .toThrow('same labelset');
  expect(() => getOrCreateRangeOutputTarget(series, targets, 1, 'a', labels, 1))
    .toThrow('same labelset');
  expect(getOrCreateRangeOutputTarget(series, targets, 1, 'a', labels, 2))
    .toBe(target);
});

test('expires quantile ties in arrival order, including signed zeros', () => {
  const values: number[] = [];
  for (const value of [2, NaN, 1, 2, -0, 0, -0, NaN]) {
    insertQuantileSample(values, value);
  }
  expect(values).toEqual([NaN, NaN, -0, 0, -0, 1, 2, 2]);
  removeQuantileSample(values, 2);
  removeQuantileSample(values, NaN);
  removeQuantileSample(values, -0);
  expect(values).toEqual([NaN, 0, -0, 1, 2]);
  expect(() => removeQuantileSample(values, 3)).toThrow('Missing quantile');
});

test('paired quantile updates preserve arrival order across ties', () => {
  const values = [NaN, -Infinity, -0, 0, -0, 2, 2, Infinity];
  const baseline = values.slice();
  for (const [expired, incoming] of [
    [-0, -0], [NaN, Infinity], [Infinity, NaN], [2, -1], [0, 0], [-Infinity, 9],
  ] as const) {
    removeQuantileSample(baseline, expired);
    insertQuantileSample(baseline, incoming);
    replaceQuantileSample(values, expired, incoming);
    expect(values).toEqual(baseline);
  }
  expect(() => replaceQuantileSample(values, 3, 5)).toThrow('Missing quantile');
});
