import type { Queryable } from '../../storage/interfaces.js';
import type { PromQLQueryEngineOptions, PromQLQueryEvaluationOptions } from './engine-query-context.js';
import type { PromQLRangeResult } from './engine-query-cost.js';
import type {
  PromQLInstantQueryRequest,
  PromQLQueryRequest,
  PromQLQueryRequestResult,
  PromQLRangeQueryRequest,
} from './engine-query-request.js';
import { composePromQLQueryEngine } from './engine-composition.js';
import type { PromQLQueryEngineRuntime } from './engine-runtime.js';
import { createPromQLQueryEngineState } from './engine-constructor.js';
import type { Expression, PromQLValue } from '../ast.js';
import { expressionType, validatePromQLExpression } from '../translate.js';

export class PromQLQueryEngine {
  private readonly runtime: PromQLQueryEngineRuntime;

  constructor(storage: Queryable, options: PromQLQueryEngineOptions = {}) {
    this.runtime = composePromQLQueryEngine(createPromQLQueryEngineState(storage, options));
  }

  get lookbackDeltaMs(): number {return this.runtime.state.lookbackDeltaMs;}

  get maxSamplesPerQuery(): number {return this.runtime.state.maxSamplesPerQuery;}

  get queryTimeoutMs(): number {return this.runtime.state.queryTimeoutMs;}

  get maxConcurrentQueries(): number {return this.runtime.state.maxConcurrentQueries;}

  get enableExperimentalFunctions(): boolean {return this.runtime.state.enableExperimentalFunctions;}

  get enableUnquotedUTF8Names(): boolean {return this.runtime.state.enableUnquotedUTF8Names;}

  get enablePromQLBinopFillModifiers(): boolean {return this.runtime.state.enablePromQLBinopFillModifiers;}

  get enableDelayedNameRemoval(): boolean {return this.runtime.state.enableDelayedNameRemoval;}

  get enableTypeAndUnitLabels(): boolean {return this.runtime.state.enableTypeAndUnitLabels;}

  get enableNativeHistogramsAsClassic(): boolean {return this.runtime.state.enableNativeHistogramsAsClassic;}

  get enableQueryCost(): boolean {return this.runtime.state.enableQueryCost;}

  get enablePerStepStats(): boolean {return this.runtime.state.enablePerStepStats;}

  get enableSearchApi(): boolean {return this.runtime.state.enableSearchApi;}

  get queryMaxSeries(): number {return this.runtime.state.queryMaxSeries;}

  get queryMaxSamplesRead(): number {return this.runtime.state.queryMaxSamplesRead;}

  get queryMaxDurationMs(): number {return this.runtime.state.queryMaxDurationMs;}

  get defaultSubqueryStepMs(): number {return this.runtime.state.defaultSubqueryStepMs;}

  get useStartTimestamps(): boolean {return this.runtime.state.useStartTimestamps;}

  validateQuery(query: string, kind: 'instant' | 'range'): void {
    const expression = this.runtime.queryCost.parseQuery(query);
    validatePromQLExpression(expression, {
      enableExperimentalFunctions: this.enableExperimentalFunctions,
      enableBinopFillModifiers: this.enablePromQLBinopFillModifiers,
    });
    if (kind === 'range') {
      const type = expressionType(expression);
      if (type !== 'vector' && type !== 'scalar') {
        throw new TypeError(
          'A range query requires a scalar or instant vector expression',
        );
      }
    }
  }

  query(request: PromQLInstantQueryRequest): Promise<PromQLQueryRequestResult<PromQLInstantQueryRequest>>;
  query(request: PromQLRangeQueryRequest): Promise<PromQLQueryRequestResult<PromQLRangeQueryRequest>>;
  query(request: PromQLQueryRequest): Promise<PromQLValue | PromQLRangeResult> {
    if (request.kind === 'instant') {
      return this.evaluateAsync(request.query, request.timestampMs, request.options);
    }
    return this.evaluateRangeAsync(request.query, request.startMs, request.endMs, request.stepMs, request.options);
  }

  evaluate(...args: Parameters<PromQLQueryEngineRuntime['queryPreparation']['evaluate']>): ReturnType<PromQLQueryEngineRuntime['queryPreparation']['evaluate']> {
    return this.runtime.queryPreparation.evaluate(...args);
  }

  evaluateAsync(...args: Parameters<PromQLQueryEngineRuntime['queryPreparation']['evaluateAsync']>): ReturnType<PromQLQueryEngineRuntime['queryPreparation']['evaluateAsync']> {
    return this.runtime.queryPreparation.evaluateAsync(...args);
  }

  evaluateRange(...args: Parameters<PromQLQueryEngineRuntime['queryExecution']['evaluateRange']>): ReturnType<PromQLQueryEngineRuntime['queryExecution']['evaluateRange']> {
    return this.runtime.queryExecution.evaluateRange(...args);
  }

  evaluateRangeAsync(...args: Parameters<PromQLQueryEngineRuntime['queryExecution']['evaluateRangeAsync']>): ReturnType<PromQLQueryEngineRuntime['queryExecution']['evaluateRangeAsync']> {
    return this.runtime.queryExecution.evaluateRangeAsync(...args);
  }

  estimateQueryCostAsync(...args: Parameters<PromQLQueryEngineRuntime['queryCost']['estimateQueryCostAsync']>): ReturnType<PromQLQueryEngineRuntime['queryCost']['estimateQueryCostAsync']> {
    return this.runtime.queryCost.estimateQueryCostAsync(...args);
  }

  getQueryCostMetrics(...args: Parameters<PromQLQueryEngineRuntime['options']['getQueryCostMetrics']>): ReturnType<PromQLQueryEngineRuntime['options']['getQueryCostMetrics']> {
    return this.runtime.options.getQueryCostMetrics(...args);
  }

  getQueryPreparationMetrics(...args: Parameters<PromQLQueryEngineRuntime['options']['getQueryPreparationMetrics']>): ReturnType<PromQLQueryEngineRuntime['options']['getQueryPreparationMetrics']> {
    return this.runtime.options.getQueryPreparationMetrics(...args);
  }

  getQueryDurationLimit(...args: Parameters<PromQLQueryEngineRuntime['options']['getQueryDurationLimit']>): ReturnType<PromQLQueryEngineRuntime['options']['getQueryDurationLimit']> {
    return this.runtime.options.getQueryDurationLimit(...args);
  }

  getQueryDurationReason(...args: Parameters<PromQLQueryEngineRuntime['options']['getQueryDurationReason']>): ReturnType<PromQLQueryEngineRuntime['options']['getQueryDurationReason']> {
    return this.runtime.options.getQueryDurationReason(...args);
  }

  recordQueryTimeout(...args: Parameters<PromQLQueryEngineRuntime['options']['recordQueryTimeout']>): ReturnType<PromQLQueryEngineRuntime['options']['recordQueryTimeout']> {
    return this.runtime.options.recordQueryTimeout(...args);
  }
}

export type { PromQLQueryEvaluationOptions };
export type { Expression };
