import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { Expression, PromQLValue, PromQLVectorSample } from '../ast.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import type { Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  labelTransformationCache,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import { vector } from './engine-label-matching.js';
import {
  type RangeSeriesMap,
  type PreparedSelectorSeries,
  type RangeOutputTarget,
  summarizePreparedRangeSamples,
  loadPreparedSelectorSeries,
  getOrCreateRangeOutputTarget,
} from './engine-range-storage-common.js';


type DirectSelectorLabelCallPlan = Readonly<{
  expressionName: 'label_replace' | 'label_join';
  preparedSeries: readonly PreparedSelectorSeries[];
  outputLabels: readonly (readonly Label[])[];
  outputKeys: readonly string[];
  outputStepCount: number;
}>;

async function prepareDirectSelectorLabelCallRange(
  runtime: PromQLRangeEvaluationContext,
  expression: Extract<Expression, { kind: 'call' }>,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
): Promise<DirectSelectorLabelCallPlan | undefined> {
  if ((expression.name !== 'label_replace' && expression.name !== 'label_join')
    || expression.arguments[0]?.kind !== 'selector'
    || runtime.state.enableDelayedNameRemoval) {return undefined;}
  const selector = expression.arguments[0];
  if (selector.kind !== 'selector') {return undefined;}
  const stringArguments: string[] = [];
  for (const argument of expression.arguments.slice(1)) {
    if (argument.kind !== 'string') {return undefined;}
    stringArguments.push(argument.value);
  }
  if (
    (expression.name === 'label_replace' && stringArguments.length !== 4) ||
    (expression.name === 'label_join' && stringArguments.length < 3)
  ) {
    return undefined;
  }
  const preparedSeries = await loadPreparedSelectorSeries(
    selector,
    start,
    end,
    step,
    context,
  );
  if (!preparedSeries) {return undefined;}
  for (const item of preparedSeries) {
    if (
      (await summarizePreparedRangeSamples(item.samples, context))
        .containsHistograms
    ) {
      return undefined;
    }
  }
  const outputLabels = transformSelectorLabels(
    runtime,
    expression.name,
    stringArguments,
    preparedSeries,
    start,
    context,
  );
  if (!outputLabels || outputLabels.length !== preparedSeries.length) {
    return undefined;
  }
  const outputKeys = uniqueSelectorLabelOutputKeys(outputLabels);
  if (!outputKeys) {return undefined;}
  return {
    expressionName: expression.name,
    preparedSeries,
    outputLabels,
    outputKeys,
    outputStepCount: Math.floor((end - start) / step) + 1,
  };
}

function transformSelectorLabels(
  runtime: PromQLRangeEvaluationContext,
  name: 'label_replace' | 'label_join',
  stringArguments: readonly string[],
  preparedSeries: readonly PreparedSelectorSeries[],
  start: number,
  context: PromQLQueryContext,
): readonly (readonly Label[])[] | undefined {
  const labelCache = labelTransformationCache(context);
  if (name === 'label_join') {
    const transformLabels =
      runtime.histogramQuantile.createLabelJoinLabelTransformer(
        stringArguments[0]!,
        stringArguments[1]!,
        stringArguments.slice(2),
        labelCache,
        context,
      );
    return preparedSeries.map((item) => transformLabels(item.labels));
  }
  const dummyVectorSamples: PromQLVectorSample[] = preparedSeries.map(
    (item) => ({
      labels: item.labels,
      timestamp: start,
      value: 0,
    }),
  );
  const functionArguments: PromQLValue[] = [
    vector(dummyVectorSamples),
    ...stringArguments.map((value) => ({ kind: 'string' as const, value })),
  ];
  const transformed = runtime.histogramQuantile.labelReplace(
    functionArguments,
    start,
    runtime.state.enableDelayedNameRemoval,
    labelCache,
    context,
  );
  return transformed.samples.length === preparedSeries.length
    ? transformed.samples.map((sample) => sample.labels)
    : undefined;
}

function uniqueSelectorLabelOutputKeys(
  outputLabels: readonly (readonly Label[])[],
): string[] | undefined {
  const outputKeys = new Array<string>(outputLabels.length);
  const seenOutputKeys = new Set<string>();
  for (let index = 0; index < outputLabels.length; index += 1) {
    const key = labelsFingerprint(outputLabels[index]!);
    if (seenOutputKeys.has(key)) {
      return undefined;
    }
    seenOutputKeys.add(key);
    outputKeys[index] = key;
  }
  return outputKeys;
}

async function findDenseSelectorLabelWindow(
  plan: DirectSelectorLabelCallPlan,
  start: number,
  step: number,
  context: PromQLQueryContext,
): Promise<number[] | undefined> {
  if (context.lookbackDeltaMs <= 0) {return undefined;}
  const sampleIndexesAtStart = new Array<number>(plan.preparedSeries.length);
  for (
    let seriesIndex = 0;
    seriesIndex < plan.preparedSeries.length;
    seriesIndex += 1
  ) {
    const samples = plan.preparedSeries[seriesIndex]!.samples;
    const sampleIndex = lowerBoundSelectorSample(samples, start);
    if (
      sampleIndex + plan.outputStepCount > samples.length ||
      samples[sampleIndex]?.timestamp !== start
    ) {
      return undefined;
    }
    sampleIndexesAtStart[seriesIndex] = sampleIndex;
  }
  return (await hasDenseSelectorLabelWindow(
    plan,
    sampleIndexesAtStart,
    start,
    step,
    context,
  ))
    ? sampleIndexesAtStart
    : undefined;
}

function lowerBoundSelectorSample(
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

async function hasDenseSelectorLabelWindow(
  plan: DirectSelectorLabelCallPlan,
  sampleIndexesAtStart: readonly number[],
  start: number,
  step: number,
  context: PromQLQueryContext,
): Promise<boolean> {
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
    for (
      let seriesIndex = 0;
      seriesIndex < plan.preparedSeries.length;
      seriesIndex += 1
    ) {
      const samples = plan.preparedSeries[seriesIndex]!.samples;
      const sample = samples[sampleIndexesAtStart[seriesIndex]! + stepIndex];
      if (!sample || sample.timestamp !== timestamp || sample.stale) {
        return false;
      }
    }
  }
  return true;
}

async function appendDenseSelectorLabelRange(
  runtime: PromQLRangeEvaluationContext,
  plan: DirectSelectorLabelCallPlan,
  sampleIndexesAtStart: readonly number[],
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
    if (plan.preparedSeries.length > 0) {
      reserveRangeResultUnits(plan.preparedSeries.length);
    }
  }
  const outputTargets = plan.preparedSeries.map((_, seriesIndex) => {
    const target = {
      labels: plan.outputLabels[seriesIndex]!,
      samples: [] as Sample[],
      lastTimestamp: Number.NaN,
    };
    series.set(plan.outputKeys[seriesIndex]!, target);
    return target;
  });
  let processedSamples = 0;
  for (
    let seriesIndex = 0;
    seriesIndex < plan.preparedSeries.length;
    seriesIndex += 1
  ) {
    const samples = plan.preparedSeries[seriesIndex]!.samples;
    let sourceIndex = sampleIndexesAtStart[seriesIndex]!;
    let timestamp = start;
    const target = outputTargets[seriesIndex]!;
    for (let stepIndex = 0; stepIndex < plan.outputStepCount; stepIndex += 1) {
      if (processedSamples > 0 && processedSamples % 16_384 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const sample = samples[sourceIndex++] as Extract<
        Sample,
        { value: number }
      >;
      target.samples.push({
        labels: target.labels,
        timestamp,
        value: sample.value,
      });
      timestamp += step;
      processedSamples += 1;
    }
  }
  context.checkTimeout(true);
}

async function appendSparseSelectorLabelRange(
  runtime: PromQLRangeEvaluationContext,
  plan: DirectSelectorLabelCallPlan,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultUnits: (units: number) => void,
): Promise<void> {
  const cursors = new Array<number>(plan.preparedSeries.length).fill(-1);
  const activeSamples = new Array<Sample | undefined>(
    plan.preparedSeries.length,
  );
  const outputTargets = new Array<RangeOutputTarget | undefined>(
    plan.preparedSeries.length,
  );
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
    const activeCount = await collectActiveSelectorLabelSamples(
      plan,
      cursors,
      activeSamples,
      timestamp,
      context,
    );
    runtime.subqueries.consumeSamples(context, activeCount);
    runtime.subqueries.consumeSamples(context, activeCount);
    if (activeCount > 0) {
      reserveRangeResultUnits(activeCount);
    }
    appendSparseSelectorLabelSamples(
      plan,
      activeSamples,
      outputTargets,
      series,
      timestamp,
    );
  }
}

async function collectActiveSelectorLabelSamples(
  plan: DirectSelectorLabelCallPlan,
  cursors: number[],
  activeSamples: (Sample | undefined)[],
  timestamp: number,
  context: PromQLQueryContext,
): Promise<number> {
  let activeCount = 0;
  for (
    let seriesIndex = 0;
    seriesIndex < plan.preparedSeries.length;
    seriesIndex += 1
  ) {
    if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const samples = plan.preparedSeries[seriesIndex]!.samples;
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
      sample &&
      !sample.stale &&
      timestamp - sample.timestamp < context.lookbackDeltaMs
    ) {
      activeSamples[seriesIndex] = sample;
      activeCount += 1;
    } else {
      activeSamples[seriesIndex] = undefined;
    }
  }
  return activeCount;
}

function appendSparseSelectorLabelSamples(
  plan: DirectSelectorLabelCallPlan,
  activeSamples: readonly (Sample | undefined)[],
  outputTargets: (RangeOutputTarget | undefined)[],
  series: RangeSeriesMap,
  timestamp: number,
): void {
  for (
    let seriesIndex = 0;
    seriesIndex < activeSamples.length;
    seriesIndex += 1
  ) {
    const sample = activeSamples[seriesIndex];
    if (!sample) {
      continue;
    }
    const target = getOrCreateRangeOutputTarget(
      series,
      outputTargets,
      seriesIndex,
      plan.outputKeys[seriesIndex]!,
      plan.outputLabels[seriesIndex]!,
      timestamp,
    );
    target.samples.push({
      labels: target.labels,
      timestamp,
      value: (sample as Extract<Sample, { value: number }>).value,
    });
  }
}

export class PromQLRangeLabelFastPathService {
  constructor(private readonly runtime: PromQLRangeEvaluationContext) {}

  async appendDirectSelectorLabelCallRangeCooperatively(
    expression: Extract<Expression, { kind: 'call' }>,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultUnits: (units: number) => void,
  ): Promise<boolean> {
    const plan = await prepareDirectSelectorLabelCallRange(
      this.runtime,
      expression,
      start,
      end,
      step,
      context,
    );
    if (!plan) {return false;}
    const sampleIndexesAtStart = await findDenseSelectorLabelWindow(
      plan,
      start,
      step,
      context,
    );
    if (sampleIndexesAtStart) {
      await appendDenseSelectorLabelRange(
        this.runtime,
        plan,
        sampleIndexesAtStart,
        start,
        step,
        context,
        series,
        reserveRangeResultUnits,
      );
      return true;
    }
    await appendSparseSelectorLabelRange(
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
