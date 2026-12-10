import type { Expression, PromQLValue } from '../ast.js';
import type { PromQLQueryEvaluationOptions } from './engine-query-context.js';
import type { PromQLRangeResult } from './engine-query-cost.js';

export type PromQLInstantQueryRequest = Readonly<{
  kind: 'instant';
  query: string | Expression;
  timestampMs?: number;
  options?: PromQLQueryEvaluationOptions;
}>;

export type PromQLRangeQueryRequest = Readonly<{
  kind: 'range';
  query: string | Expression;
  startMs: number;
  endMs: number;
  stepMs: number;
  options?: PromQLQueryEvaluationOptions;
}>;

export type PromQLQueryRequest = PromQLInstantQueryRequest | PromQLRangeQueryRequest;

export type PromQLQueryRequestResult<Request extends PromQLQueryRequest> =
  Request extends PromQLInstantQueryRequest ? PromQLValue : PromQLRangeResult;
