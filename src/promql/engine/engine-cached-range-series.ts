import type { PromQLVector } from '../ast.js';
import { isNativeHistogramSample, type Sample } from '../../model/sample.js';
import type {
  CachedRangeSelectorSeries,
  CachedSimpleRangeAlignedAggregatePlan,
  CachedSimpleRangeAggregatePlan,
  CachedSimpleRangeFunctionName,
} from './engine-query-cost.js';
import {
  incrementCompensatedMean,
  incrementCompensatedSum,
  compensatedMeanValue,
  type CompensatedSum,
  type CompensatedMean,
} from './engine-statistics.js';
import { withDropMetricNameMarker } from './engine-query-context.js';
import { vector } from './engine-label-matching.js';

type CachedRollingSumState = {
  startIndex: number;
  endIndex: number;
  sum: CompensatedSum;
  minValue: number;
  maxValue: number;
  updates: number;
  unsupported: boolean;
};

type CachedSimpleRangeAggregateWindowState = {
  sampleTimestamps: readonly number[];
  lastRangeStart: number | undefined;
  lastRangeEnd: number | undefined;
  lastSamplesRead: number;
  activeGroupIndexes: number[];
};

const cachedRollingSumStates = new WeakMap<CachedRangeSelectorSeries, CachedRollingSumState>();
const cachedSimpleRangeAggregateWindowStates = new WeakMap<
  CachedSimpleRangeAggregatePlan,
  CachedSimpleRangeAggregateWindowState
>();

type AlignedSimpleRangeKind = 'sum' | 'min' | 'max' | 'count';

type AlignedSimpleRangeAccumulator = {
  kind: AlignedSimpleRangeKind;
  groupValues: Float64Array[];
  corrections: Float64Array[];
  minimumValues: Float64Array[];
  maximumValues: Float64Array[];
  seriesCounts: number[];
};

function alignedSimpleRangeKind(
  name: CachedSimpleRangeFunctionName,
  operator: CachedSimpleRangeAggregatePlan['operator'],
): AlignedSimpleRangeKind | undefined {
  if (operator === 'sum' && (name === 'sum_over_time' || name === 'avg_over_time')) {return 'sum';}
  if (operator === 'min' && name === 'min_over_time') {return 'min';}
  if (operator === 'max' && name === 'max_over_time') {return 'max';}
  if (operator === 'sum' && (name === 'count_over_time' || name === 'present_over_time')) {return 'count';}
  return undefined;
}

function createAlignedSimpleRangeAccumulator(
  kind: AlignedSimpleRangeKind,
  groupCount: number,
  sampleCount: number,
): AlignedSimpleRangeAccumulator {
  return {
    kind,
    groupValues: kind === 'sum' ? Array.from({ length: groupCount }, () => new Float64Array(sampleCount)) : [],
    corrections: kind === 'sum' ? Array.from({ length: groupCount }, () => new Float64Array(sampleCount)) : [],
    minimumValues: kind === 'min'
      ? Array.from({ length: groupCount }, () => new Float64Array(sampleCount).fill(Infinity))
      : [],
    maximumValues: kind === 'max'
      ? Array.from({ length: groupCount }, () => new Float64Array(sampleCount).fill(-Infinity))
      : [],
    seriesCounts: new Array<number>(groupCount).fill(0),
  };
}

function accumulateAlignedSimpleRangeSample(
  accumulator: AlignedSimpleRangeAccumulator,
  groupIndex: number,
  sampleIndex: number,
  sample: Sample,
): boolean {
  if (accumulator.kind === 'count') {return true;}
  if (isNativeHistogramSample(sample) || !Number.isFinite(sample.value)) {return false;}
  if (accumulator.kind === 'sum') {
    if (sample.value < 0) {return false;}
    const sums = accumulator.groupValues[groupIndex]!;
    const corrections = accumulator.corrections[groupIndex]!;
    const previous = sums[sampleIndex]!;
    const next = previous + sample.value;
    if (!Number.isFinite(next)) {return false;}
    const correction = Math.abs(previous) >= Math.abs(sample.value)
      ? corrections[sampleIndex]! + ((previous - next) + sample.value)
      : corrections[sampleIndex]! + ((sample.value - next) + previous);
    if (!Number.isFinite(correction)) {return false;}
    sums[sampleIndex] = next;
    corrections[sampleIndex] = correction;
    return true;
  }
  if (accumulator.kind === 'min') {
    const values = accumulator.minimumValues[groupIndex]!;
    values[sampleIndex] = Math.min(values[sampleIndex]!, sample.value);
    return true;
  }
  const values = accumulator.maximumValues[groupIndex]!;
  values[sampleIndex] = Math.max(values[sampleIndex]!, sample.value);
  return true;
}

function accumulateAlignedSimpleRangeSeries(
  accumulator: AlignedSimpleRangeAccumulator,
  item: CachedRangeSelectorSeries,
  referenceSamples: readonly Sample[],
  groupIndex: number,
  processedSamples: { count: number },
  checkTimeout: () => void,
): boolean {
  if (item.samples.length !== referenceSamples.length) {return false;}
  for (let sampleIndex = 0; sampleIndex < item.samples.length; sampleIndex += 1) {
    if ((processedSamples.count++ & 0xfff) === 0) {checkTimeout();}
    const sample = item.samples[sampleIndex]!;
    if (sample.timestamp !== referenceSamples[sampleIndex]!.timestamp
      || !accumulateAlignedSimpleRangeSample(accumulator, groupIndex, sampleIndex, sample)) {return false;}
  }
  return true;
}

function finalizeAlignedSimpleRangeSums(accumulator: AlignedSimpleRangeAccumulator): boolean {
  for (let groupIndex = 0; groupIndex < accumulator.groupValues.length; groupIndex += 1) {
    const values = accumulator.groupValues[groupIndex]!;
    const corrections = accumulator.corrections[groupIndex]!;
    for (let sampleIndex = 0; sampleIndex < values.length; sampleIndex += 1) {
      values[sampleIndex] = values[sampleIndex]! + corrections[sampleIndex]!;
      if (!Number.isFinite(values[sampleIndex])) {return false;}
    }
  }
  return true;
}

export function createAlignedSimpleRangeAggregatePlan(
  name: CachedSimpleRangeFunctionName,
  operator: CachedSimpleRangeAggregatePlan['operator'],
  series: readonly CachedRangeSelectorSeries[],
  groupIndexes: readonly number[],
  groupCount: number,
  checkTimeout: () => void,
): CachedSimpleRangeAlignedAggregatePlan | undefined {
  const referenceSamples = series[0]?.samples;
  if (!referenceSamples || referenceSamples.length === 0 || groupCount === 0
    || series.length * referenceSamples.length > 262_144
    || groupCount * referenceSamples.length > 262_144) {return undefined;}
  const kind = alignedSimpleRangeKind(name, operator);
  if (!kind) {return undefined;}
  const accumulator = createAlignedSimpleRangeAccumulator(kind, groupCount, referenceSamples.length);
  const processedSamples = { count: 0 };
  for (let seriesIndex = 0; seriesIndex < series.length; seriesIndex += 1) {
    const item = series[seriesIndex]!;
    const groupIndex = groupIndexes[seriesIndex];
    if (groupIndex === undefined || groupIndex < 0 || groupIndex >= groupCount) {return undefined;}
    accumulator.seriesCounts[groupIndex] = accumulator.seriesCounts[groupIndex]! + 1;
    if (!accumulateAlignedSimpleRangeSeries(accumulator, item, referenceSamples, groupIndex, processedSamples, checkTimeout)) {
      return undefined;
    }
  }
  if (kind === 'sum' && !finalizeAlignedSimpleRangeSums(accumulator)) {return undefined;}
  return {
    referenceSamples,
    groupValues: accumulator.groupValues,
    minimumValues: accumulator.minimumValues,
    maximumValues: accumulator.maximumValues,
    seriesCounts: accumulator.seriesCounts,
    windowStartIndex: 0,
    windowEndIndex: 0,
  };
}

export function cachedSimpleRangeAggregateWindowState(
  aggregate: CachedSimpleRangeAggregatePlan,
  series: readonly CachedRangeSelectorSeries[],
): CachedSimpleRangeAggregateWindowState {
  const cached = cachedSimpleRangeAggregateWindowStates.get(aggregate);
  if (cached) {return cached;}
  let sampleTimestamps: number[];
  if (aggregate.aligned) {
    sampleTimestamps = aggregate.aligned.referenceSamples.map((sample) => sample.timestamp);
  } else {
    const timestamps = new Set<number>();
    for (const item of series) {
      for (const sample of item.samples) {timestamps.add(sample.timestamp);}
    }
    sampleTimestamps = [...timestamps].sort((left, right) => left - right);
  }
  const state: CachedSimpleRangeAggregateWindowState = {
    sampleTimestamps,
    lastRangeStart: undefined,
    lastRangeEnd: undefined,
    lastSamplesRead: 0,
    activeGroupIndexes: [],
  };
  cachedSimpleRangeAggregateWindowStates.set(aggregate, state);
  return state;
}

export function canReuseCachedSimpleRangeAggregate(
  state: CachedSimpleRangeAggregateWindowState | undefined,
  rangeStart: number,
  rangeEnd: number,
): state is CachedSimpleRangeAggregateWindowState {
  return state !== undefined
    && state.lastRangeStart !== undefined
    && state.lastRangeEnd !== undefined
    && !hasSampleTimestampCrossed(state.sampleTimestamps, state.lastRangeStart, rangeStart)
    && !hasSampleTimestampCrossed(state.sampleTimestamps, state.lastRangeEnd, rangeEnd);
}

export function resetCachedSimpleRangeAggregate(aggregate: CachedSimpleRangeAggregatePlan): void {
  for (const group of aggregate.groups) {
    group.sum.value = 0;
    group.sum.correction = 0;
    group.count = 0;
    group.extreme = Number.NaN;
    group.dropName = false;
  }
}

export function hasSampleTimestampCrossed(
  timestamps: readonly number[],
  previous: number,
  current: number,
): boolean {
  if (current < previous) {return true;}
  let low = 0;
  let high = timestamps.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (timestamps[middle]! <= previous) {low = middle + 1;}
    else {high = middle;}
  }
  return low < timestamps.length && timestamps[low]! <= current;
}

export function cachedSimpleAggregateVector(
  aggregate: CachedSimpleRangeAggregatePlan,
  activeGroupIndexes: readonly number[],
  timestamp: number,
): PromQLVector {
  return vector(activeGroupIndexes.map((groupIndex) => {
    const group = aggregate.groups[groupIndex]!;
    return withDropMetricNameMarker({
      labels: group.labels,
      timestamp,
      value: cachedSimpleAggregateValue(aggregate, group),
    }, group.dropName);
  }));
}

export function updateCachedSimpleRangeAggregate(
  aggregate: CachedSimpleRangeAggregatePlan,
  seriesIndex: number,
  value: number,
  activeGroupIndexes: number[],
  delayedNameRemoval: boolean,
): void {
  const groupIndex = aggregate.groupIndexes[seriesIndex]!;
  const group = aggregate.groups[groupIndex]!;
  if (group.count === 0) {activeGroupIndexes.push(groupIndex);}
  group.count += 1;
  group.dropName ||= delayedNameRemoval;
  if (aggregate.operator === 'sum') {
    incrementCompensatedSum(group.sum, value);
    return;
  }
  if (Number.isNaN(value)) {return;}
  if (Number.isNaN(group.extreme)) {group.extreme = value;}
  else if (aggregate.operator === 'min') {group.extreme = Math.min(group.extreme, value);}
  else {group.extreme = Math.max(group.extreme, value);}
}

export function cachedSimpleAggregateValue(
  aggregate: CachedSimpleRangeAggregatePlan,
  group: CachedSimpleRangeAggregatePlan['groups'][number],
): number {
  if (aggregate.operator !== 'sum') {return group.extreme;}
  if (group.sum.value === Infinity || group.sum.value === -Infinity) {return group.sum.value;}
  return group.sum.value + group.sum.correction;
}

export function advanceCachedSimpleRangeSeries(
  series: CachedRangeSelectorSeries,
  rangeStart: number,
  rangeEnd: number,
): number {
  while (series.endIndex < series.samples.length
    && series.samples[series.endIndex]!.timestamp <= rangeEnd) {series.endIndex += 1;}
  while (series.startIndex < series.endIndex
    && series.samples[series.startIndex]!.timestamp <= rangeStart) {series.startIndex += 1;}
  return series.endIndex - series.startIndex;
}

export function cachedSmallSimpleRangeValue(
  name: 'sum_over_time' | 'avg_over_time',
  samples: readonly Sample[],
  startIndex: number,
  endIndex: number,
): number | undefined {
  const sampleCount = endIndex - startIndex;
  if (sampleCount === 1) {
    const sample = samples[startIndex]!;
    if (isNativeHistogramSample(sample)) {return undefined;}
    if (name === 'sum_over_time' && sample.value === 0) {return 0;}
    return sample.value / 1 + 0;
  }
  if (name === 'sum_over_time') {
    const sum: CompensatedSum = { value: 0, correction: 0 };
    for (let index = startIndex; index < endIndex; index += 1) {
      const sample = samples[index]!;
      if (isNativeHistogramSample(sample)) {return undefined;}
      incrementCompensatedSum(sum, sample.value);
    }
    return sum.value === Infinity || sum.value === -Infinity ? sum.value : sum.value + sum.correction;
  }
  let mean: CompensatedMean | undefined;
  for (let index = startIndex; index < endIndex; index += 1) {
    const sample = samples[index]!;
    if (isNativeHistogramSample(sample)) {return undefined;}
    if (mean === undefined) {mean = { value: sample.value, correction: 0, incrementalMean: false };}
    else {incrementCompensatedMean(mean, sample.value, index - startIndex + 1);}
  }
  return compensatedMeanValue(mean!, endIndex - startIndex);
}

function applyCachedRollingSumSample(
  state: CachedRollingSumState,
  sample: Sample,
  direction: 1 | -1,
): boolean {
  if (
    isNativeHistogramSample(sample) ||
    !Number.isFinite(sample.value) ||
    sample.value < 0
  ) {
    return false;
  }
  if (direction > 0 && sample.value > 0) {
    state.minValue = Math.min(state.minValue, sample.value);
    state.maxValue = Math.max(state.maxValue, sample.value);
    if (state.maxValue / state.minValue > 1_000_000) {return false;}
  }
  incrementCompensatedSum(state.sum, direction * sample.value);
  return Number.isFinite(state.sum.value) && Number.isFinite(state.sum.correction);
}

function recomputeCachedRollingSum(
  state: CachedRollingSumState,
  series: CachedRangeSelectorSeries,
): boolean {
  state.sum = { value: 0, correction: 0 };
  state.minValue = Infinity;
  state.maxValue = 0;
  for (let index = state.startIndex; index < state.endIndex; index += 1) {
    if (!applyCachedRollingSumSample(state, series.samples[index]!, 1)) {return false;}
  }
  state.updates = 0;
  return true;
}

function cachedRollingFiniteSumValue(series: CachedRangeSelectorSeries): number | undefined {
  let state = cachedRollingSumStates.get(series);
  if (!state) {
    state = {
      startIndex: series.startIndex,
      endIndex: series.endIndex,
      sum: { value: 0, correction: 0 },
      minValue: Infinity,
      maxValue: 0,
      updates: 0,
      unsupported: false,
    };
    if (!recomputeCachedRollingSum(state, series)) {state.unsupported = true;}
    cachedRollingSumStates.set(series, state);
  } else if (!state.unsupported) {
    if (series.startIndex < state.startIndex || series.endIndex < state.endIndex) {
      state.unsupported = true;
    } else {
      for (let index = state.startIndex; index < series.startIndex; index += 1) {
        if (!applyCachedRollingSumSample(state, series.samples[index]!, -1)) {state.unsupported = true; break;}
      }
      for (let index = state.endIndex; !state.unsupported && index < series.endIndex; index += 1) {
        if (!applyCachedRollingSumSample(state, series.samples[index]!, 1)) {state.unsupported = true; break;}
      }
      state.startIndex = series.startIndex;
      state.endIndex = series.endIndex;
      state.updates += 1;
      if (!state.unsupported && state.updates >= 32 && !recomputeCachedRollingSum(state, series)) {
        state.unsupported = true;
      }
    }
  }
  if (state.unsupported) {return undefined;}
  const value = state.sum.value === Infinity || state.sum.value === -Infinity
    ? state.sum.value
    : state.sum.value + state.sum.correction;
  return Number.isFinite(value) ? value : undefined;
}

export function cachedRollingSumValue(series: CachedRangeSelectorSeries): number | undefined {
  const value = cachedRollingFiniteSumValue(series);
  return value !== undefined && value > 0 ? value : undefined;
}

export function cachedRollingAverageValue(series: CachedRangeSelectorSeries, sampleCount: number): number | undefined {
  if (sampleCount <= 0) {return undefined;}
  const sum = cachedRollingFiniteSumValue(series);
  if (sum === undefined) {return undefined;}
  const average = sum / sampleCount;
  return Number.isFinite(average) ? average : undefined;
}

