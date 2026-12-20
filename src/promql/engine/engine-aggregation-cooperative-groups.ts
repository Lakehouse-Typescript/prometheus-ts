import type {
  AggregateExpression,
  PromQLVector,
  PromQLVectorSample,
} from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { labelsFingerprint, type Label } from '../../model/index.js';
import { isNativeHistogramSample } from '../../model/sample.js';
import type { NativeHistogram } from '../../model/histogram.js';
import { aggregateExpressionPosition } from '../expression-position.js';
import {
  annotateHistogramResetCollision,
} from './engine-histogram-reset-hints.js';
import {
  annotateIgnoredHistogram,
  addQueryAnnotation,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import {
  aggregateLabels,
  newCompensatedVariance,
  addCompensatedVarianceSample,
  incrementCompensatedSum,
  compensatedPopulationVariance,
  type CompensatedSum,
  type CompensatedVariance,
} from './engine-statistics.js';
import {
  hasDropMetricNameMarker,
  withDropMetricNameMarker,
} from './engine-query-context.js';
import {
  combineNativeHistogramsCooperatively,
} from './engine-histogram-cooperative.js';
import { vector } from './engine-label-matching.js';

type CooperativeProgress = { processed: number };
type AggregateGroup = {
  labels: readonly Label[];
  dropName: boolean;
  count: number;
  floatCount: number;
  sum: CompensatedSum | undefined;
  incrementalMean: CompensatedSum | undefined;
  useIncrementalMean: boolean;
  extreme: number;
  histograms: NativeHistogram[] | undefined;
  variance: CompensatedVariance | undefined;
};

function yieldIfNeeded(
  progress: CooperativeProgress,
  context: PromQLQueryContext,
): boolean {
  progress.processed += 1;
  if ((progress.processed & 1_023) !== 0) {
    return false;
  }
  context.checkTimeout();
  return (progress.processed & 8_191) === 0;
}

export async function evaluateGroupedAggregateCooperatively(
  expression: AggregateExpression,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
  progress: CooperativeProgress,
): Promise<PromQLVector> {
  const floating =
    expression.operator === 'sum' || expression.operator === 'avg';
  const cachedLabels =
    context.rangeEvaluation?.aggregateLabelPlans?.get(expression);
  const groups = new Map<string, AggregateGroup>();
  for (const sample of samples) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    if (isIgnoredStatisticalHistogram(expression.operator, sample)) {
      annotateIgnoredHistogram(context, expression.operator, sample.labels);
      continue;
    }
    const prepared = cachedLabels?.get(sample.labels);
    const labels =
      prepared?.labels ??
      aggregateLabels(
        sample.labels,
        expression.grouping,
        dropTypeAndUnitLabels,
      );
    const key = prepared?.key ?? labelsFingerprint(labels);
    const group =
      groups.get(key) ?? createAggregateGroup(expression, labels, floating);
    addAggregateSample(group, sample, expression.operator, floating);
    groups.set(key, group);
  }
  return finalizeAggregateGroups(
    groups,
    expression,
    timestamp,
    context,
    floating,
    progress,
  );
}

function isIgnoredStatisticalHistogram(
  operator: string,
  sample: PromQLVectorSample,
): boolean {
  return (
    (operator === 'min' ||
      operator === 'max' ||
      operator === 'stdvar' ||
      operator === 'stddev') &&
    isNativeHistogramSample(sample)
  );
}

function createAggregateGroup(
  expression: AggregateExpression,
  labels: readonly Label[],
  floating: boolean,
): AggregateGroup {
  return {
    labels,
    dropName: false,
    count: 0,
    floatCount: 0,
    sum: floating ? { value: 0, correction: 0 } : undefined,
    incrementalMean: undefined,
    useIncrementalMean: false,
    extreme: Number.NaN,
    histograms: floating ? [] : undefined,
    variance:
      expression.operator === 'stdvar' || expression.operator === 'stddev'
        ? newCompensatedVariance()
        : undefined,
  };
}

function addAggregateSample(
  group: AggregateGroup,
  sample: PromQLVectorSample,
  operator: string,
  floating: boolean,
): void {
  group.count += 1;
  group.dropName ||= hasDropMetricNameMarker(sample);
  if (floating && isNativeHistogramSample(sample)) {
    group.histograms!.push(sample.histogram);
    return;
  }
  if (operator === 'min' || operator === 'max') {
    if (!isNativeHistogramSample(sample)) {
      updateExtreme(group, sample.value, operator);
    }
    return;
  }
  if (operator === 'stdvar' || operator === 'stddev') {
    if (!isNativeHistogramSample(sample)) {
      addCompensatedVarianceSample(group.variance!, sample.value);
    }
    return;
  }
  if (!floating || isNativeHistogramSample(sample)) {return;}
  updateFloatAggregate(group, sample.value, operator);
}

function updateExtreme(
  group: AggregateGroup,
  value: number,
  operator: string,
): void {
  if (Number.isNaN(value)) {
    return;
  }
  if (Number.isNaN(group.extreme)) {
    group.extreme = value;
  } else if (operator === 'min') {
    group.extreme = Math.min(group.extreme, value);
  } else {
    group.extreme = Math.max(group.extreme, value);
  }
}

function updateFloatAggregate(
  group: AggregateGroup,
  value: number,
  operator: string,
): void {
  group.floatCount += 1;
  if (operator === 'sum') {
    incrementCompensatedSum(group.sum!, value);
    return;
  }
  updateIncrementalMean(group, value);
}

function updateIncrementalMean(group: AggregateGroup, value: number): void {
  const count = group.floatCount;
  if (count === 1) {
    group.sum!.value = value;
    group.sum!.correction = 0;
    return;
  }
  if (!group.useIncrementalMean) {
    const sum = group.sum!;
    const previousValue = sum.value;
    const previousCorrection = sum.correction;
    incrementCompensatedSum(sum, value);
    if (sum.value !== Infinity && sum.value !== -Infinity) {return;}
    group.useIncrementalMean = true;
    group.incrementalMean = {
      value: previousValue / (count - 1),
      correction: previousCorrection / (count - 1),
    };
  }
  const mean = group.incrementalMean!;
  const weight = (count - 1) / count;
  mean.value *= weight;
  mean.correction *= weight;
  incrementCompensatedSum(mean, value / count);
}

async function finalizeAggregateGroups(
  groups: Map<string, AggregateGroup>,
  expression: AggregateExpression,
  timestamp: number,
  context: PromQLQueryContext,
  floating: boolean,
  progress: CooperativeProgress,
): Promise<PromQLVector> {
  const results: PromQLVectorSample[] = [];
  for (const group of groups.values()) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const sample = await finalizeAggregateGroup(
      group,
      expression,
      timestamp,
      context,
      floating,
    );
    if (sample) {results.push(sample);}
  }
  return vector(results);
}

async function finalizeAggregateGroup(
  group: AggregateGroup,
  expression: AggregateExpression,
  timestamp: number,
  context: PromQLQueryContext,
  floating: boolean,
): Promise<PromQLVectorSample | undefined> {
  if (floating && group.histograms!.length > 0) {
    return finalizeHistogramAggregateGroup(
      group,
      expression,
      timestamp,
      context,
    );
  }
  return withDropMetricNameMarker({
    labels: group.labels,
    timestamp,
    value: aggregateResultValue(group, expression.operator),
  }, group.dropName);
}

async function finalizeHistogramAggregateGroup(
  group: AggregateGroup,
  expression: AggregateExpression,
  timestamp: number,
  context: PromQLQueryContext,
): Promise<PromQLVectorSample | undefined> {
  if (group.floatCount > 0) {
    addQueryAnnotation(
      context,
      'warning',
      `PromQL ${expression.operator} omitted an aggregation group `
        + 'because it contains both float and native histogram samples.',
    );
    return undefined;
  }
  const combined = await combineNativeHistogramsCooperatively(
    group.histograms!, expression.operator === 'avg', context,
  );
  if (!combined) {
    addQueryAnnotation(
      context,
      'warning',
      `PromQL ${expression.operator} omitted an aggregation group `
        + 'because its native histograms have incompatible bucket layouts.',
    );
    return undefined;
  }
  annotateHistogramResetCollision(
    group.histograms!, context, aggregateExpressionPosition(expression),
  );
  return withDropMetricNameMarker(
    {
      kind: 'histogram' as const,
      labels: group.labels,
      timestamp,
      histogram: combined,
    },
    group.dropName,
  );
}

function aggregateResultValue(group: AggregateGroup, operator: string): number {
  switch (operator) {
    case 'sum':
      return sumValue(group.sum!);
    case 'avg':
      return averageValue(group);
    case 'count':
      return group.count;
    case 'group':
      return 1;
    case 'min':
    case 'max':
      return group.extreme;
    case 'stdvar':
      return compensatedPopulationVariance(group.variance!);
    case 'stddev':
      return Math.sqrt(compensatedPopulationVariance(group.variance!));
    default:
      throw new TypeError(`Unknown aggregation ${JSON.stringify(operator)}`);
  }
}

function sumValue(sum: CompensatedSum): number {
  return sum.value === Infinity || sum.value === -Infinity
    ? sum.value
    : sum.value + sum.correction;
}

function averageValue(group: AggregateGroup): number {
  if (group.floatCount === 0) {return Number.NaN;}
  if (group.useIncrementalMean) {
    return group.incrementalMean!.value + group.incrementalMean!.correction;
  }
  return (
    group.sum!.value / group.floatCount +
    group.sum!.correction / group.floatCount
  );
}
