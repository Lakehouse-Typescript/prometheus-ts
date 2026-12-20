import type {
  AggregateExpression,
  PromQLValue,
  PromQLVector,
  PromQLVectorSample,
} from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  formatPrometheusFloat,
  labelsFingerprint,
  normalizeLabels,
  type Label,
} from '../../model/index.js';
import {
  isNativeHistogramSample,
  type FloatSample,
} from '../../model/sample.js';
import { formatPromQLNativeHistogramAsync } from '../../model/histogram.js';
import {
  annotateIgnoredHistogram,
  annotateInvalidQuantile,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import { aggregateParameterPosition } from '../expression-position.js';
import {
  cooperativeAggregationNames,
  prometheusLabelsHash,
  xxHash64Mask,
} from './engine-duration-hash.js';
import { evaluateAggregate } from './engine-aggregation.js';
import {
  asVector,
  asScalar,
  vector,
  asString,
  stringValue,
} from './engine-label-matching.js';
import {
  aggregationKCount,
  limitRatioParameter,
} from './engine-function-helpers.js';
import {
  aggregateLabels,
  stableSortCooperatively,
  quantileCooperatively,
  TopKIndexSelector,
} from './engine-statistics.js';
import {
  hasDropMetricNameMarker,
  withDropMetricNameMarker,
} from './engine-query-context.js';
import {
  evaluateGroupedAggregateCooperatively,
} from './engine-aggregation-cooperative-groups.js';
import { isCachedAggregateVector } from './engine-cached-aggregate.js';
import { validateCountValuesLabelName } from './engine-count-values.js';

type CooperativeProgress = { processed: number };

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
  if (
    !expression.grouping ||
    (expression.grouping.mode === 'by' &&
      expression.grouping.labels.length === 0)
  ) {
    const groupSamples: FloatSample[] = [];
    for (const sample of samples) {
      if (yieldIfNeeded(progress, context)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      if (isNativeHistogramSample(sample)) {
        annotateIgnoredHistogram(context, expression.operator, sample.labels);
      } else {
        groupSamples.push(sample);
      }
    }
    const results: FloatSample[] = [];
    if (groupSamples.length > 0) {
      await appendTopKGroupCooperatively(
        groupSamples,
        results,
        expression.operator,
        count,
        context,
        progress,
      );
    }
    return vector(results);
  }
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
  if (count * 4 < samples.length) {
    const selector = new TopKIndexSelector(samples, count, direction);
    for (let index = 0; index < samples.length; index += 1) {
      if (yieldIfNeeded(progress, context)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      selector.add(index);
    }
    const selectedIndices = selector.selectedIndices();
    if (context.start === context.end) {
      for (const index of selectedIndices) {
        if (yieldIfNeeded(progress, context)) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        results.push(samples[index]!);
      }
      return;
    }
    const selected = new Uint8Array(samples.length);
    for (const index of selectedIndices) {selected[index] = 1;}
    for (let index = 0; index < samples.length; index += 1) {
      if (yieldIfNeeded(progress, context)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      if (selected[index]) {results.push(samples[index]!);}
    }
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
  annotateInvalidQuantile(context, q, aggregateParameterPosition(expression));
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
  const labelName = validateCountValuesLabelName(
    asString(parameter ?? stringValue(''), 'count_values'),
  );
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

export {
  evaluateGroupedAggregateCooperatively,
} from './engine-aggregation-cooperative-groups.js';
