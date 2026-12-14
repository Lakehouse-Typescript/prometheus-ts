import { expect, test, vi } from 'vitest';
import {
  CUSTOM_BUCKET_SCHEMA,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import {
  expandSpanIndicesAsync,
  nativeHistogramBucketCount,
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
