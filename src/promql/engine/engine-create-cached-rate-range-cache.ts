import type { PromQLCachedRateCacheContext } from './engine-runtime.js';
import type { CallExpression, Expression, PromQLVector, SelectorExpression } from '../ast.js';
import type { Queryable } from '../../storage/interfaces.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type PromQLQueryContext, type CachedRateRangeCall, type CachedRateRangeSeries, type CachedRegressionRangeCall, type CachedSimpleRangeAggregatePlan, type CachedSimpleRangeFunctionName } from './engine-query-cost.js';
import {
  createAlignedRateWindow,
} from './engine-cached-rate-range-bounds-utils.js';

export class PromQLCachedRateCacheService {
  constructor(private readonly runtime: PromQLCachedRateCacheContext) {}

evaluateCachedSimpleRangeFunction(
    name: CachedSimpleRangeFunctionName,
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
    aggregate?: CachedSimpleRangeAggregatePlan,
  ): PromQLVector | undefined {
    const steps = this.runtime.cachedRangeFunctionSteps.evaluateCachedSimpleRangeFunctionSteps(name, selector, timestamp, context, aggregate);
    let step = steps.next();
    while (!step.done) {
      context.checkTimeout();
      step = steps.next();
    }
    return step.value;
  }

evaluateCachedRegressionRangeFunction(
  cache: CachedRegressionRangeCall,
  timestamp: number,
  context: PromQLQueryContext,
): PromQLVector {
  const steps = this.runtime.cachedRegressionRange.evaluateCachedRegressionRangeSteps(cache, timestamp, context);
  let step = steps.next();
  while (!step.done) {
    context.checkTimeout();
    step = steps.next();
  }
  return step.value;
}

async evaluateCachedRegressionRangeFunctionCooperatively(
  cache: CachedRegressionRangeCall,
  timestamp: number,
  context: PromQLQueryContext,
): Promise<PromQLVector> {
  const steps = this.runtime.cachedRegressionRange.evaluateCachedRegressionRangeSteps(cache, timestamp, context);
  let step = steps.next();
  while (!step.done) {
    context.checkTimeout();
    await yieldToEventLoop();
    step = steps.next();
  }
  return step.value;
}

async evaluateCachedSimpleRangeFunctionCooperatively(
    name: CachedSimpleRangeFunctionName,
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
    aggregate?: CachedSimpleRangeAggregatePlan,
  ): Promise<PromQLVector | undefined> {
    const steps = this.runtime.cachedRangeFunctionSteps.evaluateCachedSimpleRangeFunctionSteps(name, selector, timestamp, context, aggregate);
    let step = steps.next();
    while (!step.done) {
      context.checkTimeout();
      await yieldToEventLoop();
      step = steps.next();
    }
    return step.value;
  }

createCachedRateRangeCalls(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    storage: Queryable,
  ): ReadonlyMap<CallExpression, CachedRateRangeCall> | undefined {
    const calls = this.runtime.queryExecution.cacheableRangeRateCalls(expression);
    if (calls.length === 0) {return undefined;}
    const evaluationEnd = start + Math.floor((end - start) / step) * step;
    const cached = new Map<CallExpression, CachedRateRangeCall>();
    for (const call of calls) {
      const bounds = this.runtime.cachedRateBounds.cachedRateRangeBounds(call, start, evaluationEnd, context);
      if (!bounds) {continue;}
      const selected = storage.selectRange(bounds.selector.matchers, bounds.selectRange, context);
      const series: CachedRateRangeSeries[] = [];
      let supported = true;
      for (let index = 0; index < selected.length; index += 1) {
        if (index > 0 && index % 128 === 0) {context.checkTimeout();}
        const item = selected[index]!;
        const state = this.runtime.cachedRateBounds.createCachedRateRangeSeries(item.labels, item.samples, context);
        if (!state) {supported = false; break;}
        series.push(state);
      }
      if (!supported) {continue;}
      const aggregate = this.runtime.cachedRateBounds.createCachedRateAggregatePlan(expression, call, series);
      const alignedWindow = expression !== call && !aggregate?.aligned
        && (end - start) / step >= 8
        ? createAlignedRateWindow(series, context.checkTimeout) : undefined;
      cached.set(call, {
        expression: call,
        name: call.name as CachedRateRangeCall['name'],
        selector: bounds.selector,
        rangeMs: bounds.rangeMs,
        series,
        ...(aggregate === undefined ? {} : { aggregate }),
        ...(alignedWindow === undefined ? {} : { alignedWindow }),
      });
    }
    context.checkTimeout(true);
    return cached.size === 0 ? undefined : cached;
  }

async createCachedRateRangeCallsCooperatively(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    storage: Queryable,
  ): Promise<ReadonlyMap<CallExpression, CachedRateRangeCall> | undefined> {
    const calls = this.runtime.queryExecution.cacheableRangeRateCalls(expression);
    if (calls.length === 0) {return undefined;}
    const evaluationEnd = start + Math.floor((end - start) / step) * step;
    const cached = new Map<CallExpression, CachedRateRangeCall>();
    for (const call of calls) {
      const bounds = this.runtime.cachedRateBounds.cachedRateRangeBounds(call, start, evaluationEnd, context);
      if (!bounds) {continue;}
      const series: CachedRateRangeSeries[] = [];
      let supported = true;
      if (storage.iterateRawRange) {
        let processedSeries = 0;
        for await (const item of storage.iterateRawRange(bounds.selector.matchers, bounds.selectRange, context)) {
          context.checkTimeout();
          const state = await this.runtime.cachedRateBounds.createCachedRateRangeSeriesCooperatively(item.labels, item.samples, context);
          if (state === undefined) {supported = false; break;}
          if (state !== null) {series.push(state);}
          processedSeries += 1;
        if (processedSeries % 4_096 === 0) {
            await yieldToEventLoop();
            context.checkTimeout();
          }
        }
      } else {
        const selected = storage.selectRange(bounds.selector.matchers, bounds.selectRange, context);
        for (let index = 0; index < selected.length; index += 1) {
          if (index > 0 && index % 128 === 0) {
            context.checkTimeout();
            await yieldToEventLoop();
            context.checkTimeout();
          }
          const item = selected[index]!;
          const state = await this.runtime.cachedRateBounds.createCachedRateRangeSeriesCooperatively(item.labels, item.samples, context);
          if (state === undefined) {supported = false; break;}
          if (state !== null) {series.push(state);}
        }
      }
      if (!supported) {continue;}
      const aggregate = this.runtime.cachedRateBounds.createCachedRateAggregatePlan(expression, call, series);
      const alignedWindow = expression !== call && !aggregate?.aligned
        && (end - start) / step >= 8
        ? createAlignedRateWindow(series, context.checkTimeout) : undefined;
      cached.set(call, {
        expression: call,
        name: call.name as CachedRateRangeCall['name'],
        selector: bounds.selector,
        rangeMs: bounds.rangeMs,
        series,
        ...(aggregate === undefined ? {} : { aggregate }),
        ...(alignedWindow === undefined ? {} : { alignedWindow }),
      });
    }
    context.checkTimeout(true);
    return cached.size === 0 ? undefined : cached;
  }


}
