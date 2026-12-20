import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample } from '../src/model/sample.js';
import type { AggregateExpression } from '../src/promql/ast.js';
import type {
  CachedRateRangeSeries,
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  copySamplesBeforeStale,
  createAlignedRateAggregatePlan,
  isCacheableSimpleRangeAggregate,
} from '../src/promql/engine/engine-cached-rate-range-bounds-utils.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests_total' }]);

function sample(timestamp: number, value: number): FloatSample {
  return createSample({ labels, timestamp, value });
}

function series(
  samples: readonly FloatSample[],
  groupedRateSafe = true,
  resetIndexes: readonly number[] = [],
): CachedRateRangeSeries {
  return {
    labels,
    outputLabels: labels,
    samples,
    resetIndexes,
    startIndex: 0,
    endIndex: 0,
    resetStartIndex: 0,
    resetEndIndex: 0,
    highestReadEndIndex: 0,
    metricNameAnnotated: false,
    groupedRateSafe,
  };
}

function aggregate(
  operator: string,
  parameter?: AggregateExpression['parameter'],
): AggregateExpression {
  return {
    kind: 'aggregate',
    operator,
    expression: { kind: 'number', value: 1 },
    ...(parameter === undefined ? {} : { parameter }),
  };
}

describe('cached rate range bounds utilities', () => {
  test('recognizes cacheable aggregate forms', () => {
    expect(isCacheableSimpleRangeAggregate(undefined)).toBe(false);
    expect(isCacheableSimpleRangeAggregate(aggregate('sum'))).toBe(true);
    expect(isCacheableSimpleRangeAggregate(aggregate('min'))).toBe(true);
    expect(isCacheableSimpleRangeAggregate(aggregate('max'))).toBe(true);
    expect(isCacheableSimpleRangeAggregate(aggregate('avg'))).toBe(false);
    expect(
      isCacheableSimpleRangeAggregate(
        aggregate('sum', { kind: 'number', value: 1 }),
      ),
    ).toBe(false);
  });

  test('copies samples before stale markers and checkpoints large copies', async () => {
    const context = { checkTimeout: vi.fn() } as unknown as PromQLQueryContext;
    const samples = Array.from({ length: 4_097 }, (_, index) =>
      sample(index, index),
    );
    expect(await copySamplesBeforeStale(samples, 0, context)).toEqual([]);
    const copied = await copySamplesBeforeStale(
      samples,
      samples.length,
      context,
    );
    expect(copied).toHaveLength(4_097);
    expect(copied[0]).toBe(samples[0]);
    expect(copied.at(-1)).toBe(samples.at(-1));
    expect(context.checkTimeout).toHaveBeenCalledTimes(2);
  });

  test('builds aligned grouped-rate plans with safe and fallback series', () => {
    const firstSafe = [sample(1_000, 1), sample(2_000, 2), sample(3_000, 3)];
    const reference = firstSafe;
    const plan = createAlignedRateAggregatePlan([
      series(firstSafe),
      series([sample(1_000, 2), sample(2_000, 4), sample(3_000, 6)]),
      series(reference, false),
    ], [0, 0, 1], 2);
    expect(plan).toMatchObject({
      referenceSamples: reference,
      safeGroupCounts: [2, 0],
      fallbackSeriesIndexes: [2],
      cumulativeValues: [
        new Float64Array([3, 6, 9]),
        new Float64Array([0, 0, 0]),
      ],
      exactIntegerTotals: true,
      windowStartIndex: 0,
      windowEndIndex: 0,
    });
  });

  test('centers counters before combining fractional changes', () => {
    const constant = [sample(1_000, 1e16), sample(2_000, 1e16)];
    const changing = [sample(1_000, 100), sample(2_000, 100.3)];
    const plan = createAlignedRateAggregatePlan([
      series(constant), series(changing),
    ], [0, 0], 1);
    expect(plan?.cumulativeValues[0]?.[1]).toBeCloseTo(0.3, 12);
  });

  test('rejects unsafe aligned plans before and during accumulation', () => {
    const first = [sample(1_000, 1), sample(2_000, 2)];
    const sameTime = [sample(1_000, 1), sample(2_000, 2)];
    const mismatchedTime = [sample(1_000, 1), sample(2_500, 2)];
    expect(createAlignedRateAggregatePlan([], [], 1)).toBeUndefined();
    expect(createAlignedRateAggregatePlan([series([])], [0], 1))
      .toBeUndefined();
    expect(
      createAlignedRateAggregatePlan([series(first)], [0], 0),
    ).toBeUndefined();
    expect(
      createAlignedRateAggregatePlan([series(first)], [0], 262_145),
    ).toBeUndefined();
    expect(
      createAlignedRateAggregatePlan(
        [series(first), series(first.slice(0, 1))],
        [0, 0],
        1,
      ),
    ).toBeUndefined();
    expect(
      createAlignedRateAggregatePlan(
        [series(first, false, Array(1_025).fill(1))],
        [0],
        1,
      ),
    ).toBeUndefined();
    expect(
      createAlignedRateAggregatePlan([series(first, false)], [0], 1),
    ).toBeUndefined();
    expect(createAlignedRateAggregatePlan([
      series(first), series(first, false), series(first, false),
    ], [0, 0, 0], 1)).toBeUndefined();
    expect(createAlignedRateAggregatePlan([
      series(first), series(mismatchedTime),
    ], [0, 0], 1)).toBeUndefined();
    expect(createAlignedRateAggregatePlan([
      series(first), series(first, false),
    ], [0, 0], 1)).toMatchObject({ fallbackSeriesIndexes: [1] });
    expect(createAlignedRateAggregatePlan([
      series(first), series(sameTime),
    ], [0, 0], 1)).toMatchObject({ safeGroupCounts: [2] });
    const overflowing = [sample(1_000, 0), sample(2_000, 1e308)];
    expect(createAlignedRateAggregatePlan([
      series(overflowing), series(overflowing),
    ], [0, 0], 1)).toBeUndefined();
    expect(createAlignedRateAggregatePlan([
      series(first), series(mismatchedTime, false),
    ], [0, 0], 1)).toBeUndefined();
  });
});
