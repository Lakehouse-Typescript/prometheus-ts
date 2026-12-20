import { expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample, type NativeHistogram,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  reconcileNativeHistograms,
} from '../src/promql/engine/engine-histogram-operations.js';
import {
  reconcileNativeHistogramsCooperatively,
} from '../src/promql/engine/engine-histogram-cooperative.js';
import {
  nativeHistogramHasReset, nativeHistogramHasResetCooperatively,
} from '../src/promql/engine/engine-histogram-counter.js';
import {
  reconcileZeroBuckets, reconcileZeroBucketsCooperatively,
} from '../src/promql/engine/engine-histogram-zero-buckets.js';

const labels = normalizeLabels([{ name: '__name__', value: 'counter' }]);
const context = { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;

function sample(
  timestamp: number, threshold: number, zero: number,
  offset: number, positive: number[], negative: number[],
) {
  return createNativeHistogramSample({
    labels, timestamp,
    histogram: {
      representation: 'float', schema: 0,
      count: [zero, ...positive, ...negative].reduce((a, b) => a + b, 0),
      sum: 0, zeroCount: zero, zeroThreshold: threshold,
      positiveSpans: [{ offset, length: positive.length }],
      negativeSpans: [{ offset, length: negative.length }],
      positiveCounts: positive, negativeCounts: negative, customValues: [],
      counterResetHint: 'unknown',
    },
  });
}

async function reconcile(histograms: readonly NativeHistogram[]) {
  const sync = reconcileNativeHistograms(histograms);
  expect(await reconcileNativeHistogramsCooperatively(histograms, context))
    .toEqual(sync);
  return sync;
}

test('widens zero buckets to a shared populated boundary', async () => {
  const before = sample(1_000, 0.5, 1, 0, [2, 3], [1, 4]);
  const inside = sample(2_000, 0.75, 4, 1, [5], [6]);
  const aligned = await reconcile([
    before.histogram, inside.histogram,
  ]);
  expect(aligned).toMatchObject([
    { zeroThreshold: 1, zeroCount: 4, positiveCounts: [3],
      negativeCounts: [4] },
    { zeroThreshold: 1, zeroCount: 4, positiveCounts: [5],
      negativeCounts: [6] },
  ]);
  expect(nativeHistogramHasReset(before, inside, false)).toBe(true);
  expect(await nativeHistogramHasResetCooperatively(
    before, inside, false, context,
  )).toBe(true);
  const boundary = sample(2_000, 1, 4, 1, [5], [6]);
  expect(nativeHistogramHasReset(before, boundary, false)).toBe(false);
  expect(await nativeHistogramHasResetCooperatively(
    before, boundary, false, context,
  )).toBe(false);
});

test('keeps a threshold inside an empty bucket', async () => {
  const before = sample(1_000, 0.5, 1, 0, [0, 3], [0, 4]);
  const after = sample(2_000, 0.75, 2, 1, [5], [6]);
  const aligned = await reconcile([before.histogram, after.histogram]);
  expect(aligned).toMatchObject([
    { zeroThreshold: 0.75, zeroCount: 1, positiveCounts: [3] },
    { zeroThreshold: 0.75, zeroCount: 2, positiveCounts: [5] },
  ]);
});

test('reconciles a large collection of different zero buckets cooperatively',
  async () => {
    const first = sample(1_000, 0.5, 1, 0, [2, 3], [1, 4]);
    const second = sample(2_000, 0.75, 2, 1, [5], [6]);
    const histograms = Array.from({ length: 1_025 }, (_, index) =>
      index % 2 === 0 ? first.histogram : second.histogram);
    const expected = reconcileZeroBuckets(histograms);
    let yielded = false;
    setImmediate(() => {yielded = true;});
    expect(await reconcileZeroBucketsCooperatively(histograms, context))
      .toEqual(expected);
    expect(expected?.counts).toHaveLength(histograms.length);
    expect(yielded).toBe(true);
  });

test('widens a zero threshold to the largest finite bucket boundary', async () => {
  const largest = sample(1_000, 0, 0, 1_024, [1], []);
  const wideZero = sample(2_000, 1e308, 0, 0, [], []);
  const histograms = [largest.histogram, wideZero.histogram];
  const expected = { threshold: Number.MAX_VALUE, counts: [1, 0] };
  expect(reconcileZeroBuckets(histograms)).toEqual(expected);
  expect(await reconcileZeroBucketsCooperatively(histograms, context))
    .toEqual(expected);
  await reconcile(histograms);
});
