import type { PromQLRangeStepEvaluationContext } from './engine-runtime.js';
import type { CallExpression, Expression, PromQLValue } from '../ast.js';
import type { PromQLQueryContext, CachedRateRangeCall } from './engine-query-cost.js';

const cachedRateCallSyncEligibility = new WeakMap<object, boolean>();

function canEvaluateCachedRateCallsSynchronously(
  cachedRateCalls: ReadonlyMap<CallExpression, CachedRateRangeCall>,
): boolean {
  const cached = cachedRateCallSyncEligibility.get(cachedRateCalls);
  if (cached !== undefined) {return cached;}
  let seriesCount = 0;
  let eligible = true;
  for (const cachedRateCall of cachedRateCalls.values()) {
    seriesCount += cachedRateCall.series.length;
    if (seriesCount > 4_096) {eligible = false; break;}
    for (const series of cachedRateCall.series) {
      if (series.resetIndexes.length > 1_024) {eligible = false; break;}
    }
    if (!eligible) {break;}
  }
  eligible &&= seriesCount > 0;
  cachedRateCallSyncEligibility.set(cachedRateCalls, eligible);
  return eligible;
}

export class PromQLRangeStepEvaluationService {
  constructor(private readonly runtime: PromQLRangeStepEvaluationContext) {}

  evaluateRangeStep(
    expression: Expression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    return this.evaluateRangeStepForExecution(expression, timestamp, context, false) as PromQLValue;
  }

  evaluateRangeStepCooperatively(
    expression: Expression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue | Promise<PromQLValue> {
    return this.evaluateRangeStepForExecution(expression, timestamp, context, true);
  }

  private evaluateRangeStepForExecution(
    expression: Expression,
    timestamp: number,
    context: PromQLQueryContext,
    cooperative: boolean,
  ): PromQLValue | Promise<PromQLValue> {
    const cachedRateCall = context.rangeEvaluation?.rateCall;
    if (cachedRateCall?.aggregate) {
      if (cooperative && cachedRateCall.series.length > 4_096) {
        return this.runtime.cachedRateCalls.evaluateCachedRateRangeCooperatively(cachedRateCall, timestamp, context);
      }
      return this.runtime.cachedRateCalls.evaluateCachedRateRange(cachedRateCall, timestamp, context);
    }

    const simpleRangeCall = context.rangeEvaluation?.simpleRangeCall;
    if (simpleRangeCall && (simpleRangeCall.aggregate
      || (expression.kind === 'call' && expression === simpleRangeCall.expression))) {
      if (cooperative) {
        const cached = context.rangeEvaluation?.rangeSelectors?.get(simpleRangeCall.selector);
        if (!cached || cached.series.length > 4_096) {
          return this.runtime.cachedRateCache.evaluateCachedSimpleRangeFunctionCooperatively(
            simpleRangeCall.name,
            simpleRangeCall.selector,
            timestamp,
            context,
            simpleRangeCall.aggregate,
          ).then((value) => value ?? this.runtime.metricNameFinalization.evaluateExpressionAsync(expression, timestamp, context));
        }
      }
      const value = this.runtime.cachedRateCache.evaluateCachedSimpleRangeFunction(
        simpleRangeCall.name,
        simpleRangeCall.selector,
        timestamp,
        context,
        simpleRangeCall.aggregate,
      );
      if (value !== undefined) {return value;}
    }

    const cachedRateCalls = context.rangeEvaluation?.rateCalls;
    if (cooperative && cachedRateCalls && canEvaluateCachedRateCallsSynchronously(cachedRateCalls)) {
      context.checkTimeout();
      const value = this.evaluateRangeStepForExecution(expression, timestamp, context, false) as PromQLValue;
      context.checkTimeout();
      return value;
    }
    return cooperative
      ? this.runtime.metricNameFinalization.evaluateExpressionAsync(expression, timestamp, context)
      : this.runtime.metricNameFinalization.evaluateExpression(expression, timestamp, context);
  }
}
