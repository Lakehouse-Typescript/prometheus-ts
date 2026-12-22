import type { Expression } from '../ast.js';
import type { Queryable } from '../../storage/interfaces.js';
import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type {
  PromQLQueryCostTracker,
  PromQLQueryEvaluationOptions,
  PromQLResolvedEvaluationOptions,
} from './engine-query-context.js';
import type { PromQLQueryContext } from './engine-query-cost.js';

export type RangeEvaluationState = Readonly<{
  context: PromQLQueryContext;
  tracker: PromQLQueryCostTracker | undefined;
}>;

export class PromQLRangeCacheSetupService {
  constructor(private readonly runtime: PromQLRangeEvaluationContext) {}

  createRangeEvaluationState(
    start: number,
    end: number,
    step: number,
    options: PromQLQueryEvaluationOptions,
    storage: Queryable,
    resolved: PromQLResolvedEvaluationOptions,
    timeoutReason?: 'timeout' | 'max_duration',
  ): RangeEvaluationState {
    const checkTimeout = this.runtime.queryCost.createTimeoutCheck(
      resolved.timeoutMs,
      timeoutReason ?? resolved.timeoutReason,
      options.signal,
    );
    checkTimeout(true);
    const tracker = this.runtime.options.createCostTracker(resolved, options);
    const queryStorage = tracker
      ? this.runtime.options.trackQueryable(storage, tracker)
      : storage;
    const context: PromQLQueryContext = {
      start,
      end,
      step,
      queryStart: start,
      queryEnd: end,
      checkTimeout,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      storage: queryStorage,
      lookbackDeltaMs: this.runtime.options.resolveLookbackDeltaMs(options),
      useStartTimestamps:
        options.useStartTimestamps ?? this.runtime.state.useStartTimestamps,
      annotations: new Set(),
      ...(options.onAnnotation === undefined
        ? {}
        : { onAnnotation: options.onAnnotation }),
      budget: {
        samples: 0,
        peakSamples: 0,
        subqueryEvaluations: 0,
        subquerySamples: 0,
        resultSamples: 0,
        intermediateSampleLimit: this.runtime.state.maxSamplesPerQuery,
      },
      rangeEvaluation: tracker === undefined ? {} : { costTracker: tracker },
    };
    return { context, tracker };
  }

  attachAggregateRateCall(
    expression: Expression,
    cachedRateCalls: ReadonlyMap<
      import('../ast.js').CallExpression,
      import('./engine-query-cost.js').CachedRateRangeCall
    >,
    context: PromQLQueryContext,
  ): void {
    if (expression.kind !== 'aggregate' || cachedRateCalls.size !== 1) {
      return;
    }
    for (const [call, cachedRateCall] of cachedRateCalls) {
      if (expression.expression === call && cachedRateCall.aggregate) {
        context.rangeEvaluation!.rateCall = cachedRateCall;
      }
    }
  }

  prepareRangeCaches(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    storage: Queryable,
    tracker: PromQLQueryCostTracker | undefined,
  ): void {
    const skipStats = context.histogramStatsSelectors;
    const cachedRateCalls =
      this.runtime.cachedRateCache.createCachedRateRangeCalls(
        expression,
        start,
        end,
        step,
        context,
        storage,
      );
    if (cachedRateCalls) {
      context.rangeEvaluation!.rateCalls = cachedRateCalls;
      this.attachAggregateRateCall(expression, cachedRateCalls, context);
    }
    if (tracker) {
      return;
    }
    const rateSelectors = new Set([
      ...(skipStats ?? []),
      ...[...(cachedRateCalls?.values() ?? [])].map((call) => call.selector),
    ]);
    const cachedRangeSelectors =
      this.runtime.rangeCachePreparation.createCachedRangeSelectors(
        expression,
        start,
        end,
        step,
        context,
        storage,
        rateSelectors,
      );
    if (!cachedRangeSelectors) {
      return;
    }
    context.rangeEvaluation!.rangeSelectors = cachedRangeSelectors;
    const simpleRangeCall =
      this.runtime.cachedRateBounds.createCachedSimpleRangeCall(
        expression,
        context,
      );
    if (simpleRangeCall) {
      context.rangeEvaluation!.simpleRangeCall = simpleRangeCall;
    }
  }

  async prepareRangeCachesCooperatively(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    storage: Queryable,
    tracker: PromQLQueryCostTracker | undefined,
  ): Promise<void> {
    const skipStats = context.histogramStatsSelectors;
    const cachedRateCalls =
      await this.runtime.cachedRateCache
        .createCachedRateRangeCallsCooperatively(
        expression,
        start,
        end,
        step,
        context,
        storage,
      );
    if (cachedRateCalls) {
      context.rangeEvaluation!.rateCalls = cachedRateCalls;
      this.attachAggregateRateCall(expression, cachedRateCalls, context);
    }
    if (tracker) {
      return;
    }
    const rateSelectors = new Set([
      ...(skipStats ?? []),
      ...[...(cachedRateCalls?.values() ?? [])].map((call) => call.selector),
    ]);
    const cachedRangeSelectors =
      await this.runtime.cachedRangeSelectorWindow
        .createCachedRangeSelectorsCooperatively(
        expression,
        start,
        end,
        step,
        context,
        storage,
        rateSelectors,
      );
    if (!cachedRangeSelectors) {
      return;
    }
    context.rangeEvaluation!.rangeSelectors = cachedRangeSelectors;
    const simpleRangeCall =
      this.runtime.cachedRateBounds.createCachedSimpleRangeCall(
        expression,
        context,
      );
    if (simpleRangeCall) {
      context.rangeEvaluation!.simpleRangeCall = simpleRangeCall;
    }
  }
}
