import { expect, test } from 'vitest';
import {
  CUSTOM_BUCKET_SCHEMA, type NativeHistogramBucket, type NativeHistogramInput,
} from '../src/model/histogram.js';
import {
  trimHistogramBucket, trimNativeHistogram, trimNativeHistogramAsync,
} from '../src/model/histogram/histogram-trimming.js';

test('handles finite and infinite bucket boundaries consistently', () => {
  const bucket = (lower: number, upper: number): NativeHistogramBucket => ({
    side: 'custom', index: 0, lower, upper,
    lowerInclusive: false, upperInclusive: true, count: 4,
  });
  const cases = [
    [bucket(-Infinity, 4), 2, true, true, { count: 2, midpoint: 1 }],
    [bucket(-Infinity, 4), 2, false, true, { count: 2, midpoint: 3 }],
    [bucket(-Infinity, 4), -1, true, true, { count: 0, midpoint: 4 }],
    [bucket(-Infinity, 4), -1, false, true, { count: 0, midpoint: 4 }],
    [bucket(-Infinity, -2), -3, true, true, { count: 4, midpoint: -3 }],
    [bucket(-Infinity, -2), -3, false, true, { count: 0, midpoint: -2 }],
    [bucket(4, Infinity), 6, true, true, { count: 0, midpoint: 4 }],
    [bucket(4, Infinity), 6, false, true, { count: 4, midpoint: 6 }],
    [bucket(2, 4), 3, true, true, { count: 2, midpoint: 2.5 }],
  ] as const;
  for (const [input, threshold, upper, custom, expected] of cases) {
    expect(trimHistogramBucket(input, threshold, upper, true, custom))
      .toEqual(expected);
  }
  const negative = trimHistogramBucket(bucket(-4, -2), -3, true, false, false);
  expect(negative.count).toBeCloseTo(4 * (2 - Math.log2(3)));
  expect(negative.midpoint).toBeCloseTo(-Math.sqrt(12));
});

test('matches synchronous and asynchronous histogram trimming', async () => {
  const inputs: NativeHistogramInput[] = [{
    representation: 'integer', schema: 0, count: 10n, sum: 5,
    zeroCount: 2n, zeroThreshold: 0.25,
    negativeSpans: [{ offset: 0, length: 2 }], negativeDeltas: [1n, 1n],
    positiveSpans: [{ offset: 0, length: 2 }], positiveDeltas: [3n, -1n],
    customValues: [],
  }, {
    representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 6, sum: 1,
    zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
    positiveSpans: [{ offset: 0, length: 4 }], positiveCounts: [1, 2, 0, 3],
    customValues: [-2, 0, 4],
  }];
  const thresholds = [-Infinity, -5, -3, -2, -1, -0.25, 0, 0.25, 1, 2, 4,
    6, Infinity, NaN];
  for (const input of inputs) {
    for (const threshold of thresholds) {
      for (const upper of [false, true]) {
        expect(await trimNativeHistogramAsync(input, threshold, upper))
          .toEqual(trimNativeHistogram(input, threshold, upper));
      }
    }
  }
});

test('trims and compacts large sparse histograms cooperatively', async () => {
  const spans = Array.from({ length: 4_096 }, (_, index) => ({
    offset: index === 0 ? -4_096 : 1, length: 1,
  }));
  const input: NativeHistogramInput = {
    representation: 'float', schema: 8, count: 2_048, sum: 0,
    zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
    positiveSpans: spans,
    positiveCounts: spans.map((_, index) => index % 2), customValues: [],
  };
  const expected = trimNativeHistogram(input, 1, true);
  let yielded = false;
  setImmediate(() => {yielded = true;});
  expect(await trimNativeHistogramAsync(input, 1, true)).toEqual(expected);
  expect(expected?.count).toBeGreaterThan(0);
  expect(expected?.count).toBeLessThan(input.count);
  expect(yielded).toBe(true);
});
