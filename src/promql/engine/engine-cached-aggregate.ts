import type { AggregateExpression, PromQLValue, PromQLVector } from '../ast.js';

const cachedAggregateVectors = new WeakMap<PromQLVector, AggregateExpression>();

export function markCachedAggregateVector(
  vector: PromQLVector,
  expression: AggregateExpression,
): PromQLVector {
  cachedAggregateVectors.set(vector, expression);
  return vector;
}

export function isCachedAggregateVector(
  value: PromQLValue,
  expression: AggregateExpression,
): value is PromQLVector {
  return value.kind === 'vector' && cachedAggregateVectors.get(value) === expression;
}
