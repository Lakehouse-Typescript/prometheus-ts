import type { AggregateExpression, PromQLValue, PromQLVector, PromQLVectorSample } from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { formatPrometheusFloat, labelsFingerprint, normalizeLabels, type Label } from '../../model/index.js';
import { isNativeHistogramSample, type FloatSample } from '../../model/sample.js';
import { formatPromQLNativeHistogramAsync, type NativeHistogram } from '../../model/histogram.js';
import { annotateIgnoredHistogram, annotateInvalidQuantile, addQueryAnnotation, type PromQLQueryContext } from './engine-query-cost.js';
import { cooperativeAggregationNames, prometheusLabelsHash, xxHash64Mask } from './engine-duration-hash.js';
import { evaluateAggregate } from './engine-aggregation.js';
import { asVector, asScalar, vector, asString, stringValue } from './engine-label-matching.js';
import { aggregationKCount, limitRatioParameter } from './engine-function-helpers.js';
import { aggregateLabels, stableSortCooperatively, quantileCooperatively, newCompensatedVariance, addCompensatedVarianceSample, incrementCompensatedSum, compensatedPopulationVariance, TopKIndexSelector, type CompensatedSum, type CompensatedVariance } from './engine-statistics.js';
import { hasDropMetricNameMarker, withDropMetricNameMarker } from './engine-query-context.js';
import { combineNativeHistogramsCooperatively } from './engine-histogram-cooperative.js';
import { isCachedAggregateVector } from './engine-cached-aggregate.js';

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

export async function evaluateAggregateCooperatively(
  expression: AggregateExpression,
  value: PromQLValue,
  parameter: PromQLValue | undefined,
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels = false,
): Promise<PromQLVector> {
  if (isCachedAggregateVector(value, expression)) {return value;}
  if (!cooperativeAggregationNames.has(expression.operator)) {
    return evaluateAggregate(expression, value, parameter, timestamp, context, dropTypeAndUnitLabels);
  }
  const input = asVector(value, expression.operator);
  const progress = { processed: 0 };
  if (expression.operator === 'limitk' || expression.operator === 'limit_ratio') {
    return evaluateLimitCooperatively(expression, parameter, input.samples, context, dropTypeAndUnitLabels, progress);
  }
  if (expression.operator === 'topk' || expression.operator === 'bottomk') {
    return evaluateTopKCooperatively(expression, parameter, input.samples, context, dropTypeAndUnitLabels, progress);
  }
  if (expression.operator === 'quantile') {
    return evaluateQuantileCooperatively(expression, parameter, input.samples, timestamp, context, dropTypeAndUnitLabels, progress);
  }
  if (expression.operator === 'count_values') {
    return evaluateCountValuesCooperatively(expression, parameter, input.samples, timestamp, context, dropTypeAndUnitLabels, progress);
  }
  return evaluateGroupedAggregateCooperatively(
    expression,
    input.samples,
    timestamp,
    context,
    dropTypeAndUnitLabels,
    progress,
  );
}

function yieldIfNeeded(progress: CooperativeProgress, context: PromQLQueryContext): boolean {
  progress.processed += 1;
  if ((progress.processed & 1_023) !== 0) {return false;}
  context.checkTimeout();
  return (progress.processed & 8_191) === 0;
}

async function evaluateLimitCooperatively(
  expression: AggregateExpression,
  parameter: PromQLValue | undefined,
  samples: readonly PromQLVectorSample[],
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
  progress: CooperativeProgress,
): Promise<PromQLVector> {
  const parameterValue = asScalar(parameter!, expression.operator);
  const count = expression.operator === 'limitk' ? aggregationKCount(parameterValue, samples.length) : undefined;
  const ratio = expression.operator === 'limit_ratio' ? limitRatioParameter(parameterValue, context) : undefined;
  if (count === 0 || ratio === 0 || Number.isNaN(ratio)) {return vector([]);}
  const groups = new Map<string, { samples: PromQLVectorSample[] }>();
  for (const sample of samples) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const key = labelsFingerprint(aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels));
    const group = groups.get(key) ?? { samples: [] };
    if (expression.operator === 'limitk') {
      if (group.samples.length < count!) {group.samples.push(sample);}
    } else if (isSelectedByRatio(sample, ratio!)) {
      group.samples.push(sample);
    }
    groups.set(key, group);
  }
  const results: PromQLVectorSample[] = [];
  for (const group of groups.values()) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    for (const sample of group.samples) {
      if (yieldIfNeeded(progress, context)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      results.push(sample);
    }
  }
  return vector(results);
}

function isSelectedByRatio(sample: PromQLVectorSample, ratio: number): boolean {
  const sampleOffset = Number(prometheusLabelsHash(sample.labels)) / Number(xxHash64Mask);
  return ratio >= 0 ? sampleOffset < ratio : sampleOffset >= 1 + ratio;
}

async function evaluateTopKCooperatively(
  expression: AggregateExpression,
  parameter: PromQLValue | undefined,
  samples: readonly PromQLVectorSample[],
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
  progress: CooperativeProgress,
): Promise<PromQLVector> {
  const count = aggregationKCount(asScalar(parameter!, expression.operator), samples.length);
  if (count === 0) {return vector([]);}
  const groups = new Map<string, { labels: readonly Label[]; samples: FloatSample[] }>();
  for (const sample of samples) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    if (isNativeHistogramSample(sample)) {
      annotateIgnoredHistogram(context, expression.operator, sample.labels);
      continue;
    }
    const labels = aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels);
    const key = labelsFingerprint(labels);
    const group = groups.get(key) ?? { labels, samples: [] };
    group.samples.push(sample);
    groups.set(key, group);
  }
  const results: FloatSample[] = [];
  for (const group of groups.values()) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    await appendTopKGroupCooperatively(group.samples, results, expression.operator, count, context, progress);
  }
  return vector(results);
}

async function appendTopKGroupCooperatively(
  samples: FloatSample[],
  results: FloatSample[],
  operator: string,
  count: number,
  context: PromQLQueryContext,
  progress: CooperativeProgress,
): Promise<void> {
  const direction = operator === 'topk' ? -1 : 1;
  if (context.start === context.end && count * 4 < samples.length) {
    const selector = new TopKIndexSelector(samples, count, direction);
    for (let index = 0; index < samples.length; index += 1) {
      if (yieldIfNeeded(progress, context)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      selector.add(index);
    }
    const selected = selector.selectedIndices().map((index) => samples[index]!);
    await appendSamplesCooperatively(selected, results, context, progress);
    return;
  }
  const sorted = await stableSortCooperatively(samples, (left, right) => compareFloatSamples(left, right, direction), context, context.start !== context.end);
  const selected = sorted.slice(0, count);
  if (context.start === context.end) {
    await appendSamplesCooperatively(selected, results, context, progress);
    return;
  }
  const selectedSamples = new Set(selected);
  for (const sample of samples) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    if (selectedSamples.has(sample)) {results.push(sample);}
  }
}

async function appendSamplesCooperatively(
  samples: readonly FloatSample[],
  results: FloatSample[],
  context: PromQLQueryContext,
  progress: CooperativeProgress,
): Promise<void> {
  for (const sample of samples) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    results.push(sample);
  }
}

function compareFloatSamples(left: FloatSample, right: FloatSample, direction: number): number {
  if (Number.isNaN(left.value)) {return Number.isNaN(right.value) ? 0 : 1;}
  if (Number.isNaN(right.value)) {return -1;}
  return direction * (left.value - right.value);
}

async function evaluateQuantileCooperatively(
  expression: AggregateExpression,
  parameter: PromQLValue | undefined,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
  progress: CooperativeProgress,
): Promise<PromQLVector> {
  const q = asScalar(parameter!, 'quantile');
  annotateInvalidQuantile(context, q);
  const groups = new Map<string, { labels: readonly Label[]; values: number[]; dropName: boolean }>();
  for (const sample of samples) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    if (isNativeHistogramSample(sample)) {
      annotateIgnoredHistogram(context, expression.operator, sample.labels);
      continue;
    }
    addQuantileValue(groups, sample, expression, dropTypeAndUnitLabels);
  }
  const results: PromQLVectorSample[] = [];
  for (const group of groups.values()) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    results.push(withDropMetricNameMarker({
      labels: group.labels,
      timestamp,
      value: await quantileCooperatively(q, group.values, context),
    }, group.dropName));
  }
  return vector(results);
}

function addQuantileValue(
  groups: Map<string, { labels: readonly Label[]; values: number[]; dropName: boolean }>,
  sample: FloatSample,
  expression: AggregateExpression,
  dropTypeAndUnitLabels: boolean,
): void {
  const labels = aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels);
  const key = labelsFingerprint(labels);
  const group = groups.get(key) ?? { labels, values: [], dropName: false };
  group.values.push(sample.value);
  group.dropName ||= hasDropMetricNameMarker(sample);
  groups.set(key, group);
}

async function evaluateCountValuesCooperatively(
  expression: AggregateExpression,
  parameter: PromQLValue | undefined,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
  progress: CooperativeProgress,
): Promise<PromQLVector> {
  const labelName = asString(parameter ?? stringValue(''), 'count_values');
  const groups = new Map<string, { labels: readonly Label[]; count: number }>();
  for (const sample of samples) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    await addCountValue(groups, sample, expression, labelName, dropTypeAndUnitLabels, context);
  }
  const results: PromQLVectorSample[] = [];
  for (const group of groups.values()) {
    if (yieldIfNeeded(progress, context)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    results.push({ labels: group.labels, timestamp, value: group.count });
  }
  return vector(results);
}

async function addCountValue(
  groups: Map<string, { labels: readonly Label[]; count: number }>,
  sample: PromQLVectorSample,
  expression: AggregateExpression,
  labelName: string,
  dropTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
): Promise<void> {
  const valueLabel = isNativeHistogramSample(sample)
    ? await formatPromQLNativeHistogramAsync(sample.histogram, context.checkTimeout)
    : formatPrometheusFloat(sample.value);
  const labels = normalizeLabels([
    ...aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels).filter(({ name }) => name !== labelName),
    { name: labelName, value: valueLabel },
  ]);
  const key = labelsFingerprint(labels);
  const group = groups.get(key) ?? { labels, count: 0 };
  group.count += 1;
  groups.set(key, group);
}

async function evaluateGroupedAggregateCooperatively(
  expression: AggregateExpression,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
  progress: CooperativeProgress,
): Promise<PromQLVector> {
  const floating = expression.operator === 'sum' || expression.operator === 'avg';
  const cachedLabels = context.rangeEvaluation?.aggregateLabelPlans?.get(expression);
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
    const labels = prepared?.labels ?? aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels);
    const key = prepared?.key ?? labelsFingerprint(labels);
    const group = groups.get(key) ?? createAggregateGroup(expression, labels, floating);
    addAggregateSample(group, sample, expression.operator, floating);
    groups.set(key, group);
  }
  return finalizeAggregateGroups(groups, expression, timestamp, context, floating, progress);
}

function isIgnoredStatisticalHistogram(operator: string, sample: PromQLVectorSample): boolean {
  return (operator === 'min' || operator === 'max' || operator === 'stdvar' || operator === 'stddev')
    && isNativeHistogramSample(sample);
}

function createAggregateGroup(expression: AggregateExpression, labels: readonly Label[], floating: boolean): AggregateGroup {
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
    variance: expression.operator === 'stdvar' || expression.operator === 'stddev'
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
    if (!isNativeHistogramSample(sample)) {updateExtreme(group, sample.value, operator);}
    return;
  }
  if (operator === 'stdvar' || operator === 'stddev') {
    if (!isNativeHistogramSample(sample)) {addCompensatedVarianceSample(group.variance!, sample.value);}
    return;
  }
  if (!floating || isNativeHistogramSample(sample)) {return;}
  updateFloatAggregate(group, sample.value, operator);
}

function updateExtreme(group: AggregateGroup, value: number, operator: string): void {
  if (Number.isNaN(value)) {return;}
  if (Number.isNaN(group.extreme)) {group.extreme = value;}
  else if (operator === 'min') {group.extreme = Math.min(group.extreme, value);}
  else {group.extreme = Math.max(group.extreme, value);}
}

function updateFloatAggregate(group: AggregateGroup, value: number, operator: string): void {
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
    const sample = await finalizeAggregateGroup(group, expression, timestamp, context, floating);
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
    return finalizeHistogramAggregateGroup(group, expression, timestamp, context);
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
    addQueryAnnotation(context, 'warning', `PromQL ${expression.operator} omitted an aggregation group because it contains both float and native histogram samples.`);
    return undefined;
  }
  const combined = await combineNativeHistogramsCooperatively(
    group.histograms!, expression.operator === 'avg', context,
  );
  if (!combined) {
    addQueryAnnotation(context, 'warning', `PromQL ${expression.operator} omitted an aggregation group because its native histograms have incompatible bucket layouts.`);
    return undefined;
  }
  return withDropMetricNameMarker({ kind: 'histogram' as const, labels: group.labels, timestamp, histogram: combined }, group.dropName);
}

function aggregateResultValue(group: AggregateGroup, operator: string): number {
  switch (operator) {
    case 'sum': return sumValue(group.sum!);
    case 'avg': return averageValue(group);
    case 'count': return group.count;
    case 'group': return 1;
    case 'min':
    case 'max': return group.extreme;
    case 'stdvar': return compensatedPopulationVariance(group.variance!);
    case 'stddev': return Math.sqrt(compensatedPopulationVariance(group.variance!));
    default: throw new TypeError(`Unknown aggregation ${JSON.stringify(operator)}`);
  }
}

function sumValue(sum: CompensatedSum): number {
  return sum.value === Infinity || sum.value === -Infinity ? sum.value : sum.value + sum.correction;
}

function averageValue(group: AggregateGroup): number {
  if (group.floatCount === 0) {return Number.NaN;}
  if (group.useIncrementalMean) {return group.incrementalMean!.value + group.incrementalMean!.correction;}
  return group.sum!.value / group.floatCount + group.sum!.correction / group.floatCount;
}
