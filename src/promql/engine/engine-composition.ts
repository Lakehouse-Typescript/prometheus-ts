import { PromQLCachedRangeSelectorWindowService } from './engine-cached-range-selector-window.js';
import { PromQLCachedRangeAggregateService } from './engine-cached-range-aggregates.js';
import { PromQLCachedRegressionRangeService } from './engine-cached-regression-range.js';
import { PromQLCachedRateBoundsService } from './engine-cached-rate-range-bounds.js';
import { PromQLCooperativeCallHandlerA } from './engine-call-cooperative-handlers-a.js';
import { PromQLCooperativeCallHandlerB } from './engine-call-cooperative-handlers-b.js';
import { PromQLCooperativeCallHandlerC } from './engine-call-cooperative-handlers-c.js';
import { PromQLCallEvaluationService } from './engine-call-evaluator.js';
import { PromQLQueryOptionsService } from './engine-constructor.js';
import {
  PromQLCachedRangeFunctionStepsService,
} from './engine-cached-range-function-steps.js';
import { PromQLCachedRateCacheService } from './engine-create-cached-rate-range-cache.js';
import { PromQLCachedRateCallService } from './engine-create-cached-rate-range-call.js';
import { PromQLCachedRateHelperService } from './engine-create-cached-rate-range-helper.js';
import { PromQLQueryCostService } from './engine-estimate-query-cost-async.js';
import { PromQLBinaryEvaluationService } from './engine-evaluate-binary.js';
import { PromQLCooperativeCallEvaluationService } from './engine-evaluate-call-cooperatively.js';
import { PromQLInfoFunctionService } from './engine-evaluate-info.js';
import { PromQLCooperativeRangeFunctionService } from './engine-evaluate-range-function-cooperatively.js';
import { PromQLRangeFunctionService } from './engine-evaluate-range-function-steps.js';
import { PromQLRangeEvaluationService } from './engine-evaluate-range-with-storage.js';
import { PromQLCooperativeSelectorService } from './engine-evaluate-selector-cooperatively.js';
import { PromQLSubqueryService } from './engine-evaluate-subquery.js';
import {
  PromQLCooperativeVectorBinaryService,
} from './engine-cooperative-vector-binary.js';
import { PromQLQueryExecutionService } from './engine-evaluate-with-storage.js';
import { PromQLMetricNameFinalizationService } from './engine-finalize-metric-names.js';
import { PromQLHistogramQuantileService } from './engine-histogram-quantile.js';
import { PromQLQueryPreparationService } from './engine-prepare-queryable.js';
import { PromQLRangeStepEvaluationService } from './engine-range-step-evaluation.js';
import { PromQLRangeCachePreparationService } from './engine-range-cache-preparation.js';
import type { PromQLQueryEngineRuntime } from './engine-runtime.js';
import type { PromQLQueryEngineState } from './engine-constructor.js';

export function composePromQLQueryEngine(
  state: PromQLQueryEngineState,
): PromQLQueryEngineRuntime {
  const runtime = { state } as PromQLQueryEngineRuntime;
  runtime.cachedRangeAggregate = new PromQLCachedRangeAggregateService(runtime);
  runtime.cachedRegressionRange = new PromQLCachedRegressionRangeService(
    runtime,
  );
  runtime.cachedRangeSelectorWindow =
    new PromQLCachedRangeSelectorWindowService(runtime);
  runtime.cachedRateBounds = new PromQLCachedRateBoundsService(runtime);
  runtime.cooperativeCallHandlerA = new PromQLCooperativeCallHandlerA(runtime);
  runtime.cooperativeCallHandlerB = new PromQLCooperativeCallHandlerB(runtime);
  runtime.cooperativeCallHandlerC = new PromQLCooperativeCallHandlerC(runtime);
  runtime.callEvaluation = new PromQLCallEvaluationService(runtime);
  runtime.options = new PromQLQueryOptionsService(runtime);
  runtime.cachedRangeFunctionSteps = new PromQLCachedRangeFunctionStepsService(
    runtime,
  );
  runtime.cachedRateCache = new PromQLCachedRateCacheService(runtime);
  runtime.cachedRateCalls = new PromQLCachedRateCallService(runtime);
  runtime.cachedRateHelpers = new PromQLCachedRateHelperService(runtime);
  runtime.queryCost = new PromQLQueryCostService(runtime);
  runtime.binaryEvaluation = new PromQLBinaryEvaluationService(runtime);
  runtime.cooperativeCallEvaluation =
    new PromQLCooperativeCallEvaluationService(runtime);
  runtime.infoFunction = new PromQLInfoFunctionService(runtime);
  runtime.cooperativeRangeFunction = new PromQLCooperativeRangeFunctionService(
    runtime,
  );
  runtime.rangeFunction = new PromQLRangeFunctionService(runtime);
  runtime.rangeEvaluation = new PromQLRangeEvaluationService(runtime);
  runtime.cooperativeSelector = new PromQLCooperativeSelectorService(runtime);
  runtime.subqueries = new PromQLSubqueryService(runtime);
  runtime.cooperativeVectorBinary = new PromQLCooperativeVectorBinaryService(
    runtime,
  );
  runtime.queryExecution = new PromQLQueryExecutionService(runtime);
  runtime.metricNameFinalization = new PromQLMetricNameFinalizationService(
    runtime,
  );
  runtime.histogramQuantile = new PromQLHistogramQuantileService();
  runtime.queryPreparation = new PromQLQueryPreparationService(runtime);
  runtime.rangeStepEvaluation = new PromQLRangeStepEvaluationService(runtime);
  runtime.rangeCachePreparation = new PromQLRangeCachePreparationService(
    runtime,
  );
  return runtime;
}
