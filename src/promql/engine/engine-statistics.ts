import { normalizeLabels, type Label } from '../../model/index.js';
import type { AggregateExpression } from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type FloatSample } from '../../model/sample.js';
import { type PromQLQueryContext } from './engine-query-cost.js';

const emptyAggregatedLabels: readonly Label[] = Object.freeze([]);
const aggregateLabelCache = new WeakMap<readonly Label[], Map<string, readonly Label[]>>();

export function aggregateLabels(
  labels: readonly Label[],
  grouping: AggregateExpression['grouping'],
  dropTypeAndUnitLabels = false,
): readonly Label[] {
  if (!grouping) {return emptyAggregatedLabels;}
  const cacheable = Object.isFrozen(labels) && labels.every(Object.isFrozen);
  const cacheKey = cacheable ? JSON.stringify([grouping.mode, grouping.labels, dropTypeAndUnitLabels]) : '';
  const cached = cacheable ? aggregateLabelCache.get(labels) : undefined;
  if (cached?.has(cacheKey)) {return cached.get(cacheKey)!;}
  const selected = new Set(grouping.labels);
  const result = grouping.mode === 'by'
    ? normalizeLabels(labels.filter(({ name }) => selected.has(name)))
    : normalizeLabels(labels.filter(({ name }) => name !== '__name__'
      && (!dropTypeAndUnitLabels || (name !== '__type__' && name !== '__unit__'))
      && !selected.has(name)));
  if (cacheable) {
    const entries = cached ?? new Map<string, readonly Label[]>();
    if (entries.size >= 4) {entries.clear();}
    entries.set(cacheKey, result);
    aggregateLabelCache.set(labels, entries);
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

export class TopKIndexSelector {
  private readonly heap: number[] = [];
  private readonly limit: number;

  constructor(
    private readonly samples: readonly FloatSample[],
    count: number,
    private readonly direction: number,
  ) {
    this.limit = Math.min(Math.max(0, count), samples.length);
  }

  add(sampleIndex: number): void {
    if (this.limit === 0) {return;}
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

  selectedIndices(): number[] {
    return this.heap.sort((left, right) => this.compareRank(left, right));
  }

  private compareRank(leftIndex: number, rightIndex: number): number {
    const left = this.samples[leftIndex]!;
    const right = this.samples[rightIndex]!;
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
  samples: readonly FloatSample[],
  count: number,
  direction: number,
): number[] {
  if (count <= 0 || samples.length === 0) {return [];}
  const selector = new TopKIndexSelector(samples, count, direction);
  for (let index = 0; index < samples.length; index += 1) {selector.add(index);}
  return selector.selectedIndices();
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

export function quantile(q: number, values: readonly number[]): number {
  if (Number.isNaN(q) || values.length === 0) {return Number.NaN;}
  if (q < 0) {return -Infinity;}
  if (q > 1) {return Infinity;}
  const sorted = [...values].sort((left, right) => {
    if (Number.isNaN(left)) {return Number.isNaN(right) ? 0 : -1;}
    if (Number.isNaN(right)) {return 1;}
    if (left < right) {return -1;}
    if (left > right) {return 1;}
    return 0;
  });
  if (sorted.length === 1) {return sorted[0]!;}
  const rank = q * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = sorted[lower]!;
  const high = sorted[upper]!;
  const weight = rank - lower;
  if (weight === 0) {return low;}
  if (low === high && Object.is(low, high)) {return low;}
  return low * (1 - weight) + high * weight;
}

export async function stableSortCooperatively<T>(
  values: T[],
  compare: (left: T, right: T) => number,
  context: PromQLQueryContext,
  preserveInput = true,
): Promise<T[]> {
  let source = preserveInput ? [...values] : values;
  if (source.length < 2) {return source;}
  let destination = new Array<T>(source.length);
  let processed = 0;
  const checkpoint = (): Promise<void> | undefined => {
    processed += 1;
    if (processed % 1_024 !== 0) {return undefined;}
    context.checkTimeout();
    return yieldToEventLoop().then(() => context.checkTimeout());
  };

  for (let width = 1; width < source.length; width *= 2) {
    for (let start = 0; start < source.length; start += width * 2) {
      const middle = Math.min(start + width, source.length);
      const end = Math.min(start + width * 2, source.length);
      let leftIndex = start;
      let rightIndex = middle;
      let outputIndex = start;
      while (leftIndex < middle && rightIndex < end) {
        const yielding = checkpoint();
        if (yielding) {await yielding;}
        const order = compare(source[leftIndex]!, source[rightIndex]!);
        if (Number.isNaN(order) || order <= 0) {
          destination[outputIndex] = source[leftIndex]!;
          leftIndex += 1;
        } else {
          destination[outputIndex] = source[rightIndex]!;
          rightIndex += 1;
        }
        outputIndex += 1;
      }
      while (leftIndex < middle) {
        const yielding = checkpoint();
        if (yielding) {await yielding;}
        destination[outputIndex] = source[leftIndex]!;
        leftIndex += 1;
        outputIndex += 1;
      }
      while (rightIndex < end) {
        const yielding = checkpoint();
        if (yielding) {await yielding;}
        destination[outputIndex] = source[rightIndex]!;
        rightIndex += 1;
        outputIndex += 1;
      }
    }
    [source, destination] = [destination, source];
  }
  return source;
}

export async function quantileCooperatively(
  q: number,
  values: number[],
  context: PromQLQueryContext,
): Promise<number> {
  if (Number.isNaN(q) || values.length === 0) {return Number.NaN;}
  if (q < 0) {return -Infinity;}
  if (q > 1) {return Infinity;}
  const sorted = await stableSortCooperatively(values, (left, right) => {
    if (Number.isNaN(left)) {return Number.isNaN(right) ? 0 : -1;}
    if (Number.isNaN(right)) {return 1;}
    if (left < right) {return -1;}
    if (left > right) {return 1;}
    return 0;
  }, context, false);
  if (sorted.length === 1) {return sorted[0]!;}
  const rank = q * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = sorted[lower]!;
  const high = sorted[upper]!;
  const weight = rank - lower;
  if (weight === 0) {return low;}
  if (low === high && Object.is(low, high)) {return low;}
  return low * (1 - weight) + high * weight;
}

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
