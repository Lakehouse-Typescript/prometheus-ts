import type {
  AggregateExpression,
  CallExpression,
  SelectorExpression,
} from '../ast.js';
import type { Queryable } from '../../storage/interfaces.js';
import {
  formatPrometheusFloat,
  getLabel,
  type Label,
} from '../../model/index.js';
import {
  type FloatSample,
  type Sample,
  type TimeSeries,
} from '../../model/sample.js';
import {
  type PromQLQueryCostTracker,
  type PromQLQueryActualCost,
  type PromQLQueryAnnotation,
} from './engine-query-context.js';
import { type CompensatedSum } from './engine-statistics.js';

export const queryCostHistogramBounds = [
  1, 10, 100, 1_000, 10_000, 100_000, 1_000_000,
] as const;

export type QueryCostHistogram = {
  count: number;
  sum: number;
  buckets: number[];
};

export function newQueryCostHistogram(): QueryCostHistogram {
  return { count: 0, sum: 0, buckets: queryCostHistogramBounds.map(() => 0) };
}

export function observeQueryCostHistogram(
  histogram: QueryCostHistogram,
  value: number,
): void {
  histogram.count += 1;
  histogram.sum += value;
  for (let index = 0; index < queryCostHistogramBounds.length; index += 1) {
    if (value <= queryCostHistogramBounds[index]!) {
      histogram.buckets[index] = histogram.buckets[index]! + 1;
    }
  }
}

export class PromQLQueryCostMetrics {
  private readonly rejectedQueryCounts = {
    max_series: 0,
    max_samples_read: 0,
    max_duration: 0,
  };
  private readonly seriesTouchedHistogram = newQueryCostHistogram();
  private readonly samplesReadHistogram = newQueryCostHistogram();
  private queryableSamplesTotal = 0;
  private samplesReadTotal = 0;

  reject(reason: 'max_series' | 'max_samples_read' | 'max_duration'): void {
    this.rejectedQueryCounts[reason] += 1;
  }

  observe(cost: PromQLQueryActualCost): void {
    observeQueryCostHistogram(this.seriesTouchedHistogram, cost.seriesTouched);
    observeQueryCostHistogram(this.samplesReadHistogram, cost.samplesRead);
  }

  observeQuerySamples(
    totalQueryableSamples: number,
    samplesRead: number,
  ): void {
    this.queryableSamplesTotal += totalQueryableSamples;
    this.samplesReadTotal += samplesRead;
  }

  snapshot(): Readonly<{
    rejected: Readonly<{
      max_series: number;
      max_samples_read: number;
      max_duration: number;
    }>;
    seriesTouched: Readonly<{
      count: number;
      sum: number;
      buckets: readonly number[];
    }>;
    samplesRead: Readonly<{
      count: number;
      sum: number;
      buckets: readonly number[];
    }>;
    querySamples: Readonly<{ total: number; samplesRead: number }>;
  }> {
    return Object.freeze({
      rejected: Object.freeze({ ...this.rejectedQueryCounts }),
      seriesTouched: Object.freeze({
        count: this.seriesTouchedHistogram.count,
        sum: this.seriesTouchedHistogram.sum,
        buckets: Object.freeze([...this.seriesTouchedHistogram.buckets]),
      }),
      samplesRead: Object.freeze({
        count: this.samplesReadHistogram.count,
        sum: this.samplesReadHistogram.sum,
        buckets: Object.freeze([...this.samplesReadHistogram.buckets]),
      }),
      querySamples: Object.freeze({
        total: this.queryableSamplesTotal,
        samplesRead: this.samplesReadTotal,
      }),
    });
  }
}

export type PromQLQueryBudget = {
  samples: number;
  peakSamples: number;
  subqueryEvaluations: number;
  subquerySamples: number;
  resultSamples: number;
  labelCharacters?: number;
  transformedSamples?: number;
  intermediateSampleLimit?: number;
};

export type CachedAggregateLabel = Readonly<{
  labels: readonly Label[];
  key: string;
}>;
export type CachedAggregateLabelPlan = WeakMap<
  readonly Label[],
  CachedAggregateLabel
>;
export type LabelTransformationCache = WeakMap<
  readonly Label[],
  Map<string, readonly Label[] | null>
>;

export type PromQLRangeEvaluationState = {
  rateCall?: CachedRateRangeCall;
  rateCalls?: ReadonlyMap<CallExpression, CachedRateRangeCall>;
  regressionCalls?: ReadonlyMap<CallExpression, CachedRegressionRangeCall>;
  simpleRangeCall?: CachedSimpleRangeCall;
  rangeSelectors?: WeakMap<SelectorExpression, CachedRangeSelector>;
  aggregateLabelPlans?: WeakMap<AggregateExpression, CachedAggregateLabelPlan>;
  labelTransformations?: LabelTransformationCache;
  costTracker?: PromQLQueryCostTracker;
};

export type PromQLQueryContext = Readonly<{
  start: number;
  end: number;
  step: number;
  queryStart: number;
  queryEnd: number;
  checkTimeout: (force?: boolean) => void;
  signal?: AbortSignal;
  storage?: Queryable;
  lookbackDeltaMs: number;
  useStartTimestamps: boolean;
  annotations: Set<string>;
  histogramStatsSelectors?: ReadonlySet<SelectorExpression>;
  onAnnotation?: (annotation: PromQLQueryAnnotation) => void;
  budget: PromQLQueryBudget;
  rangeEvaluation?: PromQLRangeEvaluationState;
}>;

export function labelTransformationCache(
  context: PromQLQueryContext,
): LabelTransformationCache | undefined {
  const rangeEvaluation = context.rangeEvaluation;
  if (!rangeEvaluation) {
    return undefined;
  }
  return (rangeEvaluation.labelTransformations ??= new WeakMap());
}

export type CachedRateRangeSeries = {
  readonly labels: readonly Label[];
  readonly outputLabels: readonly Label[];
  readonly samples: readonly FloatSample[];
  readonly resetIndexes: readonly number[];
  readonly overlapIndexes?: readonly number[];
  startIndex: number;
  endIndex: number;
  resetStartIndex: number;
  resetEndIndex: number;
  highestReadEndIndex: number;
  metricNameAnnotated: boolean;
  groupedRateSafe: boolean;
};

export type CachedRateAlignedWindow = {
  readonly referenceSamples: readonly FloatSample[];
  startIndex: number;
  endIndex: number;
};

export type CachedRateAggregateGroup = {
  readonly labels: readonly Label[];
  sum: CompensatedSum;
  count: number;
  dropName: boolean;
};

export type CachedRateAlignedAggregatePlan = {
  readonly referenceSamples: readonly FloatSample[];
  readonly cumulativeValues: readonly Float64Array[];
  readonly exactIntegerTotals?: boolean;
  readonly safeGroupCounts: readonly number[];
  readonly fallbackSeriesIndexes: readonly number[];
  windowStartIndex: number;
  windowEndIndex: number;
};

export type CachedRateAggregatePlan = {
  readonly expression?: AggregateExpression;
  readonly groupIndexes: readonly number[];
  readonly groups: readonly CachedRateAggregateGroup[];
  readonly aligned?: CachedRateAlignedAggregatePlan;
};

export type CachedSimpleRangeFunctionName =
  | 'count_over_time'
  | 'present_over_time'
  | 'sum_over_time'
  | 'avg_over_time'
  | 'min_over_time'
  | 'max_over_time'
  | 'ts_of_min_over_time'
  | 'ts_of_max_over_time';

export function isCachedSimpleRangeFunctionName(
  name: string,
): name is CachedSimpleRangeFunctionName {
  return (
    name === 'count_over_time' ||
    name === 'present_over_time' ||
    name === 'sum_over_time' ||
    name === 'avg_over_time' ||
    name === 'min_over_time' ||
    name === 'max_over_time' ||
    name === 'ts_of_min_over_time' ||
    name === 'ts_of_max_over_time'
  );
}

export type CachedSimpleRangeCall = {
  readonly expression: CallExpression;
  readonly selector: SelectorExpression;
  readonly name: CachedSimpleRangeFunctionName;
  readonly aggregate?: CachedSimpleRangeAggregatePlan;
};

export type CachedSimpleRangeAggregateGroup = {
  readonly labels: readonly Label[];
  sum: CompensatedSum;
  count: number;
  extreme: number;
  dropName: boolean;
};

export type CachedSimpleRangeAlignedAggregatePlan = {
  readonly referenceSamples: readonly Sample[];
  readonly groupValues: readonly Float64Array[];
  readonly minimumValues: readonly Float64Array[];
  readonly maximumValues: readonly Float64Array[];
  readonly seriesCounts: readonly number[];
  windowStartIndex: number;
  windowEndIndex: number;
};

export type CachedSimpleRangeAggregatePlan = {
  readonly operator: 'sum' | 'min' | 'max';
  readonly groupIndexes: readonly number[];
  readonly groups: readonly CachedSimpleRangeAggregateGroup[];
  readonly aligned?: CachedSimpleRangeAlignedAggregatePlan;
};

export type CachedRateRangeCall = {
  readonly expression: CallExpression;
  readonly name: 'rate' | 'increase' | 'irate' | 'resets';
  readonly selector: SelectorExpression;
  readonly rangeMs: number;
  readonly series: readonly CachedRateRangeSeries[];
  readonly aggregate?: CachedRateAggregatePlan;
  readonly alignedWindow?: CachedRateAlignedWindow;
};

export type CachedRangeSelectorSeries = {
  readonly labels: readonly Label[];
  readonly samples: readonly Sample[];
  startIndex: number;
  endIndex: number;
  changesWindow?: { startIndex: number; endIndex: number; count: number };
  endpointWindow?: {
    startIndex: number; endIndex: number; lastDropIndex: number;
  };
  extremeQueue?: number[];
  extremeQueueHead?: number;
  extremeQueueNextIndex?: number;
  regressionCache?: {
    readonly startIndex: number;
    readonly endIndex: number;
    readonly firstTimestamp: number;
    readonly averageTime: number;
    readonly averageValue: number;
    readonly slope: number;
  };
};

export type CachedRangeSelector = {
  readonly expression: SelectorExpression;
  readonly series: readonly CachedRangeSelectorSeries[];
  readonly containsHistograms: boolean;
};

export type CachedRegressionRangeCall = {
  readonly expression: CallExpression;
  readonly selector: SelectorExpression;
  readonly name: 'deriv' | 'predict_linear';
  readonly rangeMs: number;
  readonly predictSeconds?: number;
  readonly series: readonly CachedRangeSelectorSeries[];
  readonly aggregate?: CachedSimpleRangeAggregatePlan;
  readonly alignedAggregate?: CachedRegressionAlignedAggregatePlan;
};

export type CachedRegressionAlignedAggregatePlan = {
  readonly referenceSamples: readonly FloatSample[];
  readonly groupValues: readonly Float64Array[];
  readonly seriesCounts: readonly number[];
  windowStartIndex: number;
  windowEndIndex: number;
};

export type CachedRangeSelectorCount = {
  readonly labels: readonly Label[];
  readonly count: number;
};

export type PromQLRangeResult = Readonly<{
  start: number;
  end: number;
  step: number;
  series: readonly TimeSeries[];
}>;

export function queryMetricDescription(labels: readonly Label[]): string {
  const metricName = getLabel(labels, '__name__');
  return metricName === undefined
    ? 'a matching series'
    : `metric ${JSON.stringify(metricName)}`;
}

export function addQueryAnnotation(
  context: PromQLQueryContext,
  level: PromQLQueryAnnotation['level'],
  message: string,
): void {
  const key = `${level}\u0000${message}`;
  if (context.annotations.has(key)) {
    return;
  }
  context.annotations.add(key);
  context.onAnnotation?.(Object.freeze({ level, message }));
}

export function annotateCounterRangeMetricName(
  context: PromQLQueryContext,
  name: 'rate' | 'increase',
  labels: readonly Label[],
  typeAndUnitLabels: boolean,
): void {
  const metricName = getLabel(labels, '__name__');
  if (metricName === undefined || metricName.length === 0) {
    return;
  }
  if (typeAndUnitLabels) {
    const metricType = getLabel(labels, '__type__') ?? '';
    if (metricType !== 'counter' && metricType !== 'histogram') {
      addQueryAnnotation(
        context,
        'info',
        'PromQL ' +
          `${name}` +
          ' might not be appropriate for ' +
          `${queryMetricDescription(labels)}` +
          ' because __type__ is ' +
          `${JSON.stringify(metricType)}` +
          '; expected "counter" or "histogram".',
      );
    }
  } else if (
    !['_total', '_sum', '_count', '_bucket'].some((suffix) =>
      metricName.endsWith(suffix),
    )
  ) {
    addQueryAnnotation(
      context,
      'info',
      'PromQL ' +
        `${name}` +
        ' might not be appropriate for ' +
        `${queryMetricDescription(labels)}` +
        ' because its name does not end in ' +
        '_total, _sum, _count, or _bucket.',
    );
  }
}

export function annotateInvalidQuantile(
  context: PromQLQueryContext,
  quantile: number,
  position?: string,
): void {
  if (!Number.isNaN(quantile) && quantile >= 0 && quantile <= 1) {
    return;
  }
  addQueryAnnotation(
    context,
    'warning',
    'PromQL warning: quantile value should be between 0 and ' +
      '1, got ' +
      `${formatPrometheusFloat(quantile)}` + (position ? ` (${position})` : ''),
  );
}

export function annotateMixedRangeSamples(
  context: PromQLQueryContext,
  level: PromQLQueryAnnotation['level'],
  operation: string,
  labels: readonly Label[],
  action: 'omitted' | 'ignored',
): void {
  const metric = queryMetricDescription(labels);
  const message =
    action === 'omitted'
      ? 'PromQL ' +
        `${operation}` +
        ' omitted ' +
        `${metric}` +
        ' because its range contains both float ' +
        'and native histogram samples.'
      : 'PromQL ' +
        `${operation}` +
        ' ignored native histogram samples from ' +
        `${metric}` +
        ' because its range contains both float ' +
        'and native histogram samples; float ' +
        'samples were used.';
  addQueryAnnotation(context, level, message);
}

export function annotateIgnoredHistogram(
  context: PromQLQueryContext,
  operation: string,
  labels: readonly Label[],
): void {
  addQueryAnnotation(
    context,
    'info',
    'PromQL ' +
      `${operation}` +
      ' ignored native histogram samples from ' +
      `${queryMetricDescription(labels)}` +
      '.',
  );
}
