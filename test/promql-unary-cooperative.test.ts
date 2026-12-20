import { setImmediate as scheduleImmediate } from 'node:timers';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { Expression, PromQLVector } from '../src/promql/ast.js';
import {
  evaluatePromQLExpression,
  type PromQLExpressionEvaluationOperations,
} from '../src/promql/engine/engine-expression-evaluator.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';

const expression: Expression = {
  kind: 'unary', operator: '-',
  expression: { kind: 'selector', matchers: [], offsetMs: 0 },
};

function operations(): PromQLExpressionEvaluationOperations {
  const samples = Array.from({ length: 1_025 }, (_, index) => createSample({
    labels: normalizeLabels([{ name: 'instance', value: String(index) }]),
    timestamp: 1_000, value: index + 1,
  }));
  const vector: PromQLVector = { kind: 'vector', samples };
  const unexpected = (): never => {throw new Error('Unexpected expression');};
  return {
    cooperative: true, enableDelayedNameRemoval: false,
    enableTypeAndUnitLabels: false, enablePromQLBinopFillModifiers: false,
    enableExperimentalFunctions: false, evaluateSelector: () => vector,
    evaluateSubquery: unexpected, evaluateCall: unexpected,
    evaluateBinary: unexpected, evaluateAggregate: unexpected,
  };
}

test('evaluates large unary vectors cooperatively', async () => {
  let yielded = false;
  scheduleImmediate(() => {yielded = true;});
  const context = { checkTimeout: () => undefined } as PromQLQueryContext;
  const result = await evaluatePromQLExpression(
    expression, 1_000, context, operations(),
  );
  expect(yielded).toBe(true);
  expect(result.kind).toBe('vector');
  if (result.kind !== 'vector') {throw new Error('Expected a vector');}
  expect(result.samples).toHaveLength(1_025);
  expect(result.samples[0]).toMatchObject({ value: -1 });
  expect(result.samples.at(-1)).toMatchObject({ value: -1_025 });
});

test('checks cancellation after yielding during unary evaluation', async () => {
  const controller = new AbortController();
  const error = new Error('query cancelled');
  scheduleImmediate(() => controller.abort(error));
  const context = {
    checkTimeout: () => {if (controller.signal.aborted) {throw error;}},
  } as PromQLQueryContext;
  await expect(evaluatePromQLExpression(
    expression, 1_000, context, operations(),
  )).rejects.toBe(error);
});
