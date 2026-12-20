import type { PromQLCachedRateBoundsContext } from './engine-runtime.js';
import type { AggregateExpression, CallExpression, Expression, SelectorExpression } from '../ast.js';
import { copySamplesBeforeStale, createAlignedRateAggregatePlan, isCacheableSimpleRangeAggregate } from './engine-cached-rate-range-bounds-utils.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import { isNativeHistogramSample, type FloatSample, type Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { getPromQLFunctionDefinition } from '../functions.js';
import { isCachedSimpleRangeFunctionName, type PromQLQueryContext, type CachedRateRangeSeries, type CachedRateAggregatePlan, type CachedRateAggregateGroup, type CachedSimpleRangeCall, type CachedRangeSelectorSeries, type CachedSimpleRangeAggregatePlan, type CachedSimpleRangeAggregateGroup, type CachedSimpleRangeFunctionName } from './engine-query-cost.js';
import { floatSampleHasCounterReset } from './engine-histogram-counter.js';
import { hasStartTimeOverlap } from './engine-start-time-annotations.js';
import { removeMetricName } from './engine-label-matching.js';
import { aggregateLabels } from './engine-statistics.js';
import { createAlignedSimpleRangeAggregatePlan } from './engine-cached-range-series.js';

export class PromQLCachedRateBoundsService {
  constructor(private readonly runtime: PromQLCachedRateBoundsContext) {}

cachedRateRangeBounds(
    call: CallExpression,
    start: number,
    end: number,
    context: PromQLQueryContext,
  ): Readonly<{
    selector: SelectorExpression;
    rangeMs: number;
    firstRangeEnd: number;
    lastRangeEnd: number;
    selectRange: Readonly<{ start: number; end: number }>;
  }> | undefined {
    const selector = call.arguments[0];
    if (selector?.kind !== 'selector' || selector.rangeMs === undefined || selector.rangeModifier !== undefined) {
      return undefined;
    }
    const rangeMs = selector.rangeMs;
    if (!Number.isSafeInteger(rangeMs) || rangeMs <= 0) {return undefined;}
    const firstRangeEnd = this.runtime.subqueries.resolveAtTimestamp(selector.at, start, context) - selector.offsetMs;
    const lastRangeEnd = this.runtime.subqueries.resolveAtTimestamp(selector.at, end, context) - selector.offsetMs;
    const firstRangeStart = firstRangeEnd - rangeMs;
    const lastRangeStart = lastRangeEnd - rangeMs;
    const selectRange = {
      start: Math.min(firstRangeStart, lastRangeStart),
      end: Math.max(firstRangeEnd, lastRangeEnd),
    };
    if (![firstRangeEnd, lastRangeEnd, selectRange.start, selectRange.end].every(Number.isSafeInteger)) {
      return undefined;
    }
    return { selector, rangeMs, firstRangeEnd, lastRangeEnd, selectRange };
  }

createCachedRateRangeSeries(
    labels: readonly Label[],
    samples: readonly Sample[],
    context: PromQLQueryContext,
  ): CachedRateRangeSeries | undefined {
    const resetIndexes: number[] = [];
    const overlapIndexes: number[] = [];
    const useStartTimestamps = context.useStartTimestamps;
    let previous: FloatSample | undefined;
    let minimumValue = Infinity;
    let maximumIncrease = 0;
    let processed = 0;
    for (let index = 0; index < samples.length; index += 1) {
      if (processed > 0 && processed % 1_024 === 0) {context.checkTimeout();}
      processed += 1;
      const sample = samples[index]!;
      if (isNativeHistogramSample(sample) || !Number.isFinite(sample.value)) {return undefined;}
      if (previous && sample.timestamp <= previous.timestamp) {return undefined;}
      const floatSample = sample as FloatSample;
      if (previous && useStartTimestamps
        && hasStartTimeOverlap(previous, floatSample)) {
        overlapIndexes.push(index);
      }
      minimumValue = Math.min(minimumValue, floatSample.value);
      if (previous) {maximumIncrease = Math.max(maximumIncrease, floatSample.value - previous.value);}
      if (previous && (useStartTimestamps
        ? floatSampleHasCounterReset(previous, floatSample, true)
        : floatSample.value < previous.value)) {
        resetIndexes.push(index);
      }
      previous = floatSample;
    }
    if (samples.length === 0) {return undefined;}
    return {
      labels,
      outputLabels: this.runtime.state.enableDelayedNameRemoval
        ? labels
        : removeMetricName(labels, this.runtime.state.enableTypeAndUnitLabels),
      samples: samples as readonly FloatSample[],
      resetIndexes,
      overlapIndexes,
      startIndex: 0,
      endIndex: 0,
      resetStartIndex: 0,
      resetEndIndex: 0,
      highestReadEndIndex: 0,
      metricNameAnnotated: false,
      groupedRateSafe: !useStartTimestamps && resetIndexes.length === 0 && minimumValue >= maximumIncrease * 1.1,
    };
  }

async createCachedRateRangeSeriesCooperatively(
    labels: readonly Label[],
    samples: readonly Sample[],
    context: PromQLQueryContext,
  ): Promise<CachedRateRangeSeries | null | undefined> {
    const resetIndexes: number[] = [];
    const overlapIndexes: number[] = [];
    const useStartTimestamps = context.useStartTimestamps;
    let samplesWithoutStale: FloatSample[] | undefined;
    let previous: FloatSample | undefined;
    let minimumValue = Infinity;
    let maximumIncrease = 0;
    let sampleCount = 0;
    for (let index = 0; index < samples.length; index += 1) {
      if (index > 0 && index % 4_096 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const sample = samples[index]!;
      if (sample.stale) {
        if (samplesWithoutStale === undefined) {samplesWithoutStale = await copySamplesBeforeStale(samples, index, context);}
        continue;
      }
      if (isNativeHistogramSample(sample) || !Number.isFinite(sample.value)) {return undefined;}
      if (previous && sample.timestamp <= previous.timestamp) {return undefined;}
      const floatSample = sample as FloatSample;
      minimumValue = Math.min(minimumValue, floatSample.value);
      if (previous) {maximumIncrease = Math.max(maximumIncrease, floatSample.value - previous.value);}
      const sampleIndex = samplesWithoutStale?.length ?? index;
      if (previous && useStartTimestamps
        && hasStartTimeOverlap(previous, floatSample)) {
        overlapIndexes.push(sampleIndex);
      }
      if (previous && (useStartTimestamps
        ? floatSampleHasCounterReset(previous, floatSample, true)
        : floatSample.value < previous.value)) {
        resetIndexes.push(sampleIndex);
      }
      previous = floatSample;
      if (samplesWithoutStale) {samplesWithoutStale.push(floatSample);}
      sampleCount += 1;
    }
    if (sampleCount === 0) {return null;}
    return {
      labels,
      outputLabels: this.runtime.state.enableDelayedNameRemoval
        ? labels
        : removeMetricName(labels, this.runtime.state.enableTypeAndUnitLabels),
      samples: samplesWithoutStale ?? samples as readonly FloatSample[],
      resetIndexes,
      overlapIndexes,
      startIndex: 0,
      endIndex: 0,
      resetStartIndex: 0,
      resetEndIndex: 0,
      highestReadEndIndex: 0,
      metricNameAnnotated: false,
      groupedRateSafe: !useStartTimestamps && resetIndexes.length === 0 && minimumValue >= maximumIncrease * 1.1,
    };
  }

createCachedRateAggregatePlan(
    expression: Expression,
    call: CallExpression,
    series: readonly CachedRateRangeSeries[],
  ): CachedRateAggregatePlan | undefined {
    let aggregate: AggregateExpression | undefined;
    const visit = (node: Expression): void => {
      if (aggregate || node.kind === 'subquery') {return;}
      switch (node.kind) {
        case 'unary':
          visit(node.expression);
          return;
        case 'binary':
          visit(node.left);
          visit(node.right);
          return;
        case 'aggregate':
          if (node.expression === call) {aggregate = node; return;}
          visit(node.expression);
          if (node.parameter) {visit(node.parameter);}
          return;
        case 'call':
          for (const argument of node.arguments) {visit(argument);}
          return;
        case 'selector':
        case 'number':
        case 'string':
          return;
      }
    };
    visit(expression);
    if (!aggregate || aggregate.operator !== 'sum' || aggregate.parameter !== undefined) {return undefined;}
    const groups = new Map<string, Readonly<{ index: number; group: CachedRateAggregateGroup }>>();
    const groupIndexes: number[] = [];
    for (const item of series) {
      const labels = aggregateLabels(item.outputLabels, aggregate.grouping, this.runtime.state.enableTypeAndUnitLabels);
      const key = labelsFingerprint(labels);
      const existing = groups.get(key);
      if (existing) {
        groupIndexes.push(existing.index);
      } else {
        const index = groups.size;
        const group = { labels, sum: { value: 0, correction: 0 }, count: 0, dropName: false };
        groups.set(key, { index, group });
        groupIndexes.push(index);
      }
    }
    const aligned = call.name === 'rate' || call.name === 'increase' || call.name === 'irate'
      ? createAlignedRateAggregatePlan(series, groupIndexes, groups.size)
      : undefined;
    return {
      expression: aggregate,
      groupIndexes,
      groups: [...groups.values()].map(({ group }) => group),
      ...(aligned === undefined ? {} : { aligned }),
    };
  }

createCachedSimpleRangeCall(
    expression: Expression,
    context: PromQLQueryContext,
  ): CachedSimpleRangeCall | undefined {
    const aggregateExpression = expression.kind === 'aggregate' && expression.expression.kind === 'call'
      ? expression
      : undefined;
    let call: CallExpression | undefined;
    if (aggregateExpression) {call = aggregateExpression.expression as CallExpression;}
    else if (expression.kind === 'call') {call = expression;}
    if (!call) {return undefined;}
    const name = call.name;
    if (!isCachedSimpleRangeFunctionName(name) || call.arguments.length !== 1) {return undefined;}
    if (getPromQLFunctionDefinition(name)?.experimental && !this.runtime.state.enableExperimentalFunctions) {return undefined;}
    const selector = call.arguments[0];
    if (selector?.kind !== 'selector' || selector.rangeMs === undefined || selector.rangeModifier !== undefined) {
      return undefined;
    }
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached) {return undefined;}
    if (cached.containsHistograms && name !== 'count_over_time' && name !== 'present_over_time') {
      return undefined;
    }
    const canAggregate = isCacheableSimpleRangeAggregate(aggregateExpression);
    return {
      expression: call,
      selector,
      name,
      ...(canAggregate
        ? { aggregate: this.createCachedSimpleRangeAggregatePlan(aggregateExpression, cached.series, context, name) }
        : {}),
    };
  }

createCachedSimpleRangeAggregatePlan(
    expression: AggregateExpression,
    series: readonly CachedRangeSelectorSeries[],
    context: PromQLQueryContext,
    name?: CachedSimpleRangeFunctionName,
  ): CachedSimpleRangeAggregatePlan {
    const groups = new Map<string, Readonly<{ index: number; group: CachedSimpleRangeAggregateGroup }>>();
    const groupIndexes: number[] = [];
    for (const item of series) {
      const outputLabels = this.runtime.state.enableDelayedNameRemoval
        ? item.labels
        : removeMetricName(item.labels, this.runtime.state.enableTypeAndUnitLabels);
      const labels = aggregateLabels(outputLabels, expression.grouping, this.runtime.state.enableTypeAndUnitLabels);
      const key = labelsFingerprint(labels);
      const existing = groups.get(key);
      if (existing) {
        groupIndexes.push(existing.index);
      } else {
        const index = groups.size;
        const group = { labels, sum: { value: 0, correction: 0 }, count: 0, extreme: Number.NaN, dropName: false };
        groups.set(key, { index, group });
        groupIndexes.push(index);
      }
    }
    const aligned = name === undefined
      ? undefined
      : createAlignedSimpleRangeAggregatePlan(
        name,
        expression.operator as CachedSimpleRangeAggregatePlan['operator'],
        series,
        groupIndexes,
        groups.size,
        context.checkTimeout,
      );
    return {
      operator: expression.operator as CachedSimpleRangeAggregatePlan['operator'],
      groupIndexes,
      groups: [...groups.values()].map(({ group }) => group),
      ...(aligned === undefined ? {} : { aligned }),
    };
  }

rangeSelectorBounds(
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Readonly<{ start: number; end: number; rangeStart: number; rangeEnd: number }> | undefined {
    if (selector.rangeMs === undefined) {return undefined;}
    const rangeEnd = this.runtime.subqueries.resolveAtTimestamp(selector.at, timestamp, context) - selector.offsetMs;
    const rangeStart = rangeEnd - selector.rangeMs;
    const start = rangeStart - (selector.rangeModifier === undefined ? 0 : context.lookbackDeltaMs);
    const end = rangeEnd + (selector.rangeModifier === 'smoothed' ? context.lookbackDeltaMs : 0);
    if (![rangeStart, rangeEnd, start, end].every(Number.isSafeInteger)) {return undefined;}
    return { start, end, rangeStart, rangeEnd };
  }

rangeSelectorReadRange(
    selector: SelectorExpression,
    start: number,
    evaluationEnd: number,
    context: PromQLQueryContext,
  ): Readonly<{ start: number; end: number }> | undefined {
    const first = this.rangeSelectorBounds(selector, start, context);
    const last = this.rangeSelectorBounds(selector, evaluationEnd, context);
    if (!first || !last) {return undefined;}
    return {
      start: Math.min(first.start, last.start),
      end: Math.max(first.end, last.end),
    };
  }
}
