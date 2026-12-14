import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { Expression, PromQLVectorSample } from '../ast.js';
import { labelsFingerprint } from '../../model/index.js';
import type { Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PromQLQueryContext } from './engine-query-cost.js';
import {
  applyOperator,
  matchingKey,
  removeMetricName,
  resultLabels,
} from './engine-label-matching.js';
import {
  type RangeSeriesMap,
  type RangeOutputTarget,
  type PreparedBinarySeriesPair,
  type PreparedSelectorSeries,
  summarizePreparedRangeSamples,
  loadPreparedSelectorSeries,
  getOrCreateRangeOutputTarget,
} from './engine-range-storage-common.js';


type DirectBinaryRangePlan = Readonly<{
  leftSeries: readonly PreparedSelectorSeries[];
  rightSeries: readonly PreparedSelectorSeries[];
  pairs: readonly PreparedBinarySeriesPair[];
}>;

const directBinaryRangeOperators = [
  '+',
  '-',
  '*',
  '/',
  '%',
  '^',
  'atan2',
  'bitand',
  'bitor',
  'bitxor',
];

async function prepareDirectBinaryRangePlan(
  runtime: PromQLRangeEvaluationContext,
  expression: Extract<Expression, { kind: 'binary' }>,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
): Promise<DirectBinaryRangePlan | undefined> {
  if (!isSupportedDirectBinaryRange(runtime, expression)) {return undefined;}
  if (
    expression.left.kind !== 'selector' ||
    expression.right.kind !== 'selector'
  ) {
    return undefined;
  }
  const leftSeries = await loadPreparedSelectorSeries(
    expression.left,
    start,
    end,
    step,
    context,
  );
  if (!leftSeries) {return undefined;}
  const rightSeries = await loadPreparedSelectorSeries(
    expression.right,
    start,
    end,
    step,
    context,
  );
  if (
    !rightSeries ||
    (await hasHistogramSamples([leftSeries, rightSeries], context))
  ) {
    return undefined;
  }
  const pairs = await createDirectBinaryRangePairs(
    expression,
    leftSeries,
    rightSeries,
    runtime.state.enableTypeAndUnitLabels,
    context,
  );
  return pairs ? { leftSeries, rightSeries, pairs } : undefined;
}

function isSupportedDirectBinaryRange(
  runtime: PromQLRangeEvaluationContext,
  expression: Extract<Expression, { kind: 'binary' }>,
): boolean {
  const matching = expression.vectorMatching;
  const supportedMatching =
    matching === undefined ||
    (matching.cardinality !== 'one-to-many' &&
      matching.fillValues === undefined);
  return directBinaryRangeOperators.includes(expression.operator)
    && !expression.bool
    && supportedMatching
    && expression.left.kind === 'selector'
    && expression.right.kind === 'selector'
    && !runtime.state.enableDelayedNameRemoval;
}

async function hasHistogramSamples(
  candidates: readonly (readonly PreparedSelectorSeries[])[],
  context: PromQLQueryContext,
): Promise<boolean> {
  for (const series of candidates) {
    for (const item of series) {
      if (
        (await summarizePreparedRangeSamples(item.samples, context))
          .containsHistograms
      ) {
        return true;
      }
    }
  }
  return false;
}

async function createDirectBinaryRangePairs(
  expression: Extract<Expression, { kind: 'binary' }>,
  leftSeries: readonly PreparedSelectorSeries[],
  rightSeries: readonly PreparedSelectorSeries[],
  dropTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
): Promise<PreparedBinarySeriesPair[] | undefined> {
  const rightIndexesByKey = await createDirectBinaryRightIndexes(
    rightSeries,
    expression.vectorMatching,
    dropTypeAndUnitLabels,
    context,
  );
  if (!rightIndexesByKey) {return undefined;}
  return createDirectBinaryPairs(
    expression,
    leftSeries,
    rightSeries,
    rightIndexesByKey,
    dropTypeAndUnitLabels,
    context,
  );
}

async function createDirectBinaryRightIndexes(
  rightSeries: readonly PreparedSelectorSeries[],
  matching: Extract<Expression, { kind: 'binary' }>['vectorMatching'],
  dropTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
): Promise<Map<string, number> | undefined> {
  const indexes = new Map<string, number>();
  for (let index = 0; index < rightSeries.length; index += 1) {
    if (index > 0 && index % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const labels = rightSeries[index]!.labels;
    const key = matching
      ? matchingKey(labels, matching, dropTypeAndUnitLabels)
      : labelsFingerprint(removeMetricName(labels, dropTypeAndUnitLabels));
    if (indexes.has(key)) {return undefined;}
    indexes.set(key, index);
  }
  return indexes;
}

async function createDirectBinaryPairs(
  expression: Extract<Expression, { kind: 'binary' }>,
  leftSeries: readonly PreparedSelectorSeries[],
  rightSeries: readonly PreparedSelectorSeries[],
  rightIndexesByKey: ReadonlyMap<string, number>,
  dropTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
): Promise<PreparedBinarySeriesPair[] | undefined> {
  const vectorMatching = expression.vectorMatching;
  const manyToOne = vectorMatching?.cardinality === 'many-to-one';
  const seenLeftKeys = new Set<string>();
  const seenOutputKeys = new Set<string>();
  const pairs: PreparedBinarySeriesPair[] = [];
  for (let leftIndex = 0; leftIndex < leftSeries.length; leftIndex += 1) {
    if (leftIndex > 0 && leftIndex % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const left = leftSeries[leftIndex]!;
    const matchKey = vectorMatching
      ? matchingKey(left.labels, vectorMatching, dropTypeAndUnitLabels)
      : labelsFingerprint(removeMetricName(left.labels, dropTypeAndUnitLabels));
    if (!manyToOne && seenLeftKeys.has(matchKey)) {return undefined;}
    seenLeftKeys.add(matchKey);
    const rightIndex = rightIndexesByKey.get(matchKey);
    if (rightIndex === undefined) {continue;}
    const right = rightSeries[rightIndex]!;
    const labels = vectorMatching
      ? resultLabels(
        left.samples[0] as PromQLVectorSample,
        right.samples[0] as PromQLVectorSample,
        vectorMatching,
        expression.operator,
        expression.bool,
        false,
        dropTypeAndUnitLabels,
      )
      : removeMetricName(left.labels, dropTypeAndUnitLabels);
    const key = labelsFingerprint(labels);
    if (seenOutputKeys.has(key)) {return undefined;}
    seenOutputKeys.add(key);
    pairs.push({ key, labels, leftIndex, rightIndex });
  }
  return pairs;
}

async function appendDirectBinaryRangePlan(
  runtime: PromQLRangeEvaluationContext,
  plan: DirectBinaryRangePlan,
  expression: Extract<Expression, { kind: 'binary' }>,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
  series: RangeSeriesMap,
  reserveRangeResultSample: (sample: Sample) => void,
): Promise<void> {
  const leftCursors = new Array<number>(plan.leftSeries.length).fill(-1);
  const rightCursors = new Array<number>(plan.rightSeries.length).fill(-1);
  const leftActive = new Array<Sample | undefined>(plan.leftSeries.length);
  const rightActive = new Array<Sample | undefined>(plan.rightSeries.length);
  const outputTargets = new Array<RangeOutputTarget | undefined>(
    plan.pairs.length,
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
    const leftSampleCount = await collectActiveBinarySamples(
      plan.leftSeries,
      leftCursors,
      leftActive,
      timestamp,
      context,
    );
    runtime.subqueries.consumeSamples(context, leftSampleCount);
    const rightSampleCount = await collectActiveBinarySamples(
      plan.rightSeries,
      rightCursors,
      rightActive,
      timestamp,
      context,
    );
    runtime.subqueries.consumeSamples(context, rightSampleCount);
    const activePairIndexes = selectActiveBinaryPairs(
      plan.pairs,
      leftActive,
      rightActive,
    );
    runtime.subqueries.consumeSamples(context, activePairIndexes.length);
    appendActiveBinarySamples(
      expression,
      plan,
      leftActive,
      rightActive,
      outputTargets,
      activePairIndexes,
      series,
      timestamp,
      reserveRangeResultSample,
    );
  }
}

async function collectActiveBinarySamples(
  candidates: readonly PreparedSelectorSeries[],
  cursors: number[],
  activeSamples: (Sample | undefined)[],
  timestamp: number,
  context: PromQLQueryContext,
): Promise<number> {
  let activeCount = 0;
  for (let index = 0; index < candidates.length; index += 1) {
    if (index > 0 && index % 1_024 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const samples = candidates[index]!.samples;
    let sampleIndex = cursors[index]!;
    while (
      sampleIndex + 1 < samples.length &&
      samples[sampleIndex + 1]!.timestamp <= timestamp
    ) {
      sampleIndex += 1;
    }
    cursors[index] = sampleIndex;
    const sample = samples[sampleIndex];
    if (
      sample &&
      !sample.stale &&
      timestamp - sample.timestamp < context.lookbackDeltaMs
    ) {
      activeSamples[index] = sample;
      activeCount += 1;
    } else {
      activeSamples[index] = undefined;
    }
  }
  return activeCount;
}

function selectActiveBinaryPairs(
  pairs: readonly PreparedBinarySeriesPair[],
  leftActive: readonly (Sample | undefined)[],
  rightActive: readonly (Sample | undefined)[],
): number[] {
  const activeIndexes: number[] = [];
  for (let pairIndex = 0; pairIndex < pairs.length; pairIndex += 1) {
    const pair = pairs[pairIndex]!;
    if (leftActive[pair.leftIndex] && rightActive[pair.rightIndex]) {
      activeIndexes.push(pairIndex);
    }
  }
  return activeIndexes;
}

function appendActiveBinarySamples(
  expression: Extract<Expression, { kind: 'binary' }>,
  plan: DirectBinaryRangePlan,
  leftActive: readonly (Sample | undefined)[],
  rightActive: readonly (Sample | undefined)[],
  outputTargets: (RangeOutputTarget | undefined)[],
  activePairIndexes: readonly number[],
  series: RangeSeriesMap,
  timestamp: number,
  reserveRangeResultSample: (sample: Sample) => void,
): void {
  for (const pairIndex of activePairIndexes) {
    const pair = plan.pairs[pairIndex]!;
    const target = getOrCreateRangeOutputTarget(
      series,
      outputTargets,
      pairIndex,
      pair.key,
      pair.labels,
      timestamp,
    );
    const leftSample = leftActive[pair.leftIndex] as Extract<
      Sample,
      { value: number }
    >;
    const rightSample = rightActive[pair.rightIndex] as Extract<
      Sample,
      { value: number }
    >;
    const outputSample: Sample = {
      labels: pair.labels,
      timestamp,
      value: applyOperator(
        expression.operator,
        leftSample.value,
        rightSample.value,
      ),
    };
    target.samples.push(outputSample);
    target.lastTimestamp = timestamp;
    reserveRangeResultSample(outputSample);
  }
}

export class PromQLRangeSelectorBinaryFastPathService {
  constructor(private readonly runtime: PromQLRangeEvaluationContext) {}

  async appendDirectSelectorBinaryRangeCooperatively(
    expression: Extract<Expression, { kind: 'binary' }>,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
  ): Promise<boolean> {
    const plan = await prepareDirectBinaryRangePlan(
      this.runtime,
      expression,
      start,
      end,
      step,
      context,
    );
    if (!plan) {return false;}
    await appendDirectBinaryRangePlan(
      this.runtime,
      plan,
      expression,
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
