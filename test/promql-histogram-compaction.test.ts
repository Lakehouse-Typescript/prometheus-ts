import { expect, test, vi } from 'vitest';
import { createPromQLNativeHistogram } from '../src/model/histogram.js';
import type { PromQLQueryContext } from
  '../src/promql/engine/engine-query-cost.js';
import {
  compactNativeHistogram, compactNativeHistogramCooperatively,
} from '../src/promql/engine/engine-histogram-compaction.js';

const context = { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;

test('compacts both sides of sparse native histograms', async () => {
  const histogram = createPromQLNativeHistogram({
    representation: 'float', schema: 0, count: 16, sum: 10,
    zeroCount: 1, zeroThreshold: 0.25,
    negativeSpans: [{ offset: 0, length: 5 }], negativeCounts: [0, 4, 0, 5, 0],
    positiveSpans: [{ offset: 0, length: 5 }], positiveCounts: [1, 0, 2, 3, 0],
    customValues: [],
  });
  const compact = compactNativeHistogram(histogram);
  expect(compact).toMatchObject({
    negativeSpans: [{ offset: 1, length: 1 }, { offset: 1, length: 1 }],
    negativeCounts: [4, 5],
    positiveSpans: [{ offset: 0, length: 1 }, { offset: 1, length: 2 }],
    positiveCounts: [1, 2, 3], count: 16, zeroCount: 1,
  });
  expect(await compactNativeHistogramCooperatively(histogram, context))
    .toEqual(compact);
});

test('compacts custom buckets cooperatively', async () => {
  const size = 1_100;
  const histogram = createPromQLNativeHistogram({
    representation: 'float', schema: -53, count: size / 2, sum: 1,
    zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
    positiveSpans: [{ offset: 0, length: size }],
    positiveCounts: Array.from({ length: size }, (_, index) => index % 2),
    customValues: Array.from({ length: size - 1 }, (_, index) => index),
  });
  let yielded = false;
  setImmediate(() => {yielded = true;});
  const result = await compactNativeHistogramCooperatively(histogram, context);
  expect(yielded).toBe(true);
  expect(result).toEqual(compactNativeHistogram(histogram));
  expect(result.positiveSpans).toHaveLength(size / 2);
});
