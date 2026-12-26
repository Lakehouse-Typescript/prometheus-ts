import { normalizeLabels, type Label } from '../../model/index.js';
import type { AggregateExpression } from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  isNativeHistogramSample, type FloatSample, type Sample,
} from '../../model/sample.js';
import { stableSortCooperatively } from './engine-quantile-statistics.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { isMetadataLabel } from './engine-label-matching.js';

const emptyAggregatedLabels: readonly Label[] = Object.freeze([]);
type AggregateGrouping = NonNullable<AggregateExpression['grouping']>;
type AggregateLabelCacheEntry = Readonly<{
  mode: AggregateGrouping['mode'];
  labels: readonly string[];
  result: readonly Label[];
}>;

const immutableLabelSets = new WeakSet<readonly Label[]>();
const aggregateLabelCache = new WeakMap<
  readonly Label[],
  WeakMap<object, AggregateLabelCacheEntry>
>();

function isImmutableLabelSet(labels: readonly Label[]): boolean {
  if (immutableLabelSets.has(labels)) {return true;}
  if (!Object.isFrozen(labels) || !labels.every(Object.isFrozen)) {
    return false;
  }
  immutableLabelSets.add(labels);
  return true;
}

function aggregateCacheEntryMatches(
  entry: AggregateLabelCacheEntry,
  grouping: AggregateGrouping,
): boolean {
  if (
    entry.mode !== grouping.mode ||
    entry.labels.length !== grouping.labels.length
  ) {
    return false;
  }
  for (let index = 0; index < grouping.labels.length; index += 1) {
    if (entry.labels[index] !== grouping.labels[index]) {
      return false;
    }
  }
  return true;
}

// Share normalized labels and fingerprints across series in the same group.
const singleLabelGroups = new WeakMap<AggregateGrouping, {
  name: string;
  values: Map<string, readonly Label[]>;
}>();

function groupByOneLabel(
  labels: readonly Label[],
  grouping: AggregateGrouping,
  name: string,
): readonly Label[] {
  let match: Label | undefined;
  for (const label of labels) {
    if (label.name !== name) {continue;}
    if (match) {return normalizeLabels([match, label]);}
    match = label;
  }
  if (!match) {return emptyAggregatedLabels;}
  let groups = singleLabelGroups.get(grouping);
  if (groups?.name !== name) {
    groups = { name, values: new Map() };
    singleLabelGroups.set(grouping, groups);
  }
  const cached = groups.values.get(match.value);
  if (cached) {return cached;}
  const result = normalizeLabels([match]);
  // Bound retention for high-cardinality labels on reusable expressions.
  if (groups.values.size < 1_024) {groups.values.set(match.value, result);}
  return result;
}

export function aggregateLabels(
  labels: readonly Label[],
  grouping: AggregateExpression['grouping'],
): readonly Label[] {
  if (!grouping) {return emptyAggregatedLabels;}
  const cacheable = isImmutableLabelSet(labels);
  if (cacheable && grouping.mode === 'by' && grouping.labels.length === 1) {
    return groupByOneLabel(labels, grouping, grouping.labels[0]!);
  }
  const cached = cacheable
    ? aggregateLabelCache.get(labels)?.get(grouping)
    : undefined;
  if (cached && aggregateCacheEntryMatches(cached, grouping)) {
    return cached.result;
  }
  const selected = new Set(grouping.labels);
  const result = grouping.mode === 'by'
    ? normalizeLabels(labels.filter(({ name }) => selected.has(name)))
    : normalizeLabels(labels.filter(({ name }) => !isMetadataLabel(name)
      && !selected.has(name)));
  if (cacheable) {
    const byGrouping =
      aggregateLabelCache.get(labels) ??
      new WeakMap<object, AggregateLabelCacheEntry>();
    byGrouping.set(grouping, {
      mode: grouping.mode,
      labels: [...grouping.labels],
      result,
    });
    aggregateLabelCache.set(labels, byGrouping);
  }
  return result;
}

export type CompensatedSum = { value: number; correction: number };

export type CompensatedMean = CompensatedSum & { incrementalMean: boolean };

export function createCompensatedMean(value: number): CompensatedMean {
  return { value, correction: 0, incrementalMean: false };
}

export function incrementCompensatedSum(sum: CompensatedSum, value: number): void {
  const next = sum.value + value;
  if (next === Infinity || next === -Infinity) {
    sum.value = next;
    sum.correction = 0;
    return;
  }
  if (Math.abs(sum.value) >= Math.abs(value)) {
    sum.correction += (sum.value - next) + value;
  } else {
    sum.correction += (value - next) + sum.value;
  }
  sum.value = next;
}

export function incrementCompensatedMean(mean: CompensatedMean, value: number, count: number): void {
  if (!mean.incrementalMean) {
    const previousValue = mean.value;
    const previousCorrection = mean.correction;
    incrementCompensatedSum(mean, value);
    if (mean.value !== Infinity && mean.value !== -Infinity) {return;}
    mean.incrementalMean = true;
    mean.value = previousValue / (count - 1);
    mean.correction = previousCorrection / (count - 1);
  }
  const weight = (count - 1) / count;
  mean.value *= weight;
  mean.correction *= weight;
  incrementCompensatedSum(mean, value / count);
}

export function compensatedSumValue(sum: CompensatedSum): number {
  return sum.value === Infinity || sum.value === -Infinity ? sum.value : sum.value + sum.correction;
}

export function compensatedMeanValue(mean: CompensatedMean, count: number): number {
  return mean.incrementalMean
    ? mean.value + mean.correction
    : mean.value / count + mean.correction / count;
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) {return Number.NaN;}
  const sum: CompensatedSum = { value: values[0]!, correction: 0 };
  const incrementalMean: CompensatedSum = { value: 0, correction: 0 };
  let useIncrementalMean = false;
  for (let index = 1; index < values.length; index += 1) {
    const count = index + 1;
    const value = values[index]!;
    if (!useIncrementalMean) {
      const previousValue = sum.value;
      const previousCorrection = sum.correction;
      incrementCompensatedSum(sum, value);
      if (sum.value !== Infinity && sum.value !== -Infinity) {continue;}
      useIncrementalMean = true;
      incrementalMean.value = previousValue / (count - 1);
      incrementalMean.correction = previousCorrection / (count - 1);
    }
    const q = (count - 1) / count;
    incrementalMean.value *= q;
    incrementalMean.correction *= q;
    incrementCompensatedSum(incrementalMean, value / count);
  }
  return useIncrementalMean
    ? incrementalMean.value + incrementalMean.correction
    : sum.value / values.length + sum.correction / values.length;
}

export async function meanCooperatively(values: readonly number[], context: PromQLQueryContext): Promise<number> {
  if (values.length === 0) {return Number.NaN;}
  const sum: CompensatedSum = { value: values[0]!, correction: 0 };
  const incrementalMean: CompensatedSum = { value: 0, correction: 0 };
  let useIncrementalMean = false;
  for (let index = 1; index < values.length; index += 1) {
    if (index % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const count = index + 1;
    const value = values[index]!;
    if (!useIncrementalMean) {
      const previousValue = sum.value;
      const previousCorrection = sum.correction;
      incrementCompensatedSum(sum, value);
      if (sum.value !== Infinity && sum.value !== -Infinity) {continue;}
      useIncrementalMean = true;
      incrementalMean.value = previousValue / (count - 1);
      incrementalMean.correction = previousCorrection / (count - 1);
    }
    const q = (count - 1) / count;
    incrementalMean.value *= q;
    incrementalMean.correction *= q;
    incrementCompensatedSum(incrementalMean, value / count);
  }
  return useIncrementalMean
    ? incrementalMean.value + incrementalMean.correction
    : sum.value / values.length + sum.correction / values.length;
}

export type LinearRegressionResult = Readonly<{
  slope: number;
  intercept: number;
  firstTimestamp: number;
  averageTime: number;
  averageValue: number;
}>;

export function useTopKHeap(count: number, length: number): boolean {
  return count * 4 < length;
}

export class TopKIndexSelector {
  private readonly heap: number[] = [];
  private readonly limit: number;

  constructor(
    private readonly samples: readonly Sample[],
    count: number,
    private readonly direction: number,
    private readonly onHistogram?: (labels: readonly Label[]) => void,
  ) {
    this.limit = Math.min(Math.max(0, count), samples.length);
  }

  add(sampleIndex: number): void {
    if (this.limit === 0) {return;}
    const sample = this.samples[sampleIndex]!;
    if (isNativeHistogramSample(sample)) {
      this.onHistogram?.(sample.labels);
      return;
    }
    if (this.heap.length < this.limit) {
      let index = this.heap.push(sampleIndex) - 1;
      while (index > 0) {
        const parent = (index - 1) >>> 1;
        if (this.compareRank(this.heap[parent]!, this.heap[index]!) >= 0) {break;}
        this.swap(parent, index);
        index = parent;
      }
      return;
    }
    if (this.compareRank(sampleIndex, this.heap[0]!) < 0) {
      this.heap[0] = sampleIndex;
      this.siftDownWorst(0);
    }
  }

  // Instant queries rank winners. Range queries retain their input order.
  selectedIndices(instant = true): number[] {
    return this.heap.sort(this.comparator(instant));
  }

  selectedIndicesCooperatively(
    context: PromQLQueryContext,
  ): Promise<number[]> {
    return stableSortCooperatively(
      this.heap, this.comparator(context.start === context.end), context, false,
    );
  }

  private comparator(instant: boolean) {
    return instant
      ? (left: number, right: number) => this.compareRank(left, right)
      : (left: number, right: number) => left - right;
  }

  private compareRank(leftIndex: number, rightIndex: number): number {
    // add() excludes histograms before comparing or storing an index.
    const left = this.samples[leftIndex] as FloatSample;
    const right = this.samples[rightIndex] as FloatSample;
    if (Number.isNaN(left.value)) {
      return Number.isNaN(right.value) ? leftIndex - rightIndex : 1;
    }
    if (Number.isNaN(right.value)) {return -1;}
    const difference = this.direction * (left.value - right.value);
    return difference === 0 || Number.isNaN(difference) ? leftIndex - rightIndex : difference;
  }

  private swap(left: number, right: number): void {
    const value = this.heap[left]!;
    this.heap[left] = this.heap[right]!;
    this.heap[right] = value;
  }

  private siftDownWorst(index: number): void {
    while (true) {
      const left = index * 2 + 1;
      if (left >= this.heap.length) {return;}
      const right = left + 1;
      let worse = left;
      if (right < this.heap.length && this.compareRank(this.heap[right]!, this.heap[left]!) > 0) {worse = right;}
      if (this.compareRank(this.heap[index]!, this.heap[worse]!) >= 0) {return;}
      this.swap(index, worse);
      index = worse;
    }
  }
}

export function selectTopKIndices(
  samples: readonly Sample[],
  count: number,
  direction: number,
  instant = true,
  onHistogram?: (labels: readonly Label[]) => void,
): number[] {
  if (count <= 0 || samples.length === 0) {return [];}
  const selector = new TopKIndexSelector(
    samples, count, direction, onHistogram,
  );
  for (let index = 0; index < samples.length; index += 1) {selector.add(index);}
  return selector.selectedIndices(instant);
}

export function linearRegression(
  samples: readonly FloatSample[],
  interceptTimestamp: number,
  startIndex = 0,
  endIndex = samples.length,
): LinearRegressionResult {
  const first = samples[startIndex]!;
  const firstValue = first.value;
  const sampleCount = endIndex - startIndex;
  const averageTimeState: CompensatedMean = { value: 0, correction: 0, incrementalMean: false };
  const averageValueState = createCompensatedMean(firstValue);
  let allValuesMatch = true;
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    const sample = samples[index]!;
    if (!samePromQLFloatValue(sample.value, firstValue)) {allValuesMatch = false;}
    const count = index - startIndex + 1;
    incrementCompensatedMean(averageTimeState, (sample.timestamp - first.timestamp) / 1_000, count);
    incrementCompensatedMean(averageValueState, sample.value, count);
  }
  const averageTime = compensatedMeanValue(averageTimeState, sampleCount);
  if (allValuesMatch) {
    return Number.isFinite(firstValue)
      ? { slope: 0, intercept: firstValue, firstTimestamp: first.timestamp, averageTime, averageValue: firstValue }
      : { slope: Number.NaN, intercept: Number.NaN, firstTimestamp: first.timestamp, averageTime, averageValue: Number.NaN };
  }
  const averageValue = compensatedMeanValue(averageValueState, sampleCount);
  let covariance = 0;
  let timeVariance = 0;
  for (let index = startIndex; index < endIndex; index += 1) {
    const sample = samples[index]!;
    const time = (sample.timestamp - first.timestamp) / 1_000;
    const deltaTime = time - averageTime;
    const deltaValue = sample.value - averageValue;
    covariance += deltaTime * deltaValue;
    timeVariance += deltaTime ** 2;
  }
  const slope = covariance / timeVariance;
  const targetTime = (interceptTimestamp - first.timestamp) / 1_000;
  return {
    slope,
    intercept: averageValue + slope * (targetTime - averageTime),
    firstTimestamp: first.timestamp,
    averageTime,
    averageValue,
  };
}

export async function linearRegressionCooperatively(
  samples: readonly FloatSample[],
  interceptTimestamp: number,
  context: PromQLQueryContext,
  startIndex = 0,
  endIndex = samples.length,
): Promise<LinearRegressionResult> {
  const first = samples[startIndex]!;
  const firstValue = first.value;
  const sampleCount = endIndex - startIndex;
  const averageTimeState: CompensatedMean = { value: 0, correction: 0, incrementalMean: false };
  const averageValueState = createCompensatedMean(firstValue);
  let allValuesMatch = true;
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    if ((index - startIndex) % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const sample = samples[index]!;
    if (!samePromQLFloatValue(sample.value, firstValue)) {allValuesMatch = false;}
    const count = index - startIndex + 1;
    incrementCompensatedMean(averageTimeState, (sample.timestamp - first.timestamp) / 1_000, count);
    incrementCompensatedMean(averageValueState, sample.value, count);
  }
  const averageTime = compensatedMeanValue(averageTimeState, sampleCount);
  if (allValuesMatch) {
    return Number.isFinite(firstValue)
      ? { slope: 0, intercept: firstValue, firstTimestamp: first.timestamp, averageTime, averageValue: firstValue }
      : { slope: Number.NaN, intercept: Number.NaN, firstTimestamp: first.timestamp, averageTime, averageValue: Number.NaN };
  }
  const averageValue = compensatedMeanValue(averageValueState, sampleCount);
  let covariance = 0;
  let timeVariance = 0;
  for (let index = startIndex; index < endIndex; index += 1) {
    if ((index - startIndex) > 0 && (index - startIndex) % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const sample = samples[index]!;
    const time = (sample.timestamp - first.timestamp) / 1_000;
    const deltaTime = time - averageTime;
    const deltaValue = sample.value - averageValue;
    covariance += deltaTime * deltaValue;
    timeVariance += deltaTime ** 2;
  }
  const slope = covariance / timeVariance;
  const targetTime = (interceptTimestamp - first.timestamp) / 1_000;
  return {
    slope,
    intercept: averageValue + slope * (targetTime - averageTime),
    firstTimestamp: first.timestamp,
    averageTime,
    averageValue,
  };
}

export {
  compareQuantileValues,
  quantile,
  quantileCooperatively,
  quantileFromSortedValues,
  quantileInPlace,
  quantileSelectInPlace,
} from './engine-quantile-statistics.js';
export { stableSortCooperatively };

export function samePromQLFloatValue(left: number, right: number): boolean {
  return left === right || (Number.isNaN(left) && Number.isNaN(right));
}

export type CompensatedVariance = {
  count: number;
  average: number;
  averageCorrection: number;
  sumSquaredDifferences: number;
  sumCorrection: number;
};

export function newCompensatedVariance(): CompensatedVariance {
  return { count: 0, average: 0, averageCorrection: 0, sumSquaredDifferences: 0, sumCorrection: 0 };
}

export function addCompensatedVarianceSample(variance: CompensatedVariance, value: number): void {
  variance.count += 1;
  const delta = value - (variance.average + variance.averageCorrection);
  const averageIncrement = delta / variance.count;
  const nextAverage = variance.average + averageIncrement;
  if (nextAverage === Infinity || nextAverage === -Infinity) {
    variance.averageCorrection = 0;
  } else if (Math.abs(variance.average) >= Math.abs(averageIncrement)) {
    variance.averageCorrection += (variance.average - nextAverage) + averageIncrement;
  } else {
    variance.averageCorrection += (averageIncrement - nextAverage) + variance.average;
  }
  variance.average = nextAverage;

  const squaredDifference = delta * (value - (variance.average + variance.averageCorrection));
  const nextSum = variance.sumSquaredDifferences + squaredDifference;
  if (nextSum === Infinity || nextSum === -Infinity) {
    variance.sumCorrection = 0;
  } else if (Math.abs(variance.sumSquaredDifferences) >= Math.abs(squaredDifference)) {
    variance.sumCorrection += (variance.sumSquaredDifferences - nextSum) + squaredDifference;
  } else {
    variance.sumCorrection += (squaredDifference - nextSum) + variance.sumSquaredDifferences;
  }
  variance.sumSquaredDifferences = nextSum;
}

export function compensatedPopulationVariance(variance: CompensatedVariance): number {
  return (variance.sumSquaredDifferences + variance.sumCorrection) / variance.count;
}

export function populationVarianceCompensated(values: readonly number[]): number {
  const variance = newCompensatedVariance();
  for (const value of values) {addCompensatedVarianceSample(variance, value);}
  return compensatedPopulationVariance(variance);
}

export async function populationVarianceCompensatedCooperatively(
  values: readonly number[],
  context: PromQLQueryContext,
): Promise<number> {
  const variance = newCompensatedVariance();
  for (const value of values) {
    addCompensatedVarianceSample(variance, value);
    if (variance.count % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
  return compensatedPopulationVariance(variance);
}

export function histogramCountAsNumber(count: bigint | number): number {
  return typeof count === 'bigint' ? Number(count) : count;
}

export async function yieldPromQLHistogramWork(context: PromQLQueryContext, processed: number): Promise<void> {
  if (processed % 1_024 !== 0) {return;}
  context.checkTimeout();
  await yieldToEventLoop();
  context.checkTimeout();
}
