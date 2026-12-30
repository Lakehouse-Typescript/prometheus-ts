import { describe, expect, test, vi } from 'vitest';
import { createSample } from '../src/model/sample.js';
import {
  calculateSimpleRangeValue,
} from '../src/promql/engine/engine-simple-range-values.js';
import type {
  CachedRangeSelectorSeries,
} from '../src/promql/engine/engine-query-cost.js';

function series(values: readonly number[]): CachedRangeSelectorSeries {
  return {
    labels: [], startIndex: 0, endIndex: values.length,
    samples: values.map((value, timestamp) =>
      createSample({ labels: [], timestamp, value })),
  };
}

function evaluate(
  name: Parameters<typeof calculateSimpleRangeValue>[1],
  values: readonly number[],
  checkTimeout = () => undefined) {
  const runtime = {
    cachedRegressionRange: { cachedRollingExtremeValue: () => undefined },
  };
  return calculateSimpleRangeValue(
    runtime as never, name, series(values), values.length,
    { checkTimeout } as never);
}

describe('simple range values', () => {
  test.each([
    ['count_over_time', [2, 3, 4], 3],
    ['present_over_time', [2], 1],
    ['sum_over_time', [-2], -2],
    ['avg_over_time', [-2], -2],
    ['sum_over_time', [-3, 1, -2], -4],
    ['avg_over_time', [-3, 1, -2], -4 / 3],
    ['min_over_time', [Number.NaN, 3, -2, 1], -2],
    ['max_over_time', [Number.NaN, 3, -2, 1], 3],
    ['min_over_time', [Number.NaN, Number.NaN], Number.NaN],
    ['max_over_time', [-0, 0], 0],
  ] as const)('%s evaluates %j', async (name, values, expected) => {
    expect(await evaluate(name, values)).toBe(expected);
  });

  test('returns rolling results without allocating promises', () => {
    expect(evaluate('count_over_time', [1, 2])).toBe(2);
    expect(evaluate('sum_over_time', [1, 2])).toBe(3);
    expect(evaluate('avg_over_time', [1, 2])).toBe(1.5);
  });

  test('falls back for non-finite values', async () => {
    await expect(evaluate('sum_over_time', [Infinity, -Infinity]))
      .resolves.toBeNaN();
    await expect(evaluate('avg_over_time', [Infinity, 1]))
      .resolves.toBe(Infinity);
    await expect(evaluate('avg_over_time', [Infinity, -Infinity]))
      .resolves.toBeNaN();
  });

  test.each(['sum_over_time', 'avg_over_time'] as const)(
    '%s checks timeouts on long ranges', async (name) => {
    const checkTimeout = vi.fn();
    await evaluate(name, Array.from({ length: 8_193 }, () => -1), checkTimeout);
    expect(checkTimeout).toHaveBeenCalled();
  });
});
