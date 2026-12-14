import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { Expression } from '../ast.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import type { Sample } from '../../model/sample.js';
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
  quantileSelectInPlace,
} from './engine-statistics.js';
import {
  type RangeSeriesMap,
  insertQuantileSample,
  removeQuantileSample,
  getOrCreateRangeOutputTarget,
} from './engine-range-storage-common.js';

type DirectQuantileRangePlan = Readonly<{
  cached: CachedRangeSelector;
  outputLabels: readonly (readonly Label[])[];
  outputKeys: readonly string[];
  boundsByStep: readonly { rangeStart: number; rangeEnd: number }[];
  quantile: number;
}>;

type RollingQuantileState = {
  sortedValues: number[][];
  sortedSampleIndexes: number[][];
  previousStartIndexes: number[];
  previousEndIndexes: number[];
  rollingQuantiles: Uint8Array;
  values: number[];
  processedSamples: number;
  checkpoints: number;
};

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
    runtime.state.enableTypeAndUnitLabels,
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

function createRollingQuantileState(seriesCount: number): RollingQuantileState {
  return {
    sortedValues: Array.from({ length: seriesCount }, () => []),
    sortedSampleIndexes: Array.from({ length: seriesCount }, () => []),
    previousStartIndexes: new Array<number>(seriesCount).fill(0),
    previousEndIndexes: new Array<number>(seriesCount).fill(0),
    rollingQuantiles: new Uint8Array(seriesCount).fill(1),
    values: [],
    processedSamples: 0,
    checkpoints: 0,
  };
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
  const outputTargets = new Array<
    | { labels: readonly Label[]; samples: Sample[]; lastTimestamp: number }
    | undefined
  >(plan.cached.series.length);
  const state = createRollingQuantileState(plan.cached.series.length);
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
    let selectedCount = 0;
    for (
      let seriesIndex = 0;
      seriesIndex < plan.cached.series.length;
      seriesIndex += 1
    ) {
      selectedCount += await advanceQuantileWindow(
        plan,
        state,
        seriesIndex,
        plan.boundsByStep[stepIndex]!,
        context,
      );
    }
    runtime.subqueries.consumeSamples(context, selectedCount);
    if (selectedCount > 0) {
      annotateInvalidQuantile(context, plan.quantile);
    }
    const outputs = await collectQuantileStepOutputs(plan, state, context);
    runtime.subqueries.consumeSamples(context, outputs.seriesIndexes.length);
    appendQuantileStepOutputs(
      plan,
      series,
      outputTargets,
      timestamp,
      outputs,
      reserveRangeResultSample,
    );
  }
}

async function advanceQuantileWindow(
  plan: DirectQuantileRangePlan,
  state: RollingQuantileState,
  seriesIndex: number,
  bounds: { rangeStart: number; rangeEnd: number },
  context: PromQLQueryContext,
): Promise<number> {
  const item = plan.cached.series[seriesIndex]!;
  while (
    item.endIndex < item.samples.length &&
    item.samples[item.endIndex]!.timestamp <= bounds.rangeEnd
  ) {
    item.endIndex += 1;
  }
  while (
    item.startIndex < item.endIndex &&
    item.samples[item.startIndex]!.timestamp <= bounds.rangeStart
  ) {
    item.startIndex += 1;
  }
  const sampleCount = item.endIndex - item.startIndex;
  if (state.rollingQuantiles[seriesIndex] === 0) {return sampleCount;}
  if (sampleCount > 64) {
    state.rollingQuantiles[seriesIndex] = 0;
    state.sortedValues[seriesIndex]!.length = 0;
    state.sortedSampleIndexes[seriesIndex]!.length = 0;
    return sampleCount;
  }
  const sortedValues = state.sortedValues[seriesIndex]!;
  const sortedIndexes = state.sortedSampleIndexes[seriesIndex]!;
  await updateQuantileEntries(
    item,
    state.previousEndIndexes[seriesIndex]!,
    item.endIndex,
    true,
    sortedValues,
    sortedIndexes,
    state,
    context,
  );
  await updateQuantileEntries(
    item,
    state.previousStartIndexes[seriesIndex]!,
    item.startIndex,
    false,
    sortedValues,
    sortedIndexes,
    state,
    context,
  );
  state.previousStartIndexes[seriesIndex] = item.startIndex;
  state.previousEndIndexes[seriesIndex] = item.endIndex;
  return sampleCount;
}

async function updateQuantileEntries(
  item: CachedRangeSelectorSeries,
  startIndex: number,
  endIndex: number,
  insert: boolean,
  values: number[],
  sampleIndexes: number[],
  state: RollingQuantileState,
  context: PromQLQueryContext,
): Promise<void> {
  for (let index = startIndex; index < endIndex; index += 1) {
    const sample = item.samples[index] as Extract<Sample, { value: number }>;
    if (insert) {
      insertQuantileSample(values, sampleIndexes, sample.value, index);
    } else {
      removeQuantileSample(values, sampleIndexes, sample.value, index);
    }
    const yielding = noteQuantileWork(state, context);
    if (yielding) {await yielding;}
  }
}

function noteQuantileWork(
  state: RollingQuantileState,
  context: PromQLQueryContext,
): Promise<void> | undefined {
  state.processedSamples += 1;
  if (state.processedSamples % 1_024 !== 0) {
    return undefined;
  }
  context.checkTimeout();
  state.checkpoints += 1;
  if (state.checkpoints % 64 !== 0) {
    return undefined;
  }
  return yieldToEventLoop().then(() => context.checkTimeout());
}

async function collectQuantileStepOutputs(
  plan: DirectQuantileRangePlan,
  state: RollingQuantileState,
  context: PromQLQueryContext,
): Promise<Readonly<{ seriesIndexes: number[]; values: number[] }>> {
  const seriesIndexes: number[] = [];
  const values: number[] = [];
  for (
    let seriesIndex = 0;
    seriesIndex < plan.cached.series.length;
    seriesIndex += 1
  ) {
    const item = plan.cached.series[seriesIndex]!;
    const sampleCount = item.endIndex - item.startIndex;
    if (sampleCount === 0) {
      continue;
    }
    context.checkTimeout();
    seriesIndexes.push(seriesIndex);
    values.push(
      await calculateQuantileValue(
        plan.quantile,
        item,
        sampleCount,
        seriesIndex,
        state,
        context,
      ),
    );
  }
  return { seriesIndexes, values };
}

async function calculateQuantileValue(
  quantile: number,
  item: CachedRangeSelectorSeries,
  sampleCount: number,
  seriesIndex: number,
  state: RollingQuantileState,
  context: PromQLQueryContext,
): Promise<number> {
  if (state.rollingQuantiles[seriesIndex] === 1) {
    return quantileFromSortedValues(quantile, state.sortedValues[seriesIndex]!);
  }
  state.values.length = sampleCount;
  for (let index = 0; index < sampleCount; index += 1) {
    state.values[index] = (
      item.samples[item.startIndex + index] as Extract<
        Sample,
        { value: number }
      >
    ).value;
    const yielding = noteQuantileWork(state, context);
    if (yielding) {await yielding;}
  }
  return sampleCount <= 64
    ? quantileSelectInPlace(quantile, state.values)
    : quantileCooperatively(quantile, state.values, context);
}

function appendQuantileStepOutputs(
  plan: DirectQuantileRangePlan,
  series: RangeSeriesMap,
  outputTargets: (
    | { labels: readonly Label[]; samples: Sample[]; lastTimestamp: number }
    | undefined
  )[],
  timestamp: number,
  outputs: Readonly<{ seriesIndexes: number[]; values: number[] }>,
  reserveRangeResultSample: (sample: Sample) => void,
): void {
  for (
    let outputIndex = 0;
    outputIndex < outputs.seriesIndexes.length;
    outputIndex += 1
  ) {
    const seriesIndex = outputs.seriesIndexes[outputIndex]!;
    const target = getOrCreateRangeOutputTarget(
      series,
      outputTargets,
      seriesIndex,
      plan.outputKeys[seriesIndex]!,
      plan.outputLabels[seriesIndex]!,
      timestamp,
    );
    const outputSample: Sample = {
      labels: target.labels,
      timestamp,
      value: outputs.values[outputIndex]!,
    };
    target.samples.push(outputSample);
    target.lastTimestamp = timestamp;
    reserveRangeResultSample(outputSample);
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
