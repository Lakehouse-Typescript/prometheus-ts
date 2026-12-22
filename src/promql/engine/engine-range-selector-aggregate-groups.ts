import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { Expression } from '../ast.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import type { Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PromQLQueryContext } from './engine-query-cost.js';
import { aggregateLabels } from './engine-statistics.js';
import {
  appendRangeSample,
  type PreparedSelectorSeries,
  type RangeSeriesMap,
} from './engine-range-storage-common.js';

type NumericAggregate = Extract<Expression, { kind: 'aggregate' }>;

type AggregateGroupValues = Readonly<{
  counts: Float64Array;
  sums: Float64Array;
  corrections: Float64Array;
  means: Float64Array;
  meanCorrections: Float64Array;
  incrementalMeans: Uint8Array;
  extremes: Float64Array;
}>;

type AggregateGroupPlan = Readonly<{
  groupLabels: readonly (readonly Label[])[];
  seriesGroupIndexes: readonly number[];
  values: AggregateGroupValues;
}>;

type RangeResultAppender = (sample: Sample) => void;

async function prepareAggregateGroupPlan(
  runtime: PromQLRangeEvaluationContext,
  expression: NumericAggregate,
  preparedSeries: readonly PreparedSelectorSeries[],
  context: PromQLQueryContext,
): Promise<AggregateGroupPlan> {
  const groupIndexesByLabelKey = new Map<string, number>();
  const groupLabels: (readonly Label[])[] = [];
  const seriesGroupIndexes = new Array<number>(preparedSeries.length);
  for (
    let seriesIndex = 0;
    seriesIndex < preparedSeries.length;
    seriesIndex += 1
  ) {
    if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const labels = aggregateLabels(
      preparedSeries[seriesIndex]!.labels,
      expression.grouping,
      runtime.state.enableTypeAndUnitLabels,
    );
    const key = labelsFingerprint(labels);
    let groupIndex = groupIndexesByLabelKey.get(key);
    if (groupIndex === undefined) {
      groupIndex = groupLabels.length;
      groupIndexesByLabelKey.set(key, groupIndex);
      groupLabels.push(labels);
    }
    seriesGroupIndexes[seriesIndex] = groupIndex;
  }
  return {
    groupLabels,
    seriesGroupIndexes,
    values: createAggregateGroupValues(groupLabels.length),
  };
}

function createAggregateGroupValues(groupCount: number): AggregateGroupValues {
  return {
    counts: new Float64Array(groupCount),
    sums: new Float64Array(groupCount),
    corrections: new Float64Array(groupCount),
    means: new Float64Array(groupCount),
    meanCorrections: new Float64Array(groupCount),
    incrementalMeans: new Uint8Array(groupCount),
    extremes: new Float64Array(groupCount),
  };
}

function addCompensated(
  groupIndex: number,
  value: number,
  values: Float64Array,
  errors: Float64Array,
): void {
  const previous = values[groupIndex]!;
  const next = previous + value;
  if (next === Infinity || next === -Infinity) {
    values[groupIndex] = next;
    errors[groupIndex] = 0;
    return;
  }
  if (Math.abs(previous) >= Math.abs(value)) {
    errors[groupIndex] = errors[groupIndex]! + ((previous - next) + value);
  } else {
    errors[groupIndex] = errors[groupIndex]! + ((value - next) + previous);
  }
  values[groupIndex] = next;
}

function resetAggregateGroup(
  values: AggregateGroupValues,
  groupIndex: number,
): void {
  values.sums[groupIndex] = 0;
  values.corrections[groupIndex] = 0;
  values.means[groupIndex] = 0;
  values.meanCorrections[groupIndex] = 0;
  values.incrementalMeans[groupIndex] = 0;
  values.extremes[groupIndex] = Number.NaN;
}

function accumulateAggregateValue(
  expression: NumericAggregate,
  groupIndex: number,
  count: number,
  value: number,
  values: AggregateGroupValues,
): void {
  if (expression.operator === 'sum') {
    addCompensated(groupIndex, value, values.sums, values.corrections);
    return;
  }
  if (expression.operator === 'avg') {
    accumulateAverage(groupIndex, count, value, values);
    return;
  }
  if (expression.operator === 'min' || expression.operator === 'max') {
    accumulateExtreme(expression.operator, groupIndex, value, values.extremes);
  }
}

function accumulateAverage(
  groupIndex: number,
  count: number,
  value: number,
  values: AggregateGroupValues,
): void {
  if (count === 1) {
    values.sums[groupIndex] = value;
    values.corrections[groupIndex] = 0;
    return;
  }
  if (values.incrementalMeans[groupIndex] === 0) {
    const previous = values.sums[groupIndex]!;
    const previousCorrection = values.corrections[groupIndex]!;
    addCompensated(groupIndex, value, values.sums, values.corrections);
    if (
      values.sums[groupIndex] === Infinity ||
      values.sums[groupIndex] === -Infinity
    ) {
      values.incrementalMeans[groupIndex] = 1;
      values.means[groupIndex] = previous / (count - 1);
      values.meanCorrections[groupIndex] = previousCorrection / (count - 1);
    }
  }
  if (values.incrementalMeans[groupIndex] === 1) {
    const weight = (count - 1) / count;
    values.means[groupIndex] = values.means[groupIndex]! * weight;
    values.meanCorrections[groupIndex] =
      values.meanCorrections[groupIndex]! * weight;
    addCompensated(
      groupIndex,
      value / count,
      values.means,
      values.meanCorrections,
    );
  }
}

function accumulateExtreme(
  operator: 'min' | 'max',
  groupIndex: number,
  value: number,
  extremes: Float64Array,
): void {
  if (Number.isNaN(value)) {return;}
  const previous = extremes[groupIndex]!;
  if (Number.isNaN(previous)) {
    extremes[groupIndex] = value;
  } else if (operator === 'min') {
    extremes[groupIndex] = Math.min(previous, value);
  } else {
    extremes[groupIndex] = Math.max(previous, value);
  }
}

async function accumulateSelectorSeriesAtStep(
  expression: NumericAggregate,
  preparedSeries: readonly PreparedSelectorSeries[],
  seriesGroupIndexes: readonly number[],
  cursors: number[],
  timestamp: number,
  lookbackDeltaMs: number,
  context: PromQLQueryContext,
  values: AggregateGroupValues,
  touchedGroups: number[],
): Promise<number> {
  let selectedSampleCount = 0;
  for (
    let seriesIndex = 0;
    seriesIndex < preparedSeries.length;
    seriesIndex += 1
  ) {
    if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const samples = preparedSeries[seriesIndex]!.samples;
    let sampleIndex = cursors[seriesIndex]!;
    while (
      sampleIndex + 1 < samples.length &&
      samples[sampleIndex + 1]!.timestamp <= timestamp
    ) {
      sampleIndex += 1;
    }
    cursors[seriesIndex] = sampleIndex;
    const sample = samples[sampleIndex];
    if (
      !sample ||
      sample.timestamp > timestamp ||
      sample.stale ||
      timestamp - sample.timestamp >= lookbackDeltaMs
    ) {
      continue;
    }
    selectedSampleCount += 1;
    const groupIndex = seriesGroupIndexes[seriesIndex]!;
    const count = values.counts[groupIndex]! + 1;
    if (count === 1) {
      touchedGroups.push(groupIndex);
      resetAggregateGroup(values, groupIndex);
    }
    values.counts[groupIndex] = count;
    accumulateAggregateValue(
      expression,
      groupIndex,
      count,
      (sample as Extract<Sample, { value: number }>).value,
      values,
    );
  }
  return selectedSampleCount;
}

function aggregateGroupValue(
  operator: string,
  groupIndex: number,
  values: AggregateGroupValues,
): number {
  switch (operator) {
    case 'sum': {
      const sum = values.sums[groupIndex]!;
      return sum === Infinity || sum === -Infinity
        ? sum
        : sum + values.corrections[groupIndex]!;
    }
    case 'avg':
      return values.incrementalMeans[groupIndex] === 1
        ? values.means[groupIndex]! + values.meanCorrections[groupIndex]!
        : values.sums[groupIndex]! / values.counts[groupIndex]!
          + values.corrections[groupIndex]! / values.counts[groupIndex]!;
    case 'min':
    case 'max':
      return values.extremes[groupIndex]!;
    case 'count':
      return values.counts[groupIndex]!;
    default:
      return 1;
  }
}

function appendAggregateGroupsAtStep(
  runtime: PromQLRangeEvaluationContext,
  plan: AggregateGroupPlan,
  expression: NumericAggregate,
  timestamp: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultSample: RangeResultAppender,
  touchedGroups: readonly number[],
): void {
  runtime.subqueries.consumeSamples(context, touchedGroups.length);
  for (const groupIndex of touchedGroups) {
    const sample = appendRangeSample(
      {
        labels: plan.groupLabels[groupIndex]!,
        timestamp,
        value: aggregateGroupValue(
          expression.operator,
          groupIndex,
          plan.values,
        ),
      },
      timestamp,
      false,
      runtime.state.enableTypeAndUnitLabels,
      series,
    );
    reserveRangeResultSample(sample);
    plan.values.counts[groupIndex] = 0;
  }
}

export async function appendDirectSelectorAggregateGroupsCooperatively(
  runtime: PromQLRangeEvaluationContext,
  expression: NumericAggregate,
  preparedSeries: readonly PreparedSelectorSeries[],
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultSample: RangeResultAppender,
): Promise<void> {
  const plan = await prepareAggregateGroupPlan(
    runtime,
    expression,
    preparedSeries,
    context,
  );
  const cursors = new Array<number>(preparedSeries.length).fill(-1);
  const touchedGroups: number[] = [];
  for (
    let stepIndex = 0, timestamp = start;
    timestamp <= end;
    stepIndex += 1, timestamp += step
  ) {
    if (stepIndex > 0 && stepIndex % 32 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    context.checkTimeout();
    touchedGroups.length = 0;
    const selectedSampleCount = await accumulateSelectorSeriesAtStep(
      expression,
      preparedSeries,
      plan.seriesGroupIndexes,
      cursors,
      timestamp,
      context.lookbackDeltaMs,
      context,
      plan.values,
      touchedGroups,
    );
    runtime.subqueries.consumeSamples(context, selectedSampleCount);
    appendAggregateGroupsAtStep(
      runtime,
      plan,
      expression,
      timestamp,
      context,
      series,
      reserveRangeResultSample,
      touchedGroups,
    );
  }
}
