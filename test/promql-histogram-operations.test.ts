import { expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample, createPromQLNativeHistogram,
  type NativeHistogram,
} from
  '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { PromQLQueryContext } from
  '../src/promql/engine/engine-query-cost.js';
import {
  divideNativeHistogramByScalar, divideNativeHistogramByScalarCooperatively,
  nativeHistogramsEqual, nativeHistogramsEqualCooperatively,
  reconcileNativeHistograms,
} from '../src/promql/engine/engine-histogram-operations.js';
import {
  reconcileNativeHistogramsCooperatively,
} from '../src/promql/engine/engine-histogram-cooperative.js';

const context = { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;

function exponential(overrides: Partial<NativeHistogram> = {}) {
  return createPromQLNativeHistogram({
    representation: 'float', schema: 0, count: 6, sum: 9,
    zeroCount: 1, zeroThreshold: 0.5,
    negativeSpans: [{ offset: 0, length: 1 }], negativeCounts: [2],
    positiveSpans: [{ offset: 0, length: 2 }], positiveCounts: [1, 2],
    customValues: [], counterResetHint: 'unknown', ...overrides,
  } as never);
}

function custom(bounds: readonly number[], counts: readonly number[]) {
  return createPromQLNativeHistogram({
    representation: 'float', schema: -53,
    count: counts.reduce((sum, count) => sum + count, 0), sum: 9,
    zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
    positiveSpans: [{ offset: 0, length: counts.length }],
    positiveCounts: counts, customValues: bounds, counterResetHint: 'gauge',
  });
}

test('compares histogram layouts, counts, sums and populations', async () => {
  const first = exponential();
  const cases: readonly [NativeHistogram, NativeHistogram, boolean][] = [
    [first, exponential(), true],
    [first, exponential({ count: 7 }), false],
    [first, exponential({ sum: 10 }), false],
    [first, exponential({ zeroCount: 2 }), false],
    [first, exponential({ positiveCounts: [2, 1] }), false],
    [first, exponential({ positiveSpans: [{ offset: 1, length: 2 }] }), false],
    [custom([1, 2], [1, 2, 3]), custom([1, 3], [1, 2, 3]), false],
    [custom([1, 2], [1, 2, 3]), custom([1, 2], [1, 2, 3]), true],
  ];
  for (const [index, [left, right, expected]] of cases.entries()) {
    expect(nativeHistogramsEqual(left, right), `case ${index}`).toBe(expected);
    const actual = await nativeHistogramsEqualCooperatively(
      left, right, context,
    );
    expect(actual, `case ${index}`).toBe(expected);
  }
  expect(reconcileNativeHistograms([])).toBeUndefined();
  expect(await reconcileNativeHistogramsCooperatively([], context))
    .toBeUndefined();
  const mixed = [first, custom([1], [2, 4])];
  expect(reconcileNativeHistograms(mixed)).toBeUndefined();
  expect(await reconcileNativeHistogramsCooperatively(mixed, context))
    .toBeUndefined();
});

test('compares histogram floats by their stored bits', async () => {
  const nan = (payload: bigint) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(0x7ff8_0000_0000_0000n | payload);
    return bytes.readDoubleLE();
  };
  const first = exponential({
    count: nan(1n), sum: nan(1n), positiveCounts: [nan(1n), 2],
  });
  const countVariant = exponential({
    count: nan(2n), sum: nan(1n), positiveCounts: [nan(1n), 2],
  });
  const bucketVariant = exponential({
    count: nan(1n), sum: nan(1n), positiveCounts: [nan(2n), 2],
  });
  const bits = (value: number | bigint): bigint => {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleLE(Number(value));
    return bytes.readBigUInt64LE();
  };
  const sameBits = (left: NativeHistogram, right: NativeHistogram): boolean => {
    if (left.representation !== 'float' || right.representation !== 'float') {
      throw new Error('Expected float histograms');
    }
    return bits(left.count) === bits(right.count)
      && bits(left.sum) === bits(right.sum)
      && bits(left.zeroCount) === bits(right.zeroCount)
      && left.negativeCounts.every((v, i) =>
        bits(v) === bits(right.negativeCounts[i]!))
      && left.positiveCounts.every((v, i) =>
        bits(v) === bits(right.positiveCounts[i]!));
  };
  const cases: readonly [NativeHistogram, NativeHistogram, boolean][] = [
    [first, exponential({
      count: nan(1n), sum: nan(1n), positiveCounts: [nan(1n), 2],
    }), true],
    [first, countVariant, sameBits(first, countVariant)],
    [first, bucketVariant, sameBits(first, bucketVariant)],
    [exponential({ zeroCount: 0 }), exponential({ zeroCount: -0 }), false],
    [exponential({ positiveCounts: [0, 2] }),
      exponential({ positiveCounts: [-0, 2] }), false],
    [custom([0, 2], [1, 2, 3]), custom([-0, 2], [1, 2, 3]), true],
  ];
  for (const [index, [left, right, expected]] of cases.entries()) {
    expect(nativeHistogramsEqual(left, right), `case ${index}`).toBe(expected);
    expect(await nativeHistogramsEqualCooperatively(left, right, context),
      `case ${index}`)
      .toBe(expected);
  }
});

test('ignores empty spans when comparing histogram layouts', async () => {
  const first = exponential({ positiveSpans: [{ offset: 2, length: 2 }] });
  const same = exponential({ positiveSpans: [
    { offset: 1, length: 0 }, { offset: 1, length: 2 },
    { offset: 5, length: 0 },
  ] });
  const split = exponential({ positiveSpans: [
    { offset: 2, length: 1 }, { offset: 0, length: 1 },
  ] });
  for (const [other, expected] of [[same, true], [split, false]] as const) {
    expect(nativeHistogramsEqual(first, other)).toBe(expected);
    expect(await nativeHistogramsEqualCooperatively(first, other, context))
      .toBe(expected);
  }
});

test('compares integer bucket populations with float histograms', async () => {
  const integer = createPromQLNativeHistogram({
    representation: 'integer', schema: 0, count: 6n, sum: 9,
    zeroCount: 1n, zeroThreshold: 0.5,
    negativeSpans: [{ offset: 0, length: 1 }], negativeDeltas: [2n],
    positiveSpans: [{ offset: 0, length: 2 }], positiveDeltas: [1n, 1n],
    customValues: [],
  });
  for (const [other, expected] of [
    [exponential(), true], [exponential({ negativeCounts: [1] }), false],
    [exponential({ positiveCounts: [2, 1] }), false],
  ] as const) {
    expect(nativeHistogramsEqual(integer, other)).toBe(expected);
    expect(await nativeHistogramsEqualCooperatively(integer, other, context))
      .toBe(expected);
  }
});

test('yields while comparing large custom histograms', async () => {
  const bounds = Array.from({ length: 1_025 }, (_, index) => index);
  const counts = Array<number>(bounds.length + 1).fill(1);
  const first = custom(bounds, counts);
  const second = custom(bounds, counts);
  expect(nativeHistogramsEqual(first, second)).toBe(true);
  let yielded = false;
  setImmediate(() => {yielded = true;});
  expect(await nativeHistogramsEqualCooperatively(first, second, context))
    .toBe(true);
  expect(yielded).toBe(true);
  const different = [...bounds];
  different[different.length - 1] = bounds.at(-1)! + 1;
  expect(nativeHistogramsEqual(first, custom(different, counts))).toBe(false);
});

test('compares large sparse histogram layouts and populations', async () => {
  const length = 1_025;
  const spans = Array.from({ length }, (_, index) => ({
    offset: index === 0 ? 0 : 1, length: 1,
  }));
  const histogram = () => exponential({
    count: length + 3, positiveSpans: spans,
    positiveCounts: Array<number>(length).fill(1),
  });
  const first = histogram();
  const second = histogram();
  expect(nativeHistogramsEqual(first, second)).toBe(true);
  expect(await nativeHistogramsEqualCooperatively(first, second, context))
    .toBe(true);
});

test('reconciles the largest finite bucket without using infinity',
  async () => {
    const first = exponential({
      count: 1, sum: 1e308, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 1_024, length: 1 }], positiveCounts: [1],
    });
    const second = exponential({
      count: 1, sum: 1e308, zeroCount: 1, zeroThreshold: 1.5e308,
      negativeSpans: [], negativeCounts: [], positiveSpans: [],
      positiveCounts: [],
    });
    const reconciled = reconcileNativeHistograms([first, second]);
    expect(reconciled?.map(({ zeroThreshold, zeroCount }) =>
      [zeroThreshold, zeroCount])).toEqual([
      [Number.MAX_VALUE, 1], [Number.MAX_VALUE, 1],
    ]);
    const cooperative = await reconcileNativeHistogramsCooperatively(
      [first, second], context,
    );
    expect(cooperative).toEqual(reconciled);
  });

test('divides exponential and custom histograms consistently at zero', async () => {
  for (const histogram of [exponential(), custom([1, 2], [1, 2, 3])]) {
    for (const divisor of [2, -2, 0, NaN]) {
      const result = divideNativeHistogramByScalar(histogram, divisor);
      expect(await divideNativeHistogramByScalarCooperatively(
        histogram, divisor, context,
      )).toEqual(result);
      if (divisor === 0) {
        expect(result).toMatchObject({
          count: Infinity, sum: Infinity,
          positiveCounts: [], negativeCounts: [],
          zeroCount: histogram.schema === -53 ? 0 : Infinity,
        });
      } else if (divisor === -2) {
        expect(result).toMatchObject({ count: -3, counterResetHint: 'gauge' });
      }
    }
  }
});

test('preserves signed zero and divides tiny values directly', async () => {
  const first = exponential();
  const negativeZero = divideNativeHistogramByScalar(first, -0);
  expect(negativeZero).toMatchObject({
    count: -Infinity, sum: -Infinity, zeroCount: -Infinity,
    positiveCounts: [], negativeCounts: [], counterResetHint: 'unknown',
  });
  expect(await divideNativeHistogramByScalarCooperatively(first, -0, context))
    .toEqual(negativeZero);
  const tiny = exponential({
    count: 1e-310, sum: 1e-310, zeroCount: 0,
    negativeCounts: [0], positiveCounts: [1e-310, 0],
  });
  const divided = divideNativeHistogramByScalar(tiny, 1e-310);
  expect(divided).toMatchObject({
    count: 1, sum: 1, zeroCount: 0, positiveCounts: [1, 0],
  });
  const cooperative = await divideNativeHistogramByScalarCooperatively(
    tiny, 1e-310, context,
  );
  expect(cooperative).toEqual(divided);
  const infinite = divideNativeHistogramByScalar(first, -Infinity);
  expect(infinite?.counterResetHint).toBe('gauge');
  expect(infinite?.count).toBe(-0);
  expect(await divideNativeHistogramByScalarCooperatively(
    first, -Infinity, context,
  )).toEqual(infinite);
});

test('keeps custom histograms valid when scaling by nonfinite scalars',
  async () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'latency' }]);
    const sample = createNativeHistogramSample({
      labels, timestamp: 1_000, histogram: custom([1, 2], [1, 2, 3]),
    });
    const engine = new PromQLQueryEngine({
      selectInstant: () => [sample], selectRange: () => [],
      selectSeries: () => [], labelNames: () => [], labelValues: () => [],
    });
    for (const query of [
      'latency * NaN', 'NaN * latency', 'latency / NaN', 'latency * Inf',
    ]) {
      const result = engine.evaluate(query, 1_000);
      expect(result).toMatchObject({
        kind: 'vector', samples: [{ kind: 'histogram', histogram: {
          schema: -53, zeroCount: 0, customValues: [1, 2],
        } }],
      });
      expect(await engine.evaluateAsync(query, 1_000)).toEqual(result);
    }
  });
