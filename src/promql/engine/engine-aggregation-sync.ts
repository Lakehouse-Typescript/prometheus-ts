import type { AggregateExpression, PromQLValue, PromQLVector, PromQLVectorSample } from '../ast.js';
import { formatPrometheusFloat, labelsFingerprint, normalizeLabels, type Label } from '../../model/index.js';
import { isNativeHistogramSample, type FloatSample } from '../../model/sample.js';
import { formatPromQLNativeHistogram, type NativeHistogram } from '../../model/histogram.js';
import { annotateIgnoredHistogram, annotateInvalidQuantile, addQueryAnnotation, type PromQLQueryContext } from './engine-query-cost.js';
import { cooperativeAggregationNames, prometheusLabelsHash, xxHash64Mask } from './engine-duration-hash.js';
import { asVector, asScalar, vector, asString, stringValue } from './engine-label-matching.js';
import { aggregationKCount, limitRatioParameter } from './engine-function-helpers.js';
import { aggregateLabels, quantile, incrementCompensatedSum, newCompensatedVariance, addCompensatedVarianceSample, compensatedPopulationVariance, selectTopKIndices, type CompensatedSum, type CompensatedVariance } from './engine-statistics.js';
import { hasDropMetricNameMarker, withDropMetricNameMarker } from './engine-query-context.js';
import { combineNativeHistograms } from './engine-histogram-operations.js';
import { isCachedAggregateVector } from './engine-cached-aggregate.js';
import { validateCountValuesLabelName } from './engine-count-values.js';
import {
  aggregateExpressionPosition, aggregateParameterPosition,
} from '../expression-position.js';
import {
  annotateHistogramResetCollision,
} from './engine-histogram-reset-hints.js';

type SumAverageGroup = {
  labels: readonly Label[];
  floatCount: number;
  sum: CompensatedSum;
  incrementalMean: CompensatedSum | undefined;
  useIncrementalMean: boolean;
  histograms: NativeHistogram[];
  dropName: boolean;
};

type StatisticalGroup = {
  labels: readonly Label[];
  variance: CompensatedVariance | undefined;
  extreme: number;
  dropName: boolean;
};

export function evaluateAggregate(
  expression: AggregateExpression,
  value: PromQLValue,
  parameter: PromQLValue | undefined,
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels = false,
): PromQLVector {
  if (isCachedAggregateVector(value, expression)) {return value;}
  if (!cooperativeAggregationNames.has(expression.operator)) {
    throw new TypeError(`Unknown aggregation ${JSON.stringify(expression.operator)}`);
  }
  const input = asVector(value, expression.operator);
  if (expression.operator === 'limitk' || expression.operator === 'limit_ratio') {
    return evaluateLimit(expression, parameter, input.samples, context, dropTypeAndUnitLabels);
  }
  if (expression.operator === 'topk' || expression.operator === 'bottomk') {
    return evaluateTopK(expression, parameter, input.samples, timestamp, context, dropTypeAndUnitLabels);
  }
  if (expression.operator === 'quantile') {
    return evaluateQuantile(expression, parameter, input.samples, timestamp, context, dropTypeAndUnitLabels);
  }
  if (expression.operator === 'count_values') {
    return evaluateCountValues(expression, parameter, input.samples, timestamp, dropTypeAndUnitLabels);
  }
  if (expression.operator === 'count' || expression.operator === 'group') {
    return evaluateCountGroup(expression, input.samples, timestamp, dropTypeAndUnitLabels);
  }
  if (expression.operator === 'sum' || expression.operator === 'avg') {
    return evaluateSumAverage(
      expression,
      expression.operator === 'sum' ? 'sum' : 'avg',
      input.samples,
      timestamp,
      context,
      dropTypeAndUnitLabels,
    );
  }
  return evaluateStatistical(expression, input.samples, timestamp, context, dropTypeAndUnitLabels);
}

function evaluateLimit(
  expression: AggregateExpression,
  parameter: PromQLValue | undefined,
  samples: readonly PromQLVectorSample[],
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
): PromQLVector {
  const parameterValue = asScalar(parameter!, expression.operator);
  const count = expression.operator === 'limitk'
    ? aggregationKCount(parameterValue, samples.length) : undefined;
  const ratio = expression.operator === 'limit_ratio'
    ? limitRatioParameter(
      parameterValue, context, aggregateParameterPosition(expression),
    )
    : undefined;
  if (count === 0 || ratio === 0 || Number.isNaN(ratio)) {return vector([]);}
  const groups = new Map<string, { samples: PromQLVectorSample[] }>();
  for (const sample of samples) {
    const key = labelsFingerprint(aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels));
    const group = groups.get(key) ?? { samples: [] };
    if (expression.operator === 'limitk') {
      if (group.samples.length < count!) {group.samples.push(sample);}
    } else if (isSelectedByRatio(sample, ratio!)) {
      group.samples.push(sample);
    }
    groups.set(key, group);
  }
  return vector([...groups.values()].flatMap(({ samples: groupSamples }) => groupSamples));
}

function isSelectedByRatio(sample: PromQLVectorSample, ratio: number): boolean {
  const sampleOffset = Number(prometheusLabelsHash(sample.labels)) / Number(xxHash64Mask);
  return ratio >= 0 ? sampleOffset < ratio : sampleOffset >= 1 + ratio;
}

function evaluateTopK(
  expression: AggregateExpression,
  parameter: PromQLValue | undefined,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
): PromQLVector {
  const count = aggregationKCount(asScalar(parameter!, expression.operator), samples.length);
  if (count === 0) {return vector([]);}
  const instant = timestamp === context.start && timestamp === context.end;
  const direction = expression.operator === 'topk' ? -1 : 1;
  if (
    !expression.grouping ||
    (expression.grouping.mode === 'by' &&
      expression.grouping.labels.length === 0)
  ) {
    const groupSamples: FloatSample[] = [];
    for (const sample of samples) {
      if (isNativeHistogramSample(sample)) {
        annotateIgnoredHistogram(context, expression.operator, sample.labels);
      } else {
        groupSamples.push(sample);
      }
    }
    const results: FloatSample[] = [];
    appendTopKGroupResults(results, groupSamples, count, direction, instant);
    return vector(results);
  }
  const groups = new Map<string, { labels: readonly Label[]; samples: FloatSample[] }>();
  for (const sample of samples) {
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
    appendTopKGroupResults(results, group.samples, count, direction, instant);
  }
  return vector(results);
}

function appendTopKGroupResults(
  results: FloatSample[],
  samples: readonly FloatSample[],
  count: number,
  direction: number,
  instant: boolean,
): void {
  if (count * 4 < samples.length) {
    const selectedIndexes = selectTopKIndices(samples, count, direction);
    if (instant) {
      for (const index of selectedIndexes) {results.push(samples[index]!);}
      return;
    }
    const selected = new Uint8Array(samples.length);
    for (const index of selectedIndexes) {selected[index] = 1;}
    for (let index = 0; index < samples.length; index += 1) {
      if (selected[index]) {results.push(samples[index]!);}
    }
    return;
  }
  const selected = [...samples]
    .sort((left, right) => compareFloatSamples(left, right, direction))
    .slice(0, count);
  appendTopKResults(results, samples, selected, instant);
}

function compareFloatSamples(left: FloatSample, right: FloatSample, direction: number): number {
  if (Number.isNaN(left.value)) {return Number.isNaN(right.value) ? 0 : 1;}
  if (Number.isNaN(right.value)) {return -1;}
  return direction * (left.value - right.value);
}

function appendTopKResults(
  results: FloatSample[],
  samples: readonly FloatSample[],
  selected: readonly FloatSample[],
  instant: boolean,
): void {
  if (instant) {
    for (const sample of selected) {results.push(sample);}
    return;
  }
  const selectedSamples = new Set(selected);
  for (const sample of samples) {
    if (selectedSamples.has(sample)) {results.push(sample);}
  }
}

function evaluateQuantile(
  expression: AggregateExpression,
  parameter: PromQLValue | undefined,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
): PromQLVector {
  const q = asScalar(parameter!, 'quantile');
  annotateInvalidQuantile(context, q, aggregateParameterPosition(expression));
  const groups = new Map<string, { labels: readonly Label[]; values: number[]; dropName: boolean }>();
  for (const sample of samples) {
    if (isNativeHistogramSample(sample)) {
      annotateIgnoredHistogram(context, expression.operator, sample.labels);
      continue;
    }
    const labels = aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels);
    const key = labelsFingerprint(labels);
    const group = groups.get(key) ?? { labels, values: [], dropName: false };
    group.values.push(sample.value);
    group.dropName ||= hasDropMetricNameMarker(sample);
    groups.set(key, group);
  }
  return vector([...groups.values()].map((group) => withDropMetricNameMarker({
    labels: group.labels,
    timestamp,
    value: quantile(q, group.values),
  }, group.dropName)));
}

function evaluateCountValues(
  expression: AggregateExpression,
  parameter: PromQLValue | undefined,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  dropTypeAndUnitLabels: boolean,
): PromQLVector {
  const labelName = validateCountValuesLabelName(
    asString(parameter ?? stringValue(''), 'count_values'),
  );
  const groups = new Map<string, { labels: readonly Label[]; count: number }>();
  for (const sample of samples) {
    const valueLabel = isNativeHistogramSample(sample)
      ? formatPromQLNativeHistogram(sample.histogram)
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
  return vector([...groups.values()].map((group) => ({ labels: group.labels, timestamp, value: group.count })));
}

function evaluateCountGroup(
  expression: AggregateExpression,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  dropTypeAndUnitLabels: boolean,
): PromQLVector {
  const groups = new Map<string, { labels: readonly Label[]; count: number; dropName: boolean }>();
  for (const sample of samples) {
    const labels = aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels);
    const key = labelsFingerprint(labels);
    const group = groups.get(key) ?? { labels, count: 0, dropName: false };
    group.count += 1;
    group.dropName ||= hasDropMetricNameMarker(sample);
    groups.set(key, group);
  }
  return vector([...groups.values()].map(({ labels, count, dropName }) => withDropMetricNameMarker({
    labels,
    timestamp,
    value: expression.operator === 'group' ? 1 : count,
  }, dropName)));
}

function evaluateSumAverage(
  expression: AggregateExpression,
  operator: 'sum' | 'avg',
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
): PromQLVector {
  const groups = new Map<string, SumAverageGroup>();
  for (const sample of samples) {
    const labels = aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels);
    const key = labelsFingerprint(labels);
    const group = groups.get(key) ?? createSumAverageGroup(labels);
    updateSumAverageGroup(group, sample, operator);
    group.dropName ||= hasDropMetricNameMarker(sample);
    groups.set(key, group);
  }
  const results: PromQLVectorSample[] = [];
  for (const group of groups.values()) {
    const result = finalizeSumAverageGroup(
      group, operator, timestamp, dropTypeAndUnitLabels, context,
      aggregateExpressionPosition(expression),
    );
    if (result) {results.push(result);}
  }
  return vector(results);
}

function createSumAverageGroup(labels: readonly Label[]): SumAverageGroup {
  return {
    labels,
    floatCount: 0,
    sum: { value: 0, correction: 0 },
    incrementalMean: undefined,
    useIncrementalMean: false,
    histograms: [],
    dropName: false,
  };
}

function updateSumAverageGroup(group: SumAverageGroup, sample: PromQLVectorSample, operator: 'sum' | 'avg'): void {
  if (isNativeHistogramSample(sample)) {
    group.histograms.push(sample.histogram);
    return;
  }
  group.floatCount += 1;
  if (operator === 'sum') {
    incrementCompensatedSum(group.sum, sample.value);
    return;
  }
  updateAverageGroup(group, sample.value);
}

function updateAverageGroup(group: SumAverageGroup, value: number): void {
  if (group.floatCount === 1) {
    group.sum.value = value;
    group.sum.correction = 0;
  } else if (!group.useIncrementalMean) {
    const previousValue = group.sum.value;
    const previousCorrection = group.sum.correction;
    incrementCompensatedSum(group.sum, value);
    if (group.sum.value === Infinity || group.sum.value === -Infinity) {
      group.useIncrementalMean = true;
      group.incrementalMean = {
        value: previousValue / (group.floatCount - 1),
        correction: previousCorrection / (group.floatCount - 1),
      };
    }
  }
  if (group.useIncrementalMean) {
    const mean = group.incrementalMean!;
    const weight = (group.floatCount - 1) / group.floatCount;
    mean.value *= weight;
    mean.correction *= weight;
    incrementCompensatedSum(mean, value / group.floatCount);
  }
}

function finalizeSumAverageGroup(
  group: SumAverageGroup,
  operator: 'sum' | 'avg',
  timestamp: number,
  dropTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
  position: string,
): PromQLVectorSample | undefined {
  if (group.histograms.length > 0) {
    if (group.floatCount > 0) {
      addQueryAnnotation(context, 'warning', `PromQL ${operator} omitted an aggregation group because it contains both float and native histogram samples.`);
      return undefined;
    }
    const combined = combineNativeHistograms(group.histograms, operator === 'avg');
    if (!combined) {
      addQueryAnnotation(context, 'warning', `PromQL ${operator} omitted an aggregation group because its native histograms have incompatible bucket layouts.`);
      return undefined;
    }
    annotateHistogramResetCollision(group.histograms, context, position);
    return withDropMetricNameMarker({ kind: 'histogram' as const, labels: group.labels, timestamp, histogram: combined }, group.dropName);
  }
  return withDropMetricNameMarker({
    labels: group.labels,
    timestamp,
    value: sumAverageValue(group, operator),
  }, group.dropName);
}

function sumAverageValue(group: SumAverageGroup, operator: 'sum' | 'avg'): number {
  if (operator === 'sum') {
    return group.sum.value === Infinity || group.sum.value === -Infinity
      ? group.sum.value
      : group.sum.value + group.sum.correction;
  }
  if (group.floatCount === 0) {return Number.NaN;}
  if (group.useIncrementalMean) {return group.incrementalMean!.value + group.incrementalMean!.correction;}
  return group.sum.value / group.floatCount + group.sum.correction / group.floatCount;
}

function evaluateStatistical(
  expression: AggregateExpression,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  dropTypeAndUnitLabels: boolean,
): PromQLVector {
  const groups = new Map<string, StatisticalGroup>();
  for (const sample of samples) {
    if (isNativeHistogramSample(sample)) {
      annotateIgnoredHistogram(context, expression.operator, sample.labels);
      continue;
    }
    const labels = aggregateLabels(sample.labels, expression.grouping, dropTypeAndUnitLabels);
    const key = labelsFingerprint(labels);
    const group = groups.get(key) ?? createStatisticalGroup(labels, expression.operator);
    updateStatisticalGroup(group, sample.value, expression.operator);
    group.dropName ||= hasDropMetricNameMarker(sample);
    groups.set(key, group);
  }
  return vector([...groups.values()].map((group) => withDropMetricNameMarker({
    labels: group.labels,
    timestamp,
    value: statisticalValue(group, expression.operator),
  }, group.dropName)));
}

function createStatisticalGroup(labels: readonly Label[], operator: string): StatisticalGroup {
  return {
    labels,
    variance: operator === 'stdvar' || operator === 'stddev' ? newCompensatedVariance() : undefined,
    extreme: Number.NaN,
    dropName: false,
  };
}

function updateStatisticalGroup(group: StatisticalGroup, value: number, operator: string): void {
  if (operator === 'min' || operator === 'max') {
    if (Number.isNaN(value)) {return;}
    if (Number.isNaN(group.extreme)) {group.extreme = value;}
    else if (operator === 'min') {group.extreme = Math.min(group.extreme, value);}
    else {group.extreme = Math.max(group.extreme, value);}
    return;
  }
  addCompensatedVarianceSample(group.variance!, value);
}

function statisticalValue(group: StatisticalGroup, operator: string): number {
  switch (operator) {
    case 'min':
    case 'max': return group.extreme;
    case 'stdvar': return compensatedPopulationVariance(group.variance!);
    case 'stddev': return Math.sqrt(compensatedPopulationVariance(group.variance!));
    default: throw new TypeError(`Unknown aggregation ${JSON.stringify(operator)}`);
  }
}
