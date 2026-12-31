import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { parsePromQL } from '../src/promql/parser.js';
import type {
  AggregateExpression, SelectorExpression,
} from '../src/promql/ast.js';
import type {
  CachedRangeSelector, CachedRangeSelectorSeries, PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLRangeCachePreparationService,
} from '../src/promql/engine/engine-range-cache-preparation.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'metric' }, { name: 'job', value: 'api' },
]);

function series(values: readonly number[], start = 1_000) {
  return {
    labels,
    samples: values.map((value, index) =>
      createSample({ labels, value, timestamp: start + index * 1_000 })),
    startIndex: 0, endIndex: 0,
  } satisfies CachedRangeSelectorSeries;
}

function fixture(query: string, items: readonly CachedRangeSelectorSeries[]) {
  const expression = parsePromQL(query);
  if (expression.kind !== 'aggregate'
    || expression.expression.kind !== 'call') {
    throw new Error('Expected an aggregate of a function');
  }
  const selector = expression.expression.arguments[0];
  if (selector?.kind !== 'selector') {throw new Error('Expected a selector');}
  const cache = new WeakMap<SelectorExpression, CachedRangeSelector>();
  cache.set(selector, {
    expression: selector, series: items, containsHistograms: false,
  });
  const context = {
    checkTimeout: vi.fn(), rangeEvaluation: {},
  } as unknown as PromQLQueryContext;
  const plan = {
    operator: 'sum', groupIndexes: items.map(() => 0), groups: [{}],
  };
  const service = new PromQLRangeCachePreparationService({
    state: { enableDelayedNameRemoval: true, enableTypeAndUnitLabels: false },
    cachedRateBounds: { createCachedSimpleRangeAggregatePlan: () => plan },
  } as never);
  return { expression, selector, cache, context, service, plan };
}

test('prepares labels for both regression functions', () => {
  for (const query of [
    'sum by (job) (deriv(metric[5m]))',
    'sum by (job) (predict_linear(metric[5m], 5))',
  ]) {
    const { expression, cache, context, service } = fixture(
      query, [series([1, 2])],
    );
    service.createAggregateLabelPlans(expression, context, cache);
    const plan = context.rangeEvaluation?.aggregateLabelPlans?.get(
      expression as AggregateExpression,
    );
    expect(plan?.get(labels)?.labels).toEqual([{ name: 'job', value: 'api' }]);
  }
});

test('uses aligned regression plans and falls back for uneven or overflowing data', () => {
  const query = 'sum by (job) (predict_linear(metric[5m], 5))';
  const first = series([1, 2, 3]);
  const cases = [
    { second: series([4, 5, 6]), aligned: true },
    { second: series([4, 5]), aligned: false },
    { second: series([4, 5, 6], 1_500), aligned: false },
    { second: series([Infinity, 5, 6]), aligned: false },
  ];
  for (const { second, aligned } of cases) {
    const { expression, cache, context, service } = fixture(
      query, [first, second],
    );
    service.createCachedRegressionRangeCalls(expression, context, cache);
    const call = context.rangeEvaluation?.regressionCalls?.get(
      expression.expression,
    );
    expect(call?.predictSeconds).toBe(5);
    expect(call?.alignedAggregate !== undefined).toBe(aligned);
  }
  const huge = series([Number.MAX_VALUE, Number.MAX_VALUE]);
  const { expression, cache, context, service } = fixture(query, [huge, huge]);
  service.createCachedRegressionRangeCalls(expression, context, cache);
  expect(context.rangeEvaluation?.regressionCalls?.get(expression.expression)
    ?.alignedAggregate).toBeUndefined();
});

test('skips regression caching for nonliteral predictions and stale samples', () => {
  const query = 'sum by (job) (predict_linear(metric[5m], 5 + 1))';
  const input = fixture(query, [series([1, 2])]);
  input.service.createCachedRegressionRangeCalls(
    input.expression, input.context, input.cache,
  );
  expect(input.context.rangeEvaluation?.regressionCalls).toBeUndefined();
  const stale = series([1, 2]);
  stale.samples.push(createSample({
    labels, timestamp: 3_000, value: NaN, stale: true,
  }));
  const other = fixture('sum(deriv(metric[5m]))', [stale]);
  other.service.createCachedRegressionRangeCalls(
    other.expression, other.context, other.cache,
  );
  expect(other.context.rangeEvaluation?.regressionCalls).toBeUndefined();
});

test('plans ranges and regression labels inside aggregate parameters', () => {
  const expression = parsePromQL(
    'topk(scalar(sum by(job)(deriv(metric[5m]))), sum_over_time(other[5m]))',
  );
  if (expression.kind !== 'aggregate'
    || expression.parameter?.kind !== 'call') {
    throw new Error('Expected an aggregate with a scalar parameter');
  }
  const nested = expression.parameter.arguments[0];
  if (nested?.kind !== 'aggregate' || nested.expression.kind !== 'call') {
    throw new Error('Expected a nested regression aggregate');
  }
  const context = {
    checkTimeout: vi.fn(), rangeEvaluation: {},
  } as unknown as PromQLQueryContext;
  const service = new PromQLRangeCachePreparationService({
    state: {
      enableDelayedNameRemoval: true, enableTypeAndUnitLabels: false,
      maxSamplesPerQuery: 10,
    },
    cachedRateBounds: {
      rangeSelectorReadRange: () => ({ start: 0, end: 5_000 }),
      createCachedSimpleRangeAggregatePlan: () => ({
        operator: 'sum', groupIndexes: [0], groups: [{}],
      }),
    },
  } as never);
  const storage: Queryable = {
    selectRange: () => [series([1, 2])], selectInstant: () => [],
    selectSeries: () => [], labelNames: () => [], labelValues: () => [],
  };
  const selectors = service.collectRangeSelectors(expression);
  expect(selectors.map(({ name }) => name)).toEqual(['other', 'metric']);
  const cache = service.createCachedRangeSelectors(
    expression, 1_000, 5_000, 1_000, context, storage,
  );
  expect(cache?.get(selectors[1]!)).toBeDefined();
  const labelPlan = context.rangeEvaluation?.aggregateLabelPlans?.get(nested);
  expect(labelPlan?.get(labels)?.labels)
    .toEqual([{ name: 'job', value: 'api' }]);
  const regression = context.rangeEvaluation?.regressionCalls
    ?.get(nested.expression);
  expect(regression?.alignedAggregate).toBeDefined();

  const uncachedContext = {
    checkTimeout: vi.fn(), rangeEvaluation: {},
  } as unknown as PromQLQueryContext;
  service.createAggregateLabelPlans(expression, uncachedContext, new WeakMap());
  const uncachedPlan = uncachedContext.rangeEvaluation?.aggregateLabelPlans
    ?.get(nested);
  expect(uncachedPlan).toBeUndefined();
});

test('falls back when regression windows have too few samples', () => {
  for (const values of [[], [1]]) {
    const { expression, cache, context, service } = fixture(
      'sum(deriv(metric[5m]))', [series(values)],
    );
    service.createCachedRegressionRangeCalls(expression, context, cache);
    expect(context.rangeEvaluation?.regressionCalls?.get(expression.expression)
      ?.alignedAggregate).toBeUndefined();
  }
});

test('plans eligible ranges while preserving uncached fallbacks', () => {
  const expression = parsePromQL(
    '-sum(deriv(metric[5m])) + sum_over_time(other[5m])' +
    ' + sum_over_time(big[5m]) + sum_over_time(skip[5m])' +
    ' + sum_over_time(unsupported[5m]) + last_over_time(nested[5m:1m])',
  );
  const context = {
    checkTimeout: vi.fn(), rangeEvaluation: {},
  } as unknown as PromQLQueryContext;
  const service = new PromQLRangeCachePreparationService({
    state: {
      enableDelayedNameRemoval: false, enableTypeAndUnitLabels: false,
      maxSamplesPerQuery: 3,
    },
    cachedRateBounds: {
      rangeSelectorReadRange: (selector: SelectorExpression) =>
        selector.name === 'unsupported' ? undefined : { start: 0, end: 5_000 },
      createCachedSimpleRangeAggregatePlan: () => ({
        operator: 'sum', groupIndexes: [0], groups: [{}],
      }),
    },
  } as never);
  const selectors = service.collectRangeSelectors(expression);
  expect(selectors.map(({ name }) => name)).toEqual([
    'metric', 'other', 'big', 'skip', 'unsupported',
  ]);
  const native = createNativeHistogramSample({
    labels, timestamp: 1_000,
    histogram: {
      representation: 'float', schema: 0, count: 1, sum: 1,
      zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [1],
      customValues: [],
    },
  });
  const storage: Queryable = {
    selectRange: (matchers) => {
      const name = matchers.find(({ name }) => name === '__name__')?.value;
      const samples = name === 'other' ? [native]
        : series(name === 'big' ? [1, 2, 3, 4] : [1, 2]).samples;
      return [{ labels, samples }];
    },
    selectInstant: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  };
  const cache = service.createCachedRangeSelectors(
    expression, 1_000, 5_000, 1_000, context, storage,
    new Set([selectors[3]!]),
  );
  expect(cache?.get(selectors[0]!)?.series[0]?.samples).toHaveLength(2);
  expect(cache?.get(selectors[1]!)?.containsHistograms).toBe(true);
  for (const selector of selectors.slice(2)) {
    expect(cache?.get(selector)).toBeUndefined();
  }
  expect(context.rangeEvaluation?.regressionCalls?.size).toBe(1);
  expect(context.rangeEvaluation?.aggregateLabelPlans).toBeDefined();
  expect(service.createCachedRangeSelectors(
    parsePromQL('metric'), 0, 1_000, 1_000, context, storage,
  )).toBeUndefined();
});
