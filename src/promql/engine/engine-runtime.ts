import type { PromQLCachedRangeSelectorWindowService } from './engine-cached-range-selector-window.js';
import type { PromQLCachedRangeAggregateService } from './engine-cached-range-aggregates.js';
import type { PromQLCachedRegressionRangeService } from './engine-cached-regression-range.js';
import type { PromQLCachedRateBoundsService } from './engine-cached-rate-range-bounds.js';
import type { PromQLCooperativeCallHandlerA } from './engine-call-cooperative-handlers-a.js';
import type { PromQLCooperativeCallHandlerB } from './engine-call-cooperative-handlers-b.js';
import type { PromQLCooperativeCallHandlerC } from './engine-call-cooperative-handlers-c.js';
import type { PromQLCallEvaluationService } from './engine-call-evaluator.js';
import type {
  PromQLQueryOptionsService,
  PromQLQueryEngineState,
} from './engine-constructor.js';
import type {
  PromQLCachedRangeFunctionStepsService,
} from './engine-cached-range-function-steps.js';
import type { PromQLCachedRateCacheService } from './engine-create-cached-rate-range-cache.js';
import type { PromQLCachedRateCallService } from './engine-create-cached-rate-range-call.js';
import type { PromQLCachedRateHelperService } from './engine-create-cached-rate-range-helper.js';
import type { PromQLQueryCostService } from './engine-estimate-query-cost-async.js';
import type { PromQLBinaryEvaluationService } from './engine-evaluate-binary.js';
import type { PromQLCooperativeCallEvaluationService } from './engine-evaluate-call-cooperatively.js';
import type { PromQLInfoFunctionService } from './engine-evaluate-info.js';
import type { PromQLCooperativeRangeFunctionService } from './engine-evaluate-range-function-cooperatively.js';
import type { PromQLRangeFunctionService } from './engine-evaluate-range-function-steps.js';
import type { PromQLRangeEvaluationService } from './engine-evaluate-range-with-storage.js';
import type { PromQLCooperativeSelectorService } from './engine-evaluate-selector-cooperatively.js';
import type { PromQLSubqueryService } from './engine-evaluate-subquery.js';
import type {
  PromQLCooperativeVectorBinaryService,
} from './engine-cooperative-vector-binary.js';
import type { PromQLQueryExecutionService } from './engine-evaluate-with-storage.js';
import type { PromQLMetricNameFinalizationService } from './engine-finalize-metric-names.js';
import type { PromQLHistogramQuantileService } from './engine-histogram-quantile.js';
import type { PromQLQueryPreparationService } from './engine-prepare-queryable.js';
import type { PromQLRangeStepEvaluationService } from './engine-range-step-evaluation.js';
import type { PromQLRangeCachePreparationService } from './engine-range-cache-preparation.js';

export interface PromQLQueryEngineRuntime {
  state: PromQLQueryEngineState;
  cachedRangeAggregate: PromQLCachedRangeAggregateService;
  cachedRegressionRange: PromQLCachedRegressionRangeService;
  cachedRangeSelectorWindow: PromQLCachedRangeSelectorWindowService;
  cachedRateBounds: PromQLCachedRateBoundsService;
  cooperativeCallHandlerA: PromQLCooperativeCallHandlerA;
  cooperativeCallHandlerB: PromQLCooperativeCallHandlerB;
  cooperativeCallHandlerC: PromQLCooperativeCallHandlerC;
  callEvaluation: PromQLCallEvaluationService;
  options: PromQLQueryOptionsService;
  cachedRangeFunctionSteps: PromQLCachedRangeFunctionStepsService;
  cachedRateCache: PromQLCachedRateCacheService;
  cachedRateCalls: PromQLCachedRateCallService;
  cachedRateHelpers: PromQLCachedRateHelperService;
  queryCost: PromQLQueryCostService;
  binaryEvaluation: PromQLBinaryEvaluationService;
  cooperativeCallEvaluation: PromQLCooperativeCallEvaluationService;
  infoFunction: PromQLInfoFunctionService;
  cooperativeRangeFunction: PromQLCooperativeRangeFunctionService;
  rangeFunction: PromQLRangeFunctionService;
  rangeEvaluation: PromQLRangeEvaluationService;
  cooperativeSelector: PromQLCooperativeSelectorService;
  subqueries: PromQLSubqueryService;
  cooperativeVectorBinary: PromQLCooperativeVectorBinaryService;
  queryExecution: PromQLQueryExecutionService;
  metricNameFinalization: PromQLMetricNameFinalizationService;
  histogramQuantile: PromQLHistogramQuantileService;
  queryPreparation: PromQLQueryPreparationService;
  rangeStepEvaluation: PromQLRangeStepEvaluationService;
  rangeCachePreparation: PromQLRangeCachePreparationService;
}

export type PromQLCachedRangeAggregateContext = Pick<
  PromQLQueryEngineRuntime,
  'state' | 'subqueries'
>;
export type PromQLCachedRangeSelectorWindowContext = Pick<
  PromQLQueryEngineRuntime,
  'cachedRateBounds' | 'rangeCachePreparation' | 'state' | 'subqueries'
>;
export type PromQLCachedRateBoundsContext = Pick<
  PromQLQueryEngineRuntime,
  'state' | 'subqueries'
>;
export type PromQLCachedRegressionRangeContext = Pick<
  PromQLQueryEngineRuntime,
  'cachedRateBounds' | 'state' | 'subqueries'
>;
export type PromQLCooperativeCallHandlerAContext = Pick<
  PromQLQueryEngineRuntime,
  | 'cachedRangeSelectorWindow'
  | 'histogramQuantile'
  | 'infoFunction'
  | 'metricNameFinalization'
  | 'state'
>;
export type PromQLCooperativeCallHandlerBContext = Pick<
  PromQLQueryEngineRuntime,
  | 'cooperativeCallHandlerA'
  | 'histogramQuantile'
  | 'metricNameFinalization'
  | 'state'
>;
export type PromQLCooperativeCallHandlerCContext = Pick<
  PromQLQueryEngineRuntime,
  | 'cachedRangeSelectorWindow'
  | 'cachedRateCache'
  | 'cooperativeCallHandlerA'
  | 'infoFunction'
  | 'metricNameFinalization'
  | 'state'
  | 'subqueries'
>;
export type PromQLCallEvaluationContext = Pick<
  PromQLQueryEngineRuntime,
  | 'cachedRangeSelectorWindow'
  | 'cachedRateCache'
  | 'cachedRateCalls'
  | 'histogramQuantile'
  | 'infoFunction'
  | 'metricNameFinalization'
  | 'state'
  | 'subqueries'
>;
export type PromQLQueryOptionsContext = Pick<PromQLQueryEngineRuntime, 'state'>;
export type PromQLCachedRangeFunctionStepsContext = Pick<
  PromQLQueryEngineRuntime,
  | 'cachedRangeAggregate'
  | 'cachedRateBounds'
  | 'cachedRegressionRange'
  | 'state'
  | 'subqueries'
>;
export type PromQLCachedRateCacheContext = Pick<
  PromQLQueryEngineRuntime,
  | 'cachedRangeFunctionSteps'
  | 'cachedRateBounds'
  | 'cachedRegressionRange'
  | 'queryExecution'
>;
export type PromQLCachedRateCallContext = Pick<
  PromQLQueryEngineRuntime,
  'cachedRangeAggregate' | 'cachedRateHelpers' | 'state' | 'subqueries'
>;
export type PromQLCachedRateHelperContext = Pick<
  PromQLQueryEngineRuntime,
  'state'
>;
export type PromQLQueryCostContext = Pick<
  PromQLQueryEngineRuntime,
  'options' | 'queryPreparation' | 'state'
>;
export type PromQLBinaryEvaluationContext = Pick<
  PromQLQueryEngineRuntime,
  'cooperativeVectorBinary' | 'state'
>;
export type PromQLCooperativeCallEvaluationContext = Pick<
  PromQLQueryEngineRuntime,
  | 'cachedRangeSelectorWindow'
  | 'cachedRateBounds'
  | 'cachedRateCache'
  | 'cachedRateCalls'
  | 'callEvaluation'
  | 'cooperativeCallHandlerA'
  | 'cooperativeCallHandlerB'
  | 'cooperativeCallHandlerC'
  | 'cooperativeRangeFunction'
  | 'infoFunction'
  | 'metricNameFinalization'
  | 'state'
  | 'subqueries'
>;
export type PromQLInfoFunctionContext = Pick<
  PromQLQueryEngineRuntime,
  'metricNameFinalization' | 'rangeFunction' | 'state' | 'subqueries'
>;
export type PromQLCooperativeRangeFunctionContext = Pick<
  PromQLQueryEngineRuntime,
  'rangeFunction'
>;
export type PromQLRangeFunctionContext = Pick<
  PromQLQueryEngineRuntime,
  'state'
>;
export type PromQLRangeEvaluationContext = Pick<
  PromQLQueryEngineRuntime,
  | 'cachedRangeSelectorWindow'
  | 'cachedRateBounds'
  | 'cachedRateCache'
  | 'cachedRateCalls'
  | 'cachedRegressionRange'
  | 'histogramQuantile'
  | 'options'
  | 'queryCost'
  | 'rangeCachePreparation'
  | 'rangeStepEvaluation'
  | 'state'
  | 'subqueries'
>;
export type PromQLCooperativeSelectorContext = Pick<
  PromQLQueryEngineRuntime,
  | 'binaryEvaluation'
  | 'cachedRangeSelectorWindow'
  | 'cooperativeVectorBinary'
  | 'state'
  | 'subqueries'
>;
export type PromQLSubqueryContext = Pick<
  PromQLQueryEngineRuntime,
  'cachedRangeSelectorWindow' | 'metricNameFinalization' | 'state'
>;
export type PromQLCooperativeVectorBinaryContext = Pick<
  PromQLQueryEngineRuntime,
  'state'
>;
export type PromQLQueryExecutionContext = Pick<
  PromQLQueryEngineRuntime,
  | 'metricNameFinalization'
  | 'options'
  | 'queryCost'
  | 'queryPreparation'
  | 'rangeEvaluation'
  | 'state'
  | 'subqueries'
>;
export type PromQLMetricNameFinalizationContext = Pick<
  PromQLQueryEngineRuntime,
  | 'binaryEvaluation'
  | 'callEvaluation'
  | 'cooperativeCallEvaluation'
  | 'cooperativeSelector'
  | 'state'
  | 'subqueries'
>;
export type PromQLQueryPreparationContext = Pick<
  PromQLQueryEngineRuntime,
  'options' | 'queryCost' | 'queryExecution' | 'state'
>;
export type PromQLRangeCachePreparationContext = Pick<
  PromQLQueryEngineRuntime,
  'cachedRateBounds' | 'state'
>;
export type PromQLRangeStepEvaluationContext = Pick<
  PromQLQueryEngineRuntime,
  'cachedRateCache' | 'cachedRateCalls' | 'metricNameFinalization'
>;
