import { describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type FloatSample } from '../src/model/sample.js';
import type { AggregateExpression } from '../src/promql/ast.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  TopKIndexSelector,
  addCompensatedVarianceSample,
  aggregateLabels,
  compensatedMeanValue,
  compensatedPopulationVariance,
  compensatedSumValue,
  compareQuantileValues,
  createCompensatedMean,
  histogramCountAsNumber,
  incrementCompensatedMean,
  incrementCompensatedSum,
  linearRegression,
  linearRegressionCooperatively,
  mean,
  meanCooperatively,
  newCompensatedVariance,
  populationVarianceCompensated,
  populationVarianceCompensatedCooperatively,
  quantile,
  quantileCooperatively,
  quantileFromSortedValues,
  quantileInPlace,
  quantileSelectInPlace,
  samePromQLFloatValue,
  selectTopKIndices,
  stableSortCooperatively,
  yieldPromQLHistogramWork,
} from '../src/promql/engine/engine-statistics.js';

function fakeContext(checkTimeout = vi.fn()): PromQLQueryContext {
  return { checkTimeout } as unknown as PromQLQueryContext;
}

function sample(timestamp: number, value: number): FloatSample {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: 'metric' }]),
    timestamp,
    value,
  });
}

describe('PromQL statistics helpers', () => {
  test('groups labels and caches results only for immutable label sets', () => {
    const labels = Object.freeze([
      Object.freeze({ name: '__name__', value: 'requests_total' }),
      Object.freeze({ name: 'job', value: 'api' }),
      Object.freeze({ name: 'instance', value: 'one' }),
      Object.freeze({ name: '__type__', value: 'counter' }),
      Object.freeze({ name: '__unit__', value: 'requests' }),
    ]);
    const grouping: AggregateExpression['grouping'] = {
      mode: 'by',
      labels: ['job'],
    };
    const grouped = aggregateLabels(labels, grouping);
    expect(grouped).toEqual([{ name: 'job', value: 'api' }]);
    expect(aggregateLabels(labels, grouping)).toBe(grouped);
    expect(
      aggregateLabels(labels, { mode: 'without', labels: ['job'] }, true),
    ).toEqual([{ name: 'instance', value: 'one' }]);
    expect(aggregateLabels(labels, undefined)).toEqual([]);

    const mutableLabels = [{ name: 'job', value: 'api' }];
    const mutableGrouping = { mode: 'by' as const, labels: ['job'] };
    const first = aggregateLabels(mutableLabels, mutableGrouping);
    mutableGrouping.labels.push('instance');
    expect(aggregateLabels(mutableLabels, mutableGrouping)).not.toBe(first);
    expect(aggregateLabels(mutableLabels, mutableGrouping)).toEqual(first);
    mutableGrouping.labels.splice(0, mutableGrouping.labels.length, 'job');
    const sameLengthGrouping = aggregateLabels(labels, mutableGrouping);
    mutableGrouping.labels[0] = 'instance';
    expect(aggregateLabels(labels, mutableGrouping)).not.toBe(
      sameLengthGrouping,
    );
  });

  test('shares single-label groups across series and validates duplicate labels', () => {
    const grouping = { mode: 'by' as const, labels: ['region'] };
    const region = Object.freeze({ name: 'region', value: 'west' });
    const first = normalizeLabels([region, { name: 'id', value: '1' }]);
    const second = normalizeLabels([region, { name: 'id', value: '2' }]);
    expect(aggregateLabels(first, grouping)).toBe(
      aggregateLabels(second, grouping),
    );
    expect(aggregateLabels(Object.freeze([]), grouping)).toEqual([]);
    expect(() => aggregateLabels(Object.freeze([region, region]), grouping))
      .toThrow(/Duplicate/);
    grouping.labels[0] = 'id';
    expect(aggregateLabels(second, grouping)).toEqual([
      { name: 'id', value: '2' },
    ]);
  });

  test('keeps compensated sums and means stable through overflow', () => {
    const sum = { value: 1e308, correction: 5 };
    incrementCompensatedSum(sum, 1e308);
    expect(sum).toEqual({ value: Infinity, correction: 0 });
    expect(compensatedSumValue(sum)).toBe(Infinity);

    const finiteSum = { value: 1e16, correction: 0 };
    incrementCompensatedSum(finiteSum, 1);
    expect(compensatedSumValue(finiteSum)).toBe(1e16 + 1);

    const compensatedMean = createCompensatedMean(1e308);
    incrementCompensatedMean(compensatedMean, 1e308, 2);
    incrementCompensatedMean(compensatedMean, 1e308, 3);
    expect(compensatedMean.incrementalMean).toBe(true);
    expect(compensatedMeanValue(compensatedMean, 3)).toBe(1e308);
    expect(mean([])).toBeNaN();
    expect(mean([5])).toBe(5);
    expect(mean([1e308, 1e308, 1e308]) / 1e308).toBeCloseTo(1);
  });

  test('runs cooperative means, regression, and variance at yield boundaries', async () => {
    const meanChecks = vi.fn();
    const values = new Array<number>(1_025).fill(1e308);
    expect(
      (await meanCooperatively(values, fakeContext(meanChecks))) / 1e308,
    ).toBeCloseTo(1);
    expect(meanChecks).toHaveBeenCalledTimes(2);
    expect(await meanCooperatively([], fakeContext())).toBeNaN();
    expect(await meanCooperatively([1, 2, 3], fakeContext())).toBe(2);

    const constant = [sample(0, 4), sample(1_000, 4)];
    expect(linearRegression(constant, 2_000)).toMatchObject({
      slope: 0,
      intercept: 4,
    });
    expect(
      Number.isNaN(
        linearRegression(
          [sample(0, Number.NaN), sample(1_000, Number.NaN)],
          1_000,
        ).slope,
      ),
    ).toBe(true);
    expect(
      linearRegression([sample(0, 0), sample(1_000, 4)], 2_000),
    ).toMatchObject({ slope: 4, intercept: 8 });

    const regressionChecks = vi.fn();
    const regressionSamples = Array.from({ length: 1_025 }, (_, index) =>
      sample(index * 1_000, index),
    );
    expect(await linearRegressionCooperatively(
      regressionSamples, 1_024_000, fakeContext(regressionChecks),
    )).toMatchObject({ slope: 1, intercept: 1_024 });
    expect(regressionChecks).toHaveBeenCalledTimes(4);
    expect(await linearRegressionCooperatively(constant, 2_000, fakeContext()))
      .toMatchObject({ slope: 0, intercept: 4 });
    expect(Number.isNaN((await linearRegressionCooperatively(
      [sample(0, Number.NaN), sample(1_000, Number.NaN)], 1_000, fakeContext(),
    )).slope)).toBe(true);

    const variance = newCompensatedVariance();
    addCompensatedVarianceSample(variance, 1);
    addCompensatedVarianceSample(variance, 3);
    expect(compensatedPopulationVariance(variance)).toBe(1);
    expect(populationVarianceCompensated([])).toBeNaN();
    expect(populationVarianceCompensated([1, 3])).toBe(1);
    expect(populationVarianceCompensated([1e308, -1e308])).toBe(-Infinity);

    const varianceChecks = vi.fn();
    expect(await populationVarianceCompensatedCooperatively(
      new Array<number>(1_024).fill(2), fakeContext(varianceChecks),
    )).toBe(0);
    expect(varianceChecks).toHaveBeenCalledTimes(2);
  });

  test('orders top-k ties and special values deterministically', () => {
    const values = [
      sample(0, 5),
      sample(1, 2),
      sample(2, Number.NaN),
      sample(3, 5),
    ];
    expect(selectTopKIndices(values, 0, 1)).toEqual([]);
    expect(selectTopKIndices([], 2, 1)).toEqual([]);
    expect(selectTopKIndices(values, 8, 1)).toEqual([1, 0, 3, 2]);

    const selector = new TopKIndexSelector(values, 2, -1);
    values.forEach((_, index) => selector.add(index));
    expect(selector.selectedIndices()).toEqual([0, 3]);
    const emptySelector = new TopKIndexSelector(values, 0, 1);
    emptySelector.add(0);
    expect(emptySelector.selectedIndices()).toEqual([]);

    const sameInfinity = [
      sample(0, Infinity),
      sample(1, Infinity),
      sample(2, -Infinity),
    ];
    expect(selectTopKIndices(sameInfinity, 2, 0)).toEqual([0, 1]);
    expect(selectTopKIndices(values, 2, Number.NaN)).toEqual([0, 1]);
    const nanSelector = new TopKIndexSelector(
      [sample(0, Number.NaN), sample(1, 1)],
      2,
      1,
    );
    nanSelector.add(0);
    nanSelector.add(1);
    expect(nanSelector.selectedIndices()).toEqual([1, 0]);
    const heapSelector = new TopKIndexSelector(
      [5, 4, 3, 2, 1].map((value, index) => sample(index, value)), 2, -1,
    );
    [0, 1, 2, 3, 4].forEach((index) => heapSelector.add(index));
    expect(heapSelector.selectedIndices()).toEqual([0, 1]);
  });

  test('handles quantile boundaries, signed zero, and cooperative sorts', async () => {
    expect(quantile(Number.NaN, [1])).toBeNaN();
    expect(quantile(0.5, [])).toBeNaN();
    expect(quantile(-1, [1])).toBe(-Infinity);
    expect(quantile(2, [1])).toBe(Infinity);
    expect(quantile(0.5, [2])).toBe(2);
    expect(quantile(0.5, [1, 3])).toBe(2);
    expect(quantile(0, [-0, -0])).toBe(-0);
    expect(quantile(1, [Number.NaN, 2])).toBe(2);
    expect(compareQuantileValues(Number.NaN, Number.NaN)).toBe(0);
    expect(compareQuantileValues(Number.NaN, 1)).toBe(-1);
    expect(compareQuantileValues(1, Number.NaN)).toBe(1);
    expect(samePromQLFloatValue(Number.NaN, Number.NaN)).toBe(true);

    expect(quantileFromSortedValues(Number.NaN, [1])).toBeNaN();
    expect(quantileFromSortedValues(0.5, [])).toBeNaN();
    expect(quantileFromSortedValues(-1, [1])).toBe(-Infinity);
    expect(quantileFromSortedValues(2, [1])).toBe(Infinity);
    expect(quantileFromSortedValues(0.5, [3])).toBe(3);
    expect(quantileFromSortedValues(0.5, [-0, -0])).toBe(-0);

    expect(quantileInPlace(Number.NaN, [1])).toBeNaN();
    expect(quantileInPlace(0.5, [])).toBeNaN();
    expect(quantileInPlace(-1, [1])).toBe(-Infinity);
    expect(quantileInPlace(2, [1])).toBe(Infinity);
    expect(quantileInPlace(0.5, [3, 1])).toBe(2);

    expect(quantileSelectInPlace(Number.NaN, [1])).toBeNaN();
    expect(quantileSelectInPlace(0.5, [])).toBeNaN();
    expect(quantileSelectInPlace(-1, [1])).toBe(-Infinity);
    expect(quantileSelectInPlace(2, [1])).toBe(Infinity);
    expect(quantileSelectInPlace(0.5, [-0, 0])).toBe(0);
    expect(quantileSelectInPlace(0.5, [0, 0])).toBe(0);
    expect(quantileSelectInPlace(0.5, [4, 1, 3, 2])).toBe(2.5);
    expect(quantileSelectInPlace(0.5, [Number.NaN, 1, 3])).toBe(1);

    const context = fakeContext();
    expect(await quantileCooperatively(Number.NaN, [1], context)).toBeNaN();
    expect(await quantileCooperatively(-1, [1], context)).toBe(-Infinity);
    expect(await quantileCooperatively(2, [1], context)).toBe(Infinity);
    expect(await quantileCooperatively(0.5, [3, 1], context)).toBe(2);
    expect(
      await quantileCooperatively(
        0.5,
        Array.from({ length: 80 }, (_, index) => 79 - index),
        context,
      ),
    ).toBe(39.5);

    const singleton = [1];
    expect(
      await stableSortCooperatively(
        singleton,
        (left, right) => left - right,
        context,
      ),
    ).toEqual([1]);
    const values = Array.from({ length: 2_050 }, (_, index) => 2_049 - index);
    const original = [...values];
    const checks = vi.fn();
    expect(
      await stableSortCooperatively(
        values,
        (left, right) => left - right,
        fakeContext(checks),
      ),
    ).toEqual(Array.from({ length: 2_050 }, (_, index) => index));
    expect(values).toEqual(original);
    expect(checks).toHaveBeenCalled();
    const ascending = Array.from({ length: 2_050 }, (_, index) => index);
    expect(
      await stableSortCooperatively(
        ascending,
        (left, right) => left - right,
        fakeContext(),
      ),
    ).toEqual(ascending);
    const inPlace = [3, 1, 2];
    expect(
      await stableSortCooperatively(
        inPlace,
        (left, right) => left - right,
        context,
        false,
      ),
    ).toBe(inPlace);
    expect(inPlace).toEqual([1, 2, 3]);
    expect(
      await stableSortCooperatively([2, 1], () => Number.NaN, context),
    ).toEqual([2, 1]);
  });

  test('converts histogram counts and yields only at histogram work boundaries', async () => {
    expect(histogramCountAsNumber(4n)).toBe(4);
    expect(histogramCountAsNumber(4)).toBe(4);
    const checkTimeout = vi.fn();
    await yieldPromQLHistogramWork(fakeContext(checkTimeout), 1);
    expect(checkTimeout).not.toHaveBeenCalled();
    await yieldPromQLHistogramWork(fakeContext(checkTimeout), 1_024);
    expect(checkTimeout).toHaveBeenCalledTimes(2);
  });
});
