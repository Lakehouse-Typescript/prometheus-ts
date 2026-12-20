import { expect, test, vi } from 'vitest';
import type { CallExpression, SelectorExpression } from '../src/promql/ast.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import {
  PromQLRangeStepEvaluationService,
} from '../src/promql/engine/engine-range-step-evaluation.js';

const selector: SelectorExpression = {
  kind: 'selector', name: 'requests', matchers: [], offsetMs: 0, rangeMs: 1_000,
};
const expression: CallExpression = {
  kind: 'call', name: 'rate', arguments: [selector],
};
const scalar = { kind: 'scalar', value: 1 } as const;
const vector = { kind: 'vector', samples: [] } as const;

function fixture(rangeEvaluation: object) {
  const runtime = {
    cachedRateCalls: {
      evaluateCachedRateRange: vi.fn(() => vector),
      evaluateCachedRateRangeCooperatively: vi.fn(async () => vector),
    },
    cachedRateCache: {
      evaluateCachedSimpleRangeFunction: vi.fn(() => vector),
      evaluateCachedSimpleRangeFunctionCooperatively: vi.fn(async () => vector),
    },
    metricNameFinalization: {
      evaluateExpression: vi.fn(() => scalar),
      evaluateExpressionAsync: vi.fn(async () => scalar),
    },
  };
  const context = {
    rangeEvaluation, checkTimeout: vi.fn(),
  } as unknown as PromQLQueryContext;
  return {
    runtime, context,
    service: new PromQLRangeStepEvaluationService(runtime as never),
  };
}

test('dispatches cached aggregate rates according to the work size', async () => {
  for (const size of [1, 4_097]) {
    const rateCall = { aggregate: {}, series: Array(size).fill({}) };
    const { runtime, context, service } = fixture({ rateCall });
    expect(service.evaluateRangeStep(expression, 0, context)).toBe(vector);
    expect(runtime.cachedRateCalls.evaluateCachedRateRange)
      .toHaveBeenCalledOnce();
    expect(await service.evaluateRangeStepCooperatively(expression, 0, context))
      .toBe(vector);
    const cooperative = size > 4_096;
    expect(runtime.cachedRateCalls.evaluateCachedRateRangeCooperatively)
      .toHaveBeenCalledTimes(Number(cooperative));
    expect(runtime.cachedRateCalls.evaluateCachedRateRange)
      .toHaveBeenCalledTimes(cooperative ? 1 : 2);
  }
});

test('falls back when a cooperative simple range cache cannot answer', async () => {
  const simpleRangeCall = { expression, selector, name: 'sum_over_time' };
  const { runtime, context, service } = fixture({ simpleRangeCall });
  runtime.cachedRateCache.evaluateCachedSimpleRangeFunctionCooperatively
    .mockResolvedValueOnce(undefined as never);
  expect(await service.evaluateRangeStepCooperatively(expression, 0, context))
    .toBe(scalar);
  expect(runtime.metricNameFinalization.evaluateExpressionAsync)
    .toHaveBeenCalled();
  expect(service.evaluateRangeStep(expression, 0, context)).toBe(vector);
  runtime.cachedRateCache.evaluateCachedSimpleRangeFunction.mockReturnValueOnce(
    undefined as never,
  );
  expect(service.evaluateRangeStep(expression, 0, context)).toBe(scalar);
});

test('uses synchronous evaluation only for small eligible rate caches', async () => {
  for (const [size, resets, eligible] of [
    [0, 0, false], [1, 0, true], [1, 1_025, false], [4_097, 0, false],
  ] as const) {
    const series = Array.from({ length: size }, () => ({
      resetIndexes: Array(resets).fill(0),
    }));
    const rateCalls = new Map([[expression, { series }]]);
    const { runtime, context, service } = fixture({ rateCalls });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const value = await service.evaluateRangeStepCooperatively(
        expression, 0, context,
      );
      expect(value).toBe(scalar);
    }
    expect(runtime.metricNameFinalization.evaluateExpression)
      .toHaveBeenCalledTimes(eligible ? 2 : 0);
    expect(runtime.metricNameFinalization.evaluateExpressionAsync)
      .toHaveBeenCalledTimes(eligible ? 0 : 2);
  }
});
