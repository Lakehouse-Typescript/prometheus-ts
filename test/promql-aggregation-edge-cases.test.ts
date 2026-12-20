import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type { AggregateExpression } from '../src/promql/ast.js';
import { evaluateAggregate } from '../src/promql/engine/engine-aggregation.js';
import {
  scalar, stringValue, vector,
} from '../src/promql/engine/engine-label-matching.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';

function context(range = false): PromQLQueryContext {
  return {
    start: 1_000, end: range ? 2_000 : 1_000, annotations: new Set(),
    checkTimeout: () => undefined,
  } as unknown as PromQLQueryContext;
}

function sample(instance: string, value: number): Sample {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: 'requests' },
      { name: 'instance', value: instance },
      { name: 'job', value: instance === 'c' ? 'worker' : 'api' },
    ]),
    timestamp: 1_000, value,
  });
}

function expression(operator: string, grouped = false): AggregateExpression {
  return {
    kind: 'aggregate', operator, expression: { kind: 'number', value: 0 },
    ...(grouped ? { grouping: { mode: 'by', labels: ['job'] } } : {}),
  };
}

test('keeps top and bottom selections ordered for instant and range queries', () => {
  const input = vector([
    sample('a', 2), sample('b', 5), sample('c', 3), sample('d', Number.NaN),
  ]);
  const run = (operator: string, grouped: boolean, range: boolean) =>
    evaluateAggregate(
      expression(operator, grouped), input, scalar(2), 1_000, context(range),
    ).samples.map((entry) => entry.value);
  expect(run('topk', false, false)).toEqual([5, 3]);
  expect(run('topk', false, true)).toEqual([5, 3]);
  expect(run('bottomk', false, false)).toEqual([2, 3]);
  expect(run('bottomk', false, true)).toEqual([2, 3]);
  expect(run('topk', true, false)).toEqual([5, 2, 3]);
  expect(run('topk', false, false).length).toBe(2);
  expect(evaluateAggregate(
    expression('topk'), input, scalar(0), 1_000, context(),
  ).samples).toEqual([]);
});

test('preserves input order in large range top and bottom selections', () => {
  const input = vector(Array.from({ length: 20 }, (_, index) =>
    sample(String(index), index)));
  const run = (operator: string, range: boolean) => evaluateAggregate(
    expression(operator), input, scalar(2), 1_000, context(range),
  ).samples.map((entry) => entry.value);
  expect(run('topk', false)).toEqual([19, 18]);
  expect(run('topk', true)).toEqual([18, 19]);
  expect(run('bottomk', false)).toEqual([0, 1]);
  expect(run('bottomk', true)).toEqual([0, 1]);
});

test('selects large top-k vectors for instant and range queries', () => {
  const samples = Array.from({ length: 135_000 }, (_, index) =>
    createSample({
      labels: [{ name: 'instance', value: String(index) }],
      timestamp: 1_000, value: index,
    }));
  const input = vector(samples);
  for (const range of [false, true]) {
    const result = evaluateAggregate(
      expression('topk'), input, scalar(samples.length), 1_000, context(range),
    );
    expect(result.samples).toHaveLength(samples.length);
    expect(result.samples[0]?.value).toBe(range ? 0 : samples.length - 1);
    expect(result.samples.at(-1)?.value).toBe(range ? samples.length - 1 : 0);
  }
}, 120_000);

test('handles grouping, quantiles, values and sampling limits', () => {
  const input = vector([sample('a', 1), sample('b', 3), sample('c', 3)]);
  const run = (operator: string, parameter?: ReturnType<typeof scalar>) =>
    evaluateAggregate(
      expression(operator, true), input, parameter, 1_000, context(),
    ).samples;
  expect(run('count').map((entry) => entry.value)).toEqual([2, 1]);
  expect(run('group').map((entry) => entry.value)).toEqual([1, 1]);
  expect(run('quantile', scalar(0.5)).map((entry) => entry.value))
    .toEqual([2, 3]);
  expect(run('min').map((entry) => entry.value)).toEqual([1, 3]);
  expect(run('max').map((entry) => entry.value)).toEqual([3, 3]);
  expect(run('stdvar').map((entry) => entry.value)).toEqual([1, 0]);
  expect(run('stddev').map((entry) => entry.value)).toEqual([1, 0]);
  expect(evaluateAggregate(
    expression('count_values', true), input, stringValue('value'),
    1_000, context(),
  ).samples.map((entry) => entry.value)).toEqual([1, 1, 1]);
  expect(run('limitk', scalar(1))).toHaveLength(2);
  expect(run('limit_ratio', scalar(1))).toHaveLength(3);
  expect(run('limit_ratio', scalar(-1))).toHaveLength(3);
  expect(run('limit_ratio', scalar(0))).toHaveLength(0);
});

test('reports mixed histogram groups and preserves extreme averages', () => {
  const histogram = createNativeHistogramSample({
    labels: normalizeLabels([{ name: '__name__', value: 'histogram' }]),
    timestamp: 1_000,
    histogram: {
      representation: 'float', schema: 0, count: 1, sum: 1,
      zeroCount: 1, zeroThreshold: 0.1, negativeSpans: [], negativeCounts: [],
      positiveSpans: [], positiveCounts: [], customValues: [],
    },
  });
  const ctx = context();
  const mixed = vector([sample('a', 1), histogram]);
  expect(evaluateAggregate(
    expression('sum'), mixed, undefined, 1_000, ctx,
  ).samples).toEqual([]);
  expect(ctx.annotations.size).toBe(1);
  const floats = vector([sample('a', 1e308), sample('b', 1e308)]);
  expect(evaluateAggregate(
    expression('avg'), floats, undefined, 1_000, context(),
  ).samples[0]?.value).toBe(1e308);
  expect(evaluateAggregate(
    expression('sum'), floats, undefined, 1_000, context(),
  ).samples[0]?.value).toBe(Infinity);
  expect(evaluateAggregate(
    expression('sum'), vector([histogram]), undefined, 1_000, context(),
  ).samples[0]).toMatchObject({ kind: 'histogram' });
});
