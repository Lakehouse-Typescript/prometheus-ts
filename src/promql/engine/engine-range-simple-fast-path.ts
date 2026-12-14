import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { Expression, SelectorExpression } from '../ast.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import type { Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  type CachedRangeSelectorSeries,
  type CachedSimpleRangeFunctionName,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import { removeMetricName } from './engine-label-matching.js';
import {
  advanceCachedSimpleRangeSeries,
} from './engine-cached-range-series.js';
import {
  type RangeSeriesMap,
  summarizePreparedRangeSamples,
  getOrCreateRangeOutputTarget,
} from './engine-range-storage-common.js';
import { calculateSimpleRangeValue } from './engine-simple-range-values.js';

type DirectSimpleRangePlan = Readonly<{
  name: CachedSimpleRangeFunctionName;
  outputLabels: readonly (readonly Label[])[];
  outputKeys: readonly string[];
  rollingSeries: readonly CachedRangeSelectorSeries[];
  boundsByStep: readonly { rangeStart: number; rangeEnd: number }[];
  alignedStartIndexBases?: readonly number[];
  alignedEndIndexBases?: readonly number[];
}>;

type PreparedSimpleRangeSeries = Readonly<{
  outputLabels: readonly (readonly Label[])[];
  outputKeys: readonly string[];
  rollingSeries: readonly CachedRangeSelectorSeries[];
  regularSampleSteps: readonly (number | undefined)[];
  denseAlignedRangeWindow: boolean;
}>;

async function prepareDirectSimpleRangePlan(
  runtime: PromQLRangeEvaluationContext,
  expression: Extract<Expression, { kind: 'call' }>,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
): Promise<DirectSimpleRangePlan | undefined> {
  if (
    runtime.state.enableDelayedNameRemoval ||
    !isDirectSimpleRangeName(expression.name)
  ) {
    return undefined;
  }
  const selector = expression.arguments[0];
  if (
    expression.arguments.length !== 1 ||
    selector?.kind !== 'selector' ||
    selector.rangeMs === undefined ||
    selector.rangeModifier !== undefined
  ) {
    return undefined;
  }
  const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
  if (
    !cached ||
    (cached.containsHistograms &&
      expression.name !== 'count_over_time' &&
      expression.name !== 'present_over_time')
  ) {
    return undefined;
  }

  const prepared = await prepareSimpleRangeSeries(
    runtime,
    expression.name,
    cached.series,
    step,
    context,
  );
  if (!prepared) {
    return undefined;
  }
  const boundsByStep = getSimpleRangeBounds(
    runtime,
    selector,
    start,
    end,
    step,
    context,
  );
  if (!boundsByStep) {
    return undefined;
  }
  const alignedIndexes = createAlignedRangeIndexBases(
    prepared.denseAlignedRangeWindow,
    prepared.rollingSeries,
    prepared.regularSampleSteps,
    boundsByStep,
    step,
  );
  return {
    ...prepared,
    name: expression.name,
    boundsByStep,
    ...alignedIndexes,
  };
}

function isDirectSimpleRangeName(
  name: string,
): name is CachedSimpleRangeFunctionName {
  return (
    name === 'avg_over_time' ||
    name === 'sum_over_time' ||
    name === 'min_over_time' ||
    name === 'max_over_time' ||
    name === 'count_over_time' ||
    name === 'present_over_time'
  );
}

async function prepareSimpleRangeSeries(
  runtime: PromQLRangeEvaluationContext,
  name: CachedSimpleRangeFunctionName,
  cachedSeries: readonly CachedRangeSelectorSeries[],
  step: number,
  context: PromQLQueryContext,
): Promise<PreparedSimpleRangeSeries | undefined> {
  const outputLabels = cachedSeries.map((item) =>
    removeMetricName(item.labels, runtime.state.enableTypeAndUnitLabels),
  );
  const outputKeys = outputLabels.map(labelsFingerprint);
  const seenOutputKeys = new Set<string>();
  const rollingSeries: CachedRangeSelectorSeries[] = [];
  const regularSampleSteps = new Array<number | undefined>(cachedSeries.length);
  let denseAlignedRangeWindow =
    name === 'avg_over_time' &&
    cachedSeries.length > 0 &&
    Number.isSafeInteger(step) &&
    step > 0;
  const needsNonnegativeFiniteSamples =
    name === 'avg_over_time' || name === 'sum_over_time';
  for (
    let seriesIndex = 0;
    seriesIndex < cachedSeries.length;
    seriesIndex += 1
  ) {
    if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const key = outputKeys[seriesIndex]!;
    if (seenOutputKeys.has(key)) {
      return undefined;
    }
    seenOutputKeys.add(key);
    const item = cachedSeries[seriesIndex]!;
    if (needsNonnegativeFiniteSamples) {
      const summary = await summarizePreparedRangeSamples(
        item.samples,
        context,
      );
      if (!summary.allNonnegativeFiniteFloats) {
        return undefined;
      }
      if (
        summary.maximumPositiveValue > 0 &&
        (summary.maximumPositiveValue / summary.minimumPositiveValue >
          1_000_000 ||
          summary.maximumPositiveValue >
            Number.MAX_VALUE / Math.max(1, item.samples.length))
      ) {
        return undefined;
      }
      if (name === 'avg_over_time') {
        regularSampleSteps[seriesIndex] = summary.uniformTimestampStepMs;
        if (summary.uniformTimestampStepMs !== step) {
          denseAlignedRangeWindow = false;
        }
      }
    }
    rollingSeries.push({
      labels: item.labels,
      samples: item.samples,
      startIndex: 0,
      endIndex: 0,
    });
  }
  return {
    outputLabels,
    outputKeys,
    rollingSeries,
    regularSampleSteps,
    denseAlignedRangeWindow,
  };
}

function getSimpleRangeBounds(
  runtime: PromQLRangeEvaluationContext,
  selector: SelectorExpression,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
): { rangeStart: number; rangeEnd: number }[] | undefined {
  const boundsByStep: { rangeStart: number; rangeEnd: number }[] = [];
  for (let timestamp = start; timestamp <= end; timestamp += step) {
    const bounds = runtime.cachedRateBounds.rangeSelectorBounds(
      selector,
      timestamp,
      context,
    );
    if (!bounds) {
      return undefined;
    }
    boundsByStep.push(bounds);
  }
  return boundsByStep;
}

function createAlignedRangeIndexBases(
  denseAlignedRangeWindow: boolean,
  rollingSeries: readonly CachedRangeSelectorSeries[],
  regularSampleSteps: readonly (number | undefined)[],
  boundsByStep: readonly { rangeStart: number; rangeEnd: number }[],
  step: number,
): Readonly<{
  alignedStartIndexBases?: number[];
  alignedEndIndexBases?: number[];
}> {
  if (!denseAlignedRangeWindow) {
    return {};
  }
  for (let index = 1; index < boundsByStep.length; index += 1) {
    const previous = boundsByStep[index - 1]!;
    const current = boundsByStep[index]!;
    if (
      current.rangeStart - previous.rangeStart !== step ||
      current.rangeEnd - previous.rangeEnd !== step
    ) {
      return {};
    }
  }
  const firstBounds = boundsByStep[0]!;
  const alignedStartIndexBases = new Array<number>(rollingSeries.length);
  const alignedEndIndexBases = new Array<number>(rollingSeries.length);
  for (
    let seriesIndex = 0;
    seriesIndex < rollingSeries.length;
    seriesIndex += 1
  ) {
    const samples = rollingSeries[seriesIndex]!.samples;
    const firstSample = samples[0];
    if (!firstSample || regularSampleSteps[seriesIndex] !== step) {
      return {};
    }
    const startIndexBase =
      Math.floor((firstBounds.rangeStart - firstSample.timestamp) / step) + 1;
    const endIndexBase =
      Math.floor((firstBounds.rangeEnd - firstSample.timestamp) / step) + 1;
    if (
      !Number.isSafeInteger(startIndexBase) ||
      !Number.isSafeInteger(endIndexBase)
    ) {
      return {};
    }
    alignedStartIndexBases[seriesIndex] = startIndexBase;
    alignedEndIndexBases[seriesIndex] = endIndexBase;
  }
  return { alignedStartIndexBases, alignedEndIndexBases };
}

async function appendDirectSimpleRangePlan(
  runtime: PromQLRangeEvaluationContext,
  plan: DirectSimpleRangePlan,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultUnits: (units: number) => void,
): Promise<void> {
  const outputTargets = new Array<
    | { labels: readonly Label[]; samples: Sample[]; lastTimestamp: number }
    | undefined
  >(plan.rollingSeries.length);
  const sampleCounts = new Array<number>(plan.rollingSeries.length);
  const outputValues = new Array<number>(plan.rollingSeries.length);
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
    const bounds = plan.boundsByStep[stepIndex]!;
    let selectedCount = 0;
    for (
      let seriesIndex = 0;
      seriesIndex < plan.rollingSeries.length;
      seriesIndex += 1
    ) {
      if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const item = plan.rollingSeries[seriesIndex]!;
      const sampleCount = advanceSimpleRangeWindow(
        item,
        bounds,
        plan,
        seriesIndex,
        stepIndex,
      );
      sampleCounts[seriesIndex] = sampleCount;
      selectedCount += sampleCount;
      if (sampleCount === 0) {
        continue;
      }
      outputValues[seriesIndex] = await calculateSimpleRangeValue(
        runtime,
        plan.name,
        item,
        sampleCount,
        context,
      );
    }
    runtime.subqueries.consumeSamples(context, selectedCount);
    const outputCount = sampleCounts.reduce(
      (count, sampleCount) => count + Number(sampleCount > 0),
      0,
    );
    runtime.subqueries.consumeSamples(context, outputCount);
    if (outputCount > 0) {
      reserveRangeResultUnits(outputCount);
    }
    appendSimpleRangeOutputs(
      plan,
      series,
      outputTargets,
      sampleCounts,
      outputValues,
      timestamp,
    );
  }
}

function advanceSimpleRangeWindow(
  item: CachedRangeSelectorSeries,
  bounds: { rangeStart: number; rangeEnd: number },
  plan: DirectSimpleRangePlan,
  seriesIndex: number,
  stepIndex: number,
): number {
  const { alignedStartIndexBases, alignedEndIndexBases } = plan;
  if (!alignedStartIndexBases || !alignedEndIndexBases) {
    return advanceCachedSimpleRangeSeries(
      item,
      bounds.rangeStart,
      bounds.rangeEnd,
    );
  }
  const samplesLength = item.samples.length;
  const startIndex = Math.max(
    0,
    Math.min(samplesLength, alignedStartIndexBases[seriesIndex]! + stepIndex),
  );
  const endIndex = Math.max(
    0,
    Math.min(samplesLength, alignedEndIndexBases[seriesIndex]! + stepIndex),
  );
  item.startIndex = startIndex;
  item.endIndex = endIndex;
  return endIndex - startIndex;
}

function appendSimpleRangeOutputs(
  plan: DirectSimpleRangePlan,
  series: RangeSeriesMap,
  outputTargets: (
    | { labels: readonly Label[]; samples: Sample[]; lastTimestamp: number }
    | undefined
  )[],
  sampleCounts: readonly number[],
  outputValues: readonly number[],
  timestamp: number,
): void {
  for (
    let seriesIndex = 0;
    seriesIndex < plan.rollingSeries.length;
    seriesIndex += 1
  ) {
    if (sampleCounts[seriesIndex] === 0) {
      continue;
    }
    const key = plan.outputKeys[seriesIndex]!;
    const target = getOrCreateRangeOutputTarget(
      series,
      outputTargets,
      seriesIndex,
      key,
      plan.outputLabels[seriesIndex]!,
      timestamp,
    );
    target.samples.push({
      labels: target.labels,
      timestamp,
      value: outputValues[seriesIndex]!,
    });
    target.lastTimestamp = timestamp;
  }
}

export class PromQLSimpleRangeFastPathService {
  constructor(private readonly runtime: PromQLRangeEvaluationContext) {}

  async appendDirectSimpleRangeCooperatively(
    expression: Extract<Expression, { kind: 'call' }>,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultUnits: (units: number) => void,
  ): Promise<boolean> {
    const plan = await prepareDirectSimpleRangePlan(
      this.runtime,
      expression,
      start,
      end,
      step,
      context,
    );
    if (!plan) {
      return false;
    }
    await appendDirectSimpleRangePlan(
      this.runtime,
      plan,
      start,
      end,
      step,
      context,
      series,
      reserveRangeResultUnits,
    );
    return true;
  }
}
