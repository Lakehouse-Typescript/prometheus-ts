import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { SelectorExpression } from '../ast.js';
import type { Label } from '../../model/index.js';
import {
  isNativeHistogramSample,
  sampleReadUnits,
  type Sample,
} from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PromQLQueryContext } from './engine-query-cost.js';
import {
  type RangeSeriesMap,
  type PreparedSelectorSeries,
  loadPreparedSelectorSeries,
} from './engine-range-storage-common.js';

type DirectSelectorRangePlan = Readonly<{
  preparedSeries: readonly PreparedSelectorSeries[];
  outputStepCount: number;
}>;

type DenseSelectorRangeWindow = Readonly<{
  sampleIndexesAtStart: readonly number[];
  resultUnitsByStep: readonly number[];
}>;

async function prepareDirectSelectorRangePlan(
  selector: SelectorExpression,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
): Promise<DirectSelectorRangePlan | undefined> {
  const preparedSeries = await loadPreparedSelectorSeries(
    selector,
    start,
    end,
    step,
    context,
  );
  if (!preparedSeries) {return undefined;}
  const uniqueKeys = new Set<string>();
  for (const item of preparedSeries) {
    if (uniqueKeys.has(item.key)) {return undefined;}
    uniqueKeys.add(item.key);
  }
  return {
    preparedSeries,
    outputStepCount: Math.floor((end - start) / step) + 1,
  };
}

async function findDenseSelectorRangeWindow(
  plan: DirectSelectorRangePlan,
  start: number,
  step: number,
  context: PromQLQueryContext,
): Promise<DenseSelectorRangeWindow | undefined> {
  if (context.lookbackDeltaMs <= 0) {return undefined;}
  const sampleIndexesAtStart = new Array<number>(plan.preparedSeries.length);
  for (
    let seriesIndex = 0;
    seriesIndex < plan.preparedSeries.length;
    seriesIndex += 1
  ) {
    const samples = plan.preparedSeries[seriesIndex]!.samples;
    const sampleIndex = selectorSampleLowerBound(samples, start);
    if (
      sampleIndex + plan.outputStepCount > samples.length ||
      samples[sampleIndex]?.timestamp !== start
    ) {
      return undefined;
    }
    sampleIndexesAtStart[seriesIndex] = sampleIndex;
  }
  const resultUnitsByStep = new Array<number>(plan.outputStepCount);
  for (
    let stepIndex = 0, timestamp = start;
    stepIndex < plan.outputStepCount;
    stepIndex += 1, timestamp += step
  ) {
    if (stepIndex > 0 && stepIndex % 32 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    context.checkTimeout();
    const resultUnits = selectorRangeStepUnits(
      plan,
      sampleIndexesAtStart,
      stepIndex,
      timestamp,
    );
    if (resultUnits === undefined) {
      return undefined;
    }
    resultUnitsByStep[stepIndex] = resultUnits;
  }
  return { sampleIndexesAtStart, resultUnitsByStep };
}

function selectorSampleLowerBound(
  samples: readonly Sample[],
  timestamp: number,
): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (samples[middle]!.timestamp < timestamp) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function selectorRangeStepUnits(
  plan: DirectSelectorRangePlan,
  sampleIndexesAtStart: readonly number[],
  stepIndex: number,
  timestamp: number,
): number | undefined {
  let resultUnits = 0;
  for (
    let seriesIndex = 0;
    seriesIndex < plan.preparedSeries.length;
    seriesIndex += 1
  ) {
    const samples = plan.preparedSeries[seriesIndex]!.samples;
    const sample = samples[sampleIndexesAtStart[seriesIndex]! + stepIndex];
    if (!sample || sample.timestamp !== timestamp || sample.stale) {
      return undefined;
    }
    resultUnits += sampleReadUnits(sample);
  }
  return resultUnits;
}

async function appendDenseSelectorRange(
  runtime: PromQLRangeEvaluationContext,
  plan: DirectSelectorRangePlan,
  window: DenseSelectorRangeWindow,
  start: number,
  step: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultUnits: (units: number) => void,
): Promise<void> {
  for (let stepIndex = 0; stepIndex < plan.outputStepCount; stepIndex += 1) {
    if (stepIndex > 0 && stepIndex % 32 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    context.checkTimeout();
    runtime.subqueries.consumeSamples(context, plan.preparedSeries.length);
    runtime.subqueries.consumeSamples(context, plan.preparedSeries.length);
    const resultUnits = window.resultUnitsByStep[stepIndex]!;
    if (resultUnits > 0) {reserveRangeResultUnits(resultUnits);}
  }
  const outputTargets = plan.preparedSeries.map((item) => {
    const target = {
      labels: item.labels,
      samples: new Array<Sample>(plan.outputStepCount),
      lastTimestamp: Number.NaN,
    };
    series.set(item.key, target);
    return target;
  });
  await appendDenseSelectorSamples(
    plan,
    window.sampleIndexesAtStart,
    outputTargets,
    start,
    step,
    context,
  );
  context.checkTimeout(true);
}

async function appendDenseSelectorSamples(
  plan: DirectSelectorRangePlan,
  sampleIndexesAtStart: readonly number[],
  outputTargets: {
    labels: readonly Label[];
    samples: Sample[];
    lastTimestamp: number;
  }[],
  start: number,
  step: number,
  context: PromQLQueryContext,
): Promise<void> {
  let processedSamples = 0;
  for (
    let seriesIndex = 0;
    seriesIndex < plan.preparedSeries.length;
    seriesIndex += 1
  ) {
    const item = plan.preparedSeries[seriesIndex]!;
    let sourceIndex = sampleIndexesAtStart[seriesIndex]!;
    let timestamp = start;
    const target = outputTargets[seriesIndex]!;
    for (let stepIndex = 0; stepIndex < plan.outputStepCount; stepIndex += 1) {
      if (processedSamples > 0 && processedSamples % 16_384 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const source = item.samples[sourceIndex++]!;
      target.samples[stepIndex] = isNativeHistogramSample(source)
        ? { ...source, timestamp }
        : { labels: item.labels, timestamp, value: source.value };
      timestamp += step;
      processedSamples += 1;
    }
  }
}

async function appendSparseSelectorRange(
  runtime: PromQLRangeEvaluationContext,
  plan: DirectSelectorRangePlan,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultUnits: (units: number) => void,
): Promise<void> {
  const cursors = new Array<number>(plan.preparedSeries.length).fill(-1);
  const outputTargets = plan.preparedSeries.map((item) => {
    const target = {
      labels: item.labels,
      samples: [] as Sample[],
      lastTimestamp: Number.NaN,
    };
    series.set(item.key, target);
    return target;
  });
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
    const selected = await collectSelectedSelectorRangeSeries(
      plan,
      cursors,
      timestamp,
      context,
    );
    runtime.subqueries.consumeSamples(context, selected.seriesIndexes.length);
    runtime.subqueries.consumeSamples(context, selected.seriesIndexes.length);
    if (selected.resultUnits > 0) {
      reserveRangeResultUnits(selected.resultUnits);
    }
    appendSelectedSelectorRangeSamples(
      plan,
      selected.seriesIndexes,
      cursors,
      outputTargets,
      timestamp,
    );
  }
  for (
    let seriesIndex = 0;
    seriesIndex < outputTargets.length;
    seriesIndex += 1
  ) {
    if (outputTargets[seriesIndex]!.samples.length === 0) {
      series.delete(plan.preparedSeries[seriesIndex]!.key);
    }
  }
}

type SelectedSelectorRangeSeries = Readonly<{
  seriesIndexes: number[];
  resultUnits: number;
}>;

async function collectSelectedSelectorRangeSeries(
  plan: DirectSelectorRangePlan,
  cursors: number[],
  timestamp: number,
  context: PromQLQueryContext,
): Promise<SelectedSelectorRangeSeries> {
  const seriesIndexes: number[] = [];
  let resultUnits = 0;
  for (
    let seriesIndex = 0;
    seriesIndex < plan.preparedSeries.length;
    seriesIndex += 1
  ) {
    if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const item = plan.preparedSeries[seriesIndex]!;
    const samples = item.samples;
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
      sample.stale ||
      timestamp - sample.timestamp >= context.lookbackDeltaMs
    ) {
      continue;
    }
    seriesIndexes.push(seriesIndex);
    resultUnits += sampleReadUnits(sample);
  }
  return { seriesIndexes, resultUnits };
}

function appendSelectedSelectorRangeSamples(
  plan: DirectSelectorRangePlan,
  seriesIndexes: readonly number[],
  cursors: readonly number[],
  outputTargets: {
    labels: readonly Label[];
    samples: Sample[];
    lastTimestamp: number;
  }[],
  timestamp: number,
): void {
  for (const seriesIndex of seriesIndexes) {
    const item = plan.preparedSeries[seriesIndex]!;
    const source = item.samples[cursors[seriesIndex]!]!;
    const target = outputTargets[seriesIndex]!;
    target.samples.push(
      isNativeHistogramSample(source)
        ? { ...source, timestamp }
        : { labels: item.labels, timestamp, value: source.value },
    );
  }
}

export class PromQLSelectorRangeFastPathService {
  constructor(private readonly runtime: PromQLRangeEvaluationContext) {}

  async appendDirectSelectorRangeCooperatively(
    selector: SelectorExpression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultUnits: (units: number) => void,
  ): Promise<boolean> {
    const plan = await prepareDirectSelectorRangePlan(
      selector,
      start,
      end,
      step,
      context,
    );
    if (!plan) {return false;}
    const denseWindow = await findDenseSelectorRangeWindow(
      plan,
      start,
      step,
      context,
    );
    if (denseWindow) {
      await appendDenseSelectorRange(
        this.runtime,
        plan,
        denseWindow,
        start,
        step,
        context,
        series,
        reserveRangeResultUnits,
      );
    } else {
      await appendSparseSelectorRange(
        this.runtime,
        plan,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultUnits,
      );
    }
    return true;
  }
}
