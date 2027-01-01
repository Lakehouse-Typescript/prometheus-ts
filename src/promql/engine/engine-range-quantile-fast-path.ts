import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { Expression } from '../ast.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import type { FloatSample, Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  annotateInvalidQuantile,
  type CachedRangeSelector,
  type CachedRangeSelectorSeries,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import { removeMetricName } from './engine-label-matching.js';
import {
  quantileCooperatively,
  quantileFromSortedValues,
  compareQuantileValues,
} from './engine-statistics.js';
import {
  type RangeOutputTarget,
  type RangeSeriesMap,
  insertQuantileSample,
  removeQuantileSample,
  replaceQuantileSample,
  getOrCreateRangeOutputTarget,
} from './engine-range-storage-common.js';
import {
  advanceCachedSimpleRangeSeries,
} from './engine-cached-range-series.js';

type DirectQuantileRangePlan = Readonly<{
  cached: CachedRangeSelector;
  outputLabels: readonly (readonly Label[])[];
  outputKeys: readonly string[];
  boundsByStep: readonly { rangeStart: number; rangeEnd: number }[];
  quantile: number;
}>;

// Covers an hour of 15s scrapes while bounding the cost of array shifts.
const maxRollingSamples = 256;

function buildDirectQuantileRangePlan(
  runtime: PromQLRangeEvaluationContext,
  expression: Extract<Expression, { kind: 'call' }>,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
): DirectQuantileRangePlan | undefined {
  if (
    expression.name !== 'quantile_over_time' ||
    runtime.state.enableDelayedNameRemoval
  ) {
    return undefined;
  }
  const quantileArgument = expression.arguments[0];
  const selector = expression.arguments[1];
  if (
    quantileArgument?.kind !== 'number' ||
    selector?.kind !== 'selector' ||
    selector.rangeMs === undefined ||
    selector.rangeModifier !== undefined
  ) {
    return undefined;
  }
  const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
  if (!cached || cached.containsHistograms) {return undefined;}
  const outputLabels = cached.series.map((item) => removeMetricName(
    item.labels,
  ));
  const outputKeys = outputLabels.map(labelsFingerprint);
  const seenOutputKeys = new Set<string>();
  for (const key of outputKeys) {
    if (seenOutputKeys.has(key)) {return undefined;}
    seenOutputKeys.add(key);
  }
  const boundsByStep: { rangeStart: number; rangeEnd: number }[] = [];
  for (let timestamp = start; timestamp <= end; timestamp += step) {
    const bounds = runtime.cachedRateBounds.rangeSelectorBounds(
      selector,
      timestamp,
      context,
    );
    if (!bounds) {return undefined;}
    boundsByStep.push(bounds);
  }
  return {
    cached,
    outputLabels,
    outputKeys,
    boundsByStep,
    quantile: quantileArgument.value,
  };
}

function advanceQuantileWindow(
  item: CachedRangeSelectorSeries,
  sorted: number[],
  rangeStart: number,
  rangeEnd: number,
): number {
  const previousStart = item.startIndex;
  const previousEnd = item.endIndex;
  const count = advanceCachedSimpleRangeSeries(item, rangeStart, rangeEnd);
  if (count === 0 || count > maxRollingSamples) {
    sorted.length = 0;
    return count;
  }

  const samples = item.samples as readonly FloatSample[];
  // Rebuild after a gap or a large window. Never insert skipped samples.
  if (sorted.length === 0 || item.startIndex >= previousEnd) {
    sorted.length = 0;
    for (let index = item.startIndex; index < item.endIndex; index += 1) {
      sorted.push(samples[index]!.value);
    }
    sorted.sort(compareQuantileValues);
  } else {
    let expired = previousStart;
    let incoming = previousEnd;
    while (expired < item.startIndex && incoming < item.endIndex) {
      replaceQuantileSample(
        sorted, samples[expired++]!.value, samples[incoming++]!.value,
      );
    }
    while (expired < item.startIndex) {
      removeQuantileSample(sorted, samples[expired++]!.value);
    }
    while (incoming < item.endIndex) {
      insertQuantileSample(sorted, samples[incoming++]!.value);
    }
  }
  return count;
}

async function largeWindowQuantile(
  quantile: number,
  item: CachedRangeSelectorSeries,
  values: number[],
  context: PromQLQueryContext,
): Promise<number> {
  const samples = item.samples as readonly FloatSample[];
  values.length = item.endIndex - item.startIndex;
  for (let index = 0; index < values.length; index += 1) {
    if (index > 0 && index % 8_192 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    values[index] = samples[item.startIndex + index]!.value;
  }
  return quantileCooperatively(quantile, values, context);
}

async function appendDirectQuantileRangePlan(
  runtime: PromQLRangeEvaluationContext,
  plan: DirectQuantileRangePlan,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultSample: (sample: Sample) => void,
): Promise<void> {
  const items = plan.cached.series;
  const outputTargets = new Array<RangeOutputTarget | undefined>(items.length);
  const windows = items.map((): number[] => []);
  const scratch: number[] = [];
  let processed = 0;
  for (
    let stepIndex = 0, timestamp = start;
    timestamp <= end;
    stepIndex += 1, timestamp += step
  ) {
    if (stepIndex > 0 && stepIndex % 32 === 0) {await yieldToEventLoop();}
    context.checkTimeout();
    const { rangeStart, rangeEnd } = plan.boundsByStep[stepIndex]!;
    let selectedCount = 0;
    let outputCount = 0;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      const previousStart = item.startIndex;
      const previousEnd = item.endIndex;
      const count = advanceQuantileWindow(
        item, windows[index]!, rangeStart, rangeEnd,
      );
      selectedCount += count;
      if (count > 0) {outputCount += 1;}
      processed += 1 + (item.startIndex - previousStart)
        + (item.endIndex - previousEnd);
      if (processed >= 16_384) {
        processed = 0;
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    runtime.subqueries.consumeSamples(context, selectedCount);
    if (selectedCount > 0) {annotateInvalidQuantile(context, plan.quantile);}
    runtime.subqueries.consumeSamples(context, outputCount);
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      if (item.startIndex === item.endIndex) {continue;}
      context.checkTimeout();
      const sorted = windows[index]!;
      const value = sorted.length > 0
        ? quantileFromSortedValues(plan.quantile, sorted)
        : await largeWindowQuantile(plan.quantile, item, scratch, context);
      const target = getOrCreateRangeOutputTarget(
        series, outputTargets, index, plan.outputKeys[index]!,
        plan.outputLabels[index]!, timestamp,
      );
      const output = { labels: target.labels, timestamp, value };
      target.samples.push(output);
      target.lastTimestamp = timestamp;
      reserveRangeResultSample(output);
    }
  }
}

export class PromQLQuantileRangeFastPathService {
  constructor(private readonly runtime: PromQLRangeEvaluationContext) {}

  async appendDirectQuantileRangeCooperatively(
    expression: Extract<Expression, { kind: 'call' }>,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
  ): Promise<boolean> {
    const plan = buildDirectQuantileRangePlan(
      this.runtime,
      expression,
      start,
      end,
      step,
      context,
    );
    if (!plan) {return false;}
    await appendDirectQuantileRangePlan(
      this.runtime,
      plan,
      start,
      end,
      step,
      context,
      series,
      reserveRangeResultSample,
    );
    return true;
  }
}
