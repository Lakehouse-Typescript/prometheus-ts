import type { PromQLRangeCachePreparationContext } from './engine-runtime.js';
import type { AggregateExpression, CallExpression, Expression, SelectorExpression } from '../ast.js';
import type { Queryable } from '../../storage/interfaces.js';
import { labelsFingerprint } from '../../model/index.js';
import { isNativeHistogramSample, type FloatSample } from '../../model/sample.js';
import { isCacheableSimpleRangeAggregate } from './engine-cached-rate-range-bounds-utils.js';
import { aggregateLabels } from './engine-statistics.js';
import { removeMetricName } from './engine-label-matching.js';
import type {
  PromQLQueryContext,
  CachedRangeSelectorSeries,
  CachedRangeSelector,
  CachedAggregateLabelPlan,
  CachedRegressionRangeCall,
  CachedRegressionAlignedAggregatePlan,
} from './engine-query-cost.js';

function createAlignedRegressionAggregatePlan(
  series: readonly CachedRangeSelectorSeries[],
  groupIndexes: readonly number[],
  groupCount: number,
  context: PromQLQueryContext,
): CachedRegressionAlignedAggregatePlan | undefined {
  const referenceSamples = series[0]?.samples as readonly FloatSample[] | undefined;
  if (!referenceSamples || referenceSamples.length < 2 || groupIndexes.length !== series.length) {return undefined;}
  const sampleCount = referenceSamples.length;
  const cells = groupCount * sampleCount;
  if (!Number.isSafeInteger(cells) || cells > 262_144) {return undefined;}
  const groupValues = Array.from({ length: groupCount }, () => new Float64Array(sampleCount));
  const corrections = Array.from({ length: groupCount }, () => new Float64Array(sampleCount));
  const seriesCounts = new Array<number>(groupCount).fill(0);
  let processed = 0;
  for (let seriesIndex = 0; seriesIndex < series.length; seriesIndex += 1) {
    const groupIndex = groupIndexes[seriesIndex]!;
    const samples = series[seriesIndex]!.samples as readonly FloatSample[];
    if (groupIndex < 0 || groupIndex >= groupCount || samples.length !== sampleCount) {return undefined;}
    seriesCounts[groupIndex] = seriesCounts[groupIndex]! + 1;
    for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
      if ((processed & 0xfff) === 0) {context.checkTimeout();}
      processed += 1;
      const sample = samples[sampleIndex]!;
      if (isNativeHistogramSample(sample) || !Number.isFinite(sample.value)
        || sample.timestamp !== referenceSamples[sampleIndex]!.timestamp) {return undefined;}
      const sum = groupValues[groupIndex]!;
      const correction = corrections[groupIndex]!;
      const previous = sum[sampleIndex]!;
      const next = previous + sample.value;
      if (next === Infinity || next === -Infinity) {
        sum[sampleIndex] = next;
        correction[sampleIndex] = 0;
      } else if (Math.abs(previous) >= Math.abs(sample.value)) {
        correction[sampleIndex] = correction[sampleIndex]! + (previous - next) + sample.value;
        sum[sampleIndex] = next;
      } else {
        correction[sampleIndex] = correction[sampleIndex]! + (sample.value - next) + previous;
        sum[sampleIndex] = next;
      }
    }
  }
  for (let groupIndex = 0; groupIndex < groupCount; groupIndex += 1) {
    const sum = groupValues[groupIndex]!;
    const correction = corrections[groupIndex]!;
    for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
      sum[sampleIndex] = sum[sampleIndex]! + correction[sampleIndex]!;
      if (!Number.isFinite(sum[sampleIndex]!)) {return undefined;}
    }
  }
  return { referenceSamples, groupValues, seriesCounts, windowStartIndex: 0, windowEndIndex: 0 };
}

export class PromQLRangeCachePreparationService {
  constructor(private readonly runtime: PromQLRangeCachePreparationContext) {}

  collectRangeSelectors(expression: Expression): readonly SelectorExpression[] {
      const selectors: SelectorExpression[] = [];
      const visit = (node: Expression): void => {
        switch (node.kind) {
          case 'selector':
            if (node.rangeMs !== undefined) {selectors.push(node);}
            return;
          case 'subquery':
            return;
          case 'unary':
            visit(node.expression);
            return;
          case 'binary':
            visit(node.left);
            visit(node.right);
            return;
          case 'aggregate':
            visit(node.expression);
            if (node.parameter) {visit(node.parameter);}
            return;
          case 'call':
            for (const argument of node.arguments) {visit(argument);}
            return;
          case 'number':
          case 'string':
            return;
        }
      };
      visit(expression);
      return selectors;
    }

  createAggregateLabelPlans(
    expression: Expression,
    context: PromQLQueryContext,
    cachedSelectors: WeakMap<SelectorExpression, CachedRangeSelector>,
  ): void {
    const plans = new WeakMap<AggregateExpression, CachedAggregateLabelPlan>();
    const visit = (node: Expression): void => {
      switch (node.kind) {
        case 'aggregate': {
          const labelPlan = this.createAggregateLabelPlan(node, cachedSelectors);
          if (labelPlan) {plans.set(node, labelPlan);}
          visit(node.expression);
          if (node.parameter) {visit(node.parameter);}
          return;
        }
        case 'unary':
          visit(node.expression);
          return;
        case 'binary':
          visit(node.left);
          visit(node.right);
          return;
        case 'call':
          for (const argument of node.arguments) {visit(argument);}
          return;
        case 'subquery':
        case 'selector':
        case 'number':
        case 'string':
          return;
      }
    };
    visit(expression);
    if (plans) {context.rangeEvaluation!.aggregateLabelPlans = plans;}
  }

  createAggregateLabelPlan(
      node: AggregateExpression,
      cachedSelectors: WeakMap<SelectorExpression, CachedRangeSelector>,
    ): CachedAggregateLabelPlan | undefined {
      if (node.expression.kind !== 'call'
        || (node.expression.name !== 'deriv' && node.expression.name !== 'predict_linear')
        || node.expression.arguments.length !== 1) {return undefined;}
      const selector = node.expression.arguments[0];
      if (selector?.kind !== 'selector' || selector.rangeMs === undefined || selector.rangeModifier !== undefined) {
        return undefined;
      }
      const cached = cachedSelectors.get(selector);
      if (!cached) {return undefined;}
      const labelPlan: CachedAggregateLabelPlan = new WeakMap();
      for (const item of cached.series) {
        const inputLabels = this.runtime.state.enableDelayedNameRemoval
          ? item.labels
          : removeMetricName(item.labels, this.runtime.state.enableTypeAndUnitLabels);
        const labels = aggregateLabels(inputLabels, node.grouping, this.runtime.state.enableTypeAndUnitLabels);
        labelPlan.set(inputLabels, { labels, key: labelsFingerprint(labels) });
      }
      return labelPlan;
    }

  createCachedRegressionRangeCalls(
    expression: Expression,
    context: PromQLQueryContext,
    cachedSelectors: WeakMap<SelectorExpression, CachedRangeSelector>,
  ): void {
    const calls = new Map<CallExpression, CachedRegressionRangeCall>();
    const addCall = (call: CallExpression, aggregate?: AggregateExpression): void => {
      if ((call.name !== 'deriv' && call.name !== 'predict_linear')
        || call.arguments.length !== (call.name === 'deriv' ? 1 : 2)) {return;}
      const selector = call.arguments[0];
      if (selector?.kind !== 'selector' || selector.rangeMs === undefined || selector.rangeModifier !== undefined) {return;}
      const predictSeconds = call.name === 'predict_linear' && call.arguments[1]?.kind === 'number'
        ? call.arguments[1].value
        : undefined;
      if (call.name === 'predict_linear' && predictSeconds === undefined) {return;}
      const cached = cachedSelectors.get(selector);
      if (!cached || cached.containsHistograms
        || cached.series.some((item) => item.samples.some((sample) => sample.stale || isNativeHistogramSample(sample)))) {return;}
      const aggregatePlan = isCacheableSimpleRangeAggregate(aggregate)
        ? this.runtime.cachedRateBounds.createCachedSimpleRangeAggregatePlan(aggregate, cached.series, context)
        : undefined;
      const alignedAggregate = aggregatePlan?.operator === 'sum'
        ? createAlignedRegressionAggregatePlan(cached.series, aggregatePlan.groupIndexes, aggregatePlan.groups.length, context)
        : undefined;
      calls.set(call, {
        expression: call,
        selector,
        name: call.name,
        rangeMs: selector.rangeMs,
        ...(predictSeconds === undefined ? {} : { predictSeconds }),
        series: cached.series,
        ...(aggregatePlan === undefined ? {} : { aggregate: aggregatePlan }),
        ...(alignedAggregate === undefined ? {} : { alignedAggregate }),
      });
    };
    const visit = (node: Expression, directAggregate?: AggregateExpression): void => {
      switch (node.kind) {
        case 'aggregate':
          visit(node.expression, node);
          if (node.parameter) {visit(node.parameter);}
          return;
        case 'unary':
          visit(node.expression);
          return;
        case 'binary':
          visit(node.left);
          visit(node.right);
          return;
        case 'call':
          addCall(node, directAggregate?.expression === node ? directAggregate : undefined);
          for (const argument of node.arguments) {visit(argument);}
          return;
        case 'subquery':
        case 'selector':
        case 'number':
        case 'string':
          return;
      }
    };
    visit(expression);
    if (calls.size > 0) {context.rangeEvaluation!.regressionCalls = calls;}
  }

  createCachedRangeSelectors(
      expression: Expression,
      start: number,
      end: number,
      step: number,
      context: PromQLQueryContext,
      storage: Queryable,
      skipSelectors?: ReadonlySet<SelectorExpression>,
    ): WeakMap<SelectorExpression, CachedRangeSelector> | undefined {
      const selectors = this.collectRangeSelectors(expression).filter((selector) => !skipSelectors?.has(selector));
      if (selectors.length === 0) {return undefined;}
      const evaluationEnd = start + Math.floor((end - start) / step) * step;
      const cache = new WeakMap<SelectorExpression, CachedRangeSelector>();
      for (const selector of selectors) {
        context.checkTimeout();
        const range = this.runtime.cachedRateBounds.rangeSelectorReadRange(selector, start, evaluationEnd, context);
        if (!range) {continue;}
        const selected = storage.selectRange(selector.matchers, range, context);
        const series: CachedRangeSelectorSeries[] = [];
        let sampleCount = 0;
        let containsHistograms = false;
        for (const item of selected) {
          sampleCount += item.samples.length;
          if (sampleCount > this.runtime.state.maxSamplesPerQuery) {break;}
          containsHistograms ||= item.samples.some(isNativeHistogramSample);
          series.push({ labels: item.labels, samples: item.samples, startIndex: 0, endIndex: 0 });
        }
        if (sampleCount <= this.runtime.state.maxSamplesPerQuery) {
          cache.set(selector, {
            expression: selector,
            series,
            containsHistograms,
            totalSamples: sampleCount,
          });
        }
      }
      this.createAggregateLabelPlans(expression, context, cache);
      this.createCachedRegressionRangeCalls(expression, context, cache);
      context.checkTimeout(true);
      return cache;
    }
}
