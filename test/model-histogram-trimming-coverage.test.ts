import { expect, test, vi } from 'vitest';
import {
  trimNativeHistogram,
  CUSTOM_BUCKET_SCHEMA,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import {
  expandSpanIndicesAsync,
  nativeHistogramBucketCount,
  trimZeroHistogramBucket,
  trimNativeHistogramAsync,
} from '../src/model/histogram/histogram-trimming.js';

const standardHistogram: NativeHistogramInput = {
  representation: 'float',
  schema: 0,
  count: 6,
  sum: 2,
  zeroCount: 1,
  zeroThreshold: 0.5,
  negativeSpans: [{ offset: -1, length: 1 }],
  negativeCounts: [1],
  positiveSpans: [{ offset: 0, length: 2 }],
  positiveCounts: [2, 2],
  customValues: [],
  counterResetHint: 'unknown',
};

test('compacts empty buckets after trimming in both execution modes', async () => {
  const histogram: NativeHistogramInput = {
    representation: 'float', schema: CUSTOM_BUCKET_SCHEMA,
    count: 8, sum: 70, zeroCount: 0, zeroThreshold: 0,
    negativeSpans: [], negativeCounts: [],
    positiveSpans: [{ offset: 0, length: 4 }],
    positiveCounts: [1, 0, 3, 4], customValues: [5, 10, 15],
    counterResetHint: 'unknown',
  };
  const trimmed = trimNativeHistogram(histogram, 12, true);
  expect(trimmed).toMatchObject({
    count: expect.closeTo(2.2), positiveSpans: [
      { offset: 0, length: 1 }, { offset: 1, length: 1 },
    ], positiveCounts: [1, expect.closeTo(1.2)],
  });
  expect(await trimNativeHistogramAsync(histogram, 12, true)).toEqual(trimmed);
  expect(histogram).toMatchObject({ positiveCounts: [1, 0, 3, 4] });
});

test('trims zero buckets according to the populated sides', () => {
  const zero = {
    side: 'zero' as const, index: 0, lower: -2, upper: 2,
    lowerInclusive: true, upperInclusive: true, count: 8,
  };
  for (const [threshold, negative, positive, upper, expected] of [
    [0, false, true, true, { count: 0, midpoint: 0 }],
    [1, false, true, true, { count: 4, midpoint: 0.5 }],
    [2, false, true, true, { count: 8, midpoint: 1 }],
    [0, false, true, false, { count: 8, midpoint: 1 }],
    [1, false, true, false, { count: 4, midpoint: 1.5 }],
    [2, false, true, false, { count: 0, midpoint: 0 }],
    [-1, true, false, true, { count: 4, midpoint: -1.5 }],
    [0, true, true, false, { count: 4, midpoint: 1 }],
  ] as const) {
    expect(trimZeroHistogramBucket(zero, threshold, negative, positive, upper))
      .toEqual(expected);
  }
});

test('cancels while walking empty histogram buckets', async () => {
  const histogram: NativeHistogramInput = {
    representation: 'float', schema: 0, count: 0, sum: 0,
    zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
    positiveSpans: [{ offset: 0, length: 1_024 }],
    positiveCounts: new Array<number>(1_024).fill(0), customValues: [],
  };
  const cancelled = new Error('histogram trimming cancelled');
  let aborted = false;
  setImmediate(() => {aborted = true;});
  await expect(trimNativeHistogramAsync(histogram, 1, true, () => {
    if (aborted) {throw cancelled;}
  })).rejects.toBe(cancelled);
  expect(await trimNativeHistogramAsync(histogram, 1, true))
    .toMatchObject({ count: 0, positiveCounts: histogram.positiveCounts });
});

test('trims asynchronous standard and custom histograms and checkpoints large bucket walks', async () => {
  expect(
    await trimNativeHistogramAsync(standardHistogram, Number.NaN, true),
  ).toBeUndefined();
  const unchanged = await trimNativeHistogramAsync(
    standardHistogram,
    Number.POSITIVE_INFINITY,
    true,
  );
  expect(unchanged).toMatchObject({
    count: 6,
    sum: 2,
    zeroCount: 1,
    negativeCounts: [1],
    positiveCounts: [2, 2],
  });
  const upper = await trimNativeHistogramAsync(standardHistogram, 1, true);
  const lower = await trimNativeHistogramAsync(standardHistogram, 1, false);
  expect(upper?.count).toBeGreaterThan(0);
  expect(lower?.count).toBeGreaterThan(0);

  const custom: NativeHistogramInput = {
    representation: 'float',
    schema: CUSTOM_BUCKET_SCHEMA,
    count: 3,
    sum: 3,
    zeroCount: 0,
    zeroThreshold: 0,
    negativeSpans: [],
    negativeCounts: [],
    positiveSpans: [{ offset: 0, length: 2 }],
    positiveCounts: [1, 2],
    customValues: [1, 2],
    counterResetHint: 'unknown',
  };
  expect(await trimNativeHistogramAsync(custom, 1.5, true)).toMatchObject({
    schema: CUSTOM_BUCKET_SCHEMA,
  });
  expect(
    (await trimNativeHistogramAsync(custom, 1.5, false))?.count,
  ).toBeGreaterThan(0);
  expect(nativeHistogramBucketCount(standardHistogram)).toBe(6);

  const checkTimeout = vi.fn();
  const indices = await expandSpanIndicesAsync(
    [
      { offset: -2, length: 2 },
      { offset: 3, length: 2 },
      { offset: 0, length: 4_092 },
    ],
    checkTimeout,
  );
  expect(indices).toHaveLength(4_096);
  expect(checkTimeout).toHaveBeenCalled();
  expect(indices.slice(0, 5)).toEqual([-2, -1, 3, 4, 5]);

  const manyBuckets: NativeHistogramInput = {
    representation: 'float',
    schema: 0,
    count: 4_096,
    sum: 0,
    zeroCount: 0,
    zeroThreshold: 0,
    negativeSpans: [],
    negativeCounts: [],
    positiveSpans: [{ offset: 0, length: 4_096 }],
    positiveCounts: new Array<number>(4_096).fill(1),
    customValues: [],
    counterResetHint: 'unknown',
  };
  const largeCheckTimeout = vi.fn();
  const large = await trimNativeHistogramAsync(
    manyBuckets,
    Number.POSITIVE_INFINITY,
    true,
    largeCheckTimeout,
  );
  expect(large?.count).toBe(4_096);
  expect(largeCheckTimeout.mock.calls.length).toBeGreaterThan(8);
});
