import type { PromQLCachedRegressionRangeContext } from './engine-runtime.js';
import type { PromQLVector, PromQLVectorSample } from '../ast.js';
import { isNativeHistogramSample, type FloatSample } from '../../model/sample.js';
import { type PromQLQueryContext, type CachedRangeSelectorSeries, type CachedRegressionRangeCall } from './engine-query-cost.js';
import { createCompensatedMean, incrementCompensatedMean, compensatedMeanValue, linearRegression, type CompensatedMean } from './engine-statistics.js';
import { withDropMetricNameMarker } from './engine-query-context.js';
import { removeMetricName, vector } from './engine-label-matching.js';
import {
  advanceCachedSimpleRangeSeries,
  cachedSimpleAggregateValue,
  cachedSimpleAggregateVector,
  resetCachedSimpleRangeAggregate,
  updateCachedSimpleRangeAggregate,
} from './engine-cached-range-series.js';

type RollingRegressionMoments = {
  startIndex: number;
  endIndex: number;
  anchorTimestamp: number;
  anchorValue: number;
  count: number;
  averageTime: number;
  averageOffset: number;
  timeVariance: number;
  covariance: number;
  windowUpdates: number;
  constantSinceIndex: number;
  lastValue: number;
};

const rollingRegressionMomentsBySeries = new WeakMap<CachedRangeSelectorSeries, RollingRegressionMoments | null>();

function addRegressionMoment(
  state: RollingRegressionMoments, sample: FloatSample, index: number,
): boolean {
  // Center values so small increments survive rounding at large baselines.
  // Use the two-pass regression for large swings, as in aligned regression.
  const offset = sample.value - state.anchorValue;
  if (!Number.isFinite(offset) || Math.abs(offset) > 2 ** 26) {return false;}
  // A drop to a much smaller scale can erase the new values entirely.
  const recovered = state.anchorValue + offset;
  if (Math.abs(recovered - sample.value) > Math.abs(sample.value) * 1e-12) {
    return false;
  }
  const time = (sample.timestamp - state.anchorTimestamp) / 1_000;
  if (!Number.isFinite(time)) {return false;}
  const nextCount = state.count + 1;
  const timeDelta = time - state.averageTime;
  const valueDelta = offset - state.averageOffset;
  const nextAverageTime = state.averageTime + timeDelta / nextCount;
  const nextAverageOffset = state.averageOffset + valueDelta / nextCount;
  const nextTimeVariance = state.timeVariance + timeDelta * (time - nextAverageTime);
  const nextCovariance =
    state.covariance + timeDelta * (offset - nextAverageOffset);
  if (![nextAverageTime, nextAverageOffset, nextTimeVariance, nextCovariance]
    .every(Number.isFinite)) {return false;}
  if (state.count === 0 || sample.value !== state.lastValue) {
    state.constantSinceIndex = index;
  }
  state.lastValue = sample.value;
  state.count = nextCount;
  state.averageTime = nextAverageTime;
  state.averageOffset = nextAverageOffset;
  state.timeVariance = nextTimeVariance;
  state.covariance = nextCovariance;
  return true;
}

function removeRegressionMoment(state: RollingRegressionMoments, sample: FloatSample): boolean {
  if (state.count <= 0 || !Number.isFinite(sample.value)) {return false;}
  const time = (sample.timestamp - state.anchorTimestamp) / 1_000;
  const nextCount = state.count - 1;
  if (nextCount === 0) {
    state.count = 0;
    state.averageTime = 0;
    state.averageOffset = 0;
    state.timeVariance = 0;
    state.covariance = 0;
    return true;
  }
  const nextAverageTime = (state.count * state.averageTime - time) / nextCount;
  const offset = sample.value - state.anchorValue;
  const nextAverageOffset =
    (state.count * state.averageOffset - offset) / nextCount;
  const nextTimeVariance = state.timeVariance - (time - state.averageTime) * (time - nextAverageTime);
  const nextCovariance = state.covariance
    - (time - state.averageTime) * (offset - nextAverageOffset);
  if (![nextAverageTime, nextAverageOffset, nextTimeVariance, nextCovariance]
    .every(Number.isFinite)) {return false;}
  state.count = nextCount;
  state.averageTime = nextAverageTime;
  state.averageOffset = nextAverageOffset;
  state.timeVariance = nextTimeVariance;
  state.covariance = nextCovariance;
  return true;
}

function createRollingRegressionMoments(
  series: CachedRangeSelectorSeries,
  startIndex: number,
  endIndex: number,
  context: PromQLQueryContext,
): RollingRegressionMoments | undefined {
  const anchor = series.samples[startIndex];
  if (!anchor || isNativeHistogramSample(anchor)) {return undefined;}
  const state: RollingRegressionMoments = {
    startIndex,
    endIndex,
    anchorTimestamp: anchor.timestamp,
    anchorValue: anchor.value,
    count: 0,
    averageTime: 0,
    averageOffset: 0,
    timeVariance: 0,
    covariance: 0,
    windowUpdates: 0,
    constantSinceIndex: startIndex,
    lastValue: 0,
  };
  for (let index = startIndex; index < endIndex; index += 1) {
    if ((index - startIndex) > 0 && (index - startIndex) % 4_096 === 0) {
      context.checkTimeout();
    }
    if (!addRegressionMoment(
      state, series.samples[index] as FloatSample, index,
    )) {
      return undefined;
    }
  }
  return state;
}

function cachedRollingLinearRegression(
  series: CachedRangeSelectorSeries,
  context: PromQLQueryContext,
): Readonly<{ firstTimestamp: number; averageTime: number; averageValue: number; slope: number }> | undefined {
  const { startIndex, endIndex, samples } = series;
  let state = rollingRegressionMomentsBySeries.get(series);
  if (state === null) {return undefined;}
  if (!state || startIndex < state.startIndex || endIndex < state.endIndex || startIndex > state.endIndex) {
    state = createRollingRegressionMoments(series, startIndex, endIndex, context) ?? null;
    rollingRegressionMomentsBySeries.set(series, state);
    if (!state) {return undefined;}
  } else if (startIndex !== state.startIndex || endIndex !== state.endIndex) {
    for (let index = state.startIndex; index < startIndex; index += 1) {
      if (!removeRegressionMoment(state, samples[index] as FloatSample)) {
        rollingRegressionMomentsBySeries.set(series, null);
        return undefined;
      }
    }
    for (let index = state.endIndex; index < endIndex; index += 1) {
      if (!addRegressionMoment(state, samples[index] as FloatSample, index)) {
        rollingRegressionMomentsBySeries.set(series, null);
        return undefined;
      }
    }
    state.startIndex = startIndex;
    state.endIndex = endIndex;
    state.windowUpdates += 1;
    if (state.windowUpdates >= 32) {
      state = createRollingRegressionMoments(series, startIndex, endIndex, context) ?? null;
      rollingRegressionMomentsBySeries.set(series, state);
      if (!state) {return undefined;}
    }
  }
  const first = samples[startIndex];
  if (!first || state.count !== endIndex - startIndex || !(state.timeVariance > 0)) {return undefined;}
  if (startIndex >= state.constantSinceIndex) {
    return {
      firstTimestamp: first.timestamp, averageTime: 0,
      averageValue: state.lastValue, slope: 0,
    };
  }
  const slope = state.covariance / state.timeVariance;
  const averageTime = state.averageTime - (first.timestamp - state.anchorTimestamp) / 1_000;
  const averageValue = state.anchorValue + state.averageOffset;
  if (!Number.isFinite(slope) || !Number.isFinite(averageTime)
    || !Number.isFinite(averageValue)) {return undefined;}
  return { firstTimestamp: first.timestamp, averageTime, averageValue, slope };
}

function linearRegressionForAlignedValues(
  referenceSamples: readonly FloatSample[],
  values: Float64Array,
  startIndex: number,
  endIndex: number,
  context: PromQLQueryContext,
): Readonly<{ firstTimestamp: number; averageTime: number; averageValue: number; slope: number }> | undefined {
  const first = referenceSamples[startIndex];
  const sampleCount = endIndex - startIndex;
  if (!first || sampleCount < 2) {return undefined;}
  const averageTimeState: CompensatedMean = { value: 0, correction: 0, incrementalMean: false };
  const averageValueState = createCompensatedMean(values[startIndex]!);
  let constant = true;
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    if ((index - startIndex) % 4_096 === 0) {context.checkTimeout();}
    const count = index - startIndex + 1;
    incrementCompensatedMean(averageTimeState, (referenceSamples[index]!.timestamp - first.timestamp) / 1_000, count);
    incrementCompensatedMean(averageValueState, values[index]!, count);
    if (values[index] !== values[startIndex]) {constant = false;}
  }
  if (constant && Number.isFinite(values[startIndex])) {
    return {
      firstTimestamp: first.timestamp, averageTime: 0,
      averageValue: values[startIndex]!, slope: 0,
    };
  }
  const averageTime = compensatedMeanValue(averageTimeState, sampleCount);
  const averageValue = compensatedMeanValue(averageValueState, sampleCount);
  if (!Number.isFinite(averageTime) || !Number.isFinite(averageValue)) {return undefined;}
  let covariance = 0;
  let timeVariance = 0;
  for (let index = startIndex; index < endIndex; index += 1) {
    if ((index - startIndex) > 0 && (index - startIndex) % 4_096 === 0) {context.checkTimeout();}
    const time = (referenceSamples[index]!.timestamp - first.timestamp) / 1_000;
    const deltaTime = time - averageTime;
    const deltaValue = values[index]! - averageValue;
    covariance += deltaTime * deltaValue;
    timeVariance += deltaTime ** 2;
  }
  const slope = covariance / timeVariance;
  if (!Number.isFinite(slope) || !Number.isFinite(timeVariance) || timeVariance <= 0) {return undefined;}
  return { firstTimestamp: first.timestamp, averageTime, averageValue, slope };
}

export class PromQLCachedRegressionRangeService {
  constructor(private readonly runtime: PromQLCachedRegressionRangeContext) {}

  *evaluateCachedRegressionRangeSteps(
    cache: CachedRegressionRangeCall,
    timestamp: number,
    context: PromQLQueryContext,
  ): Generator<'checkpoint', PromQLVector> {
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(cache.selector, timestamp, context);
    if (!bounds) {return vector([]);}
    if (cache.aggregate && cache.alignedAggregate) {
      const alignedResult = this.evaluateAlignedCachedRegressionAggregate(
        cache,
        bounds.rangeStart,
        bounds.rangeEnd,
        timestamp,
        context,
      );
      if (alignedResult !== undefined) {return alignedResult;}
    }
    const activeGroupIndexes: number[] = [];
    const result: PromQLVectorSample[] = [];
    const aggregate = cache.aggregate;
    if (aggregate) {
      for (const group of aggregate.groups) {
        group.sum.value = 0;
        group.sum.correction = 0;
        group.count = 0;
        group.extreme = Number.NaN;
        group.dropName = false;
      }
    }
    let totalSamplesRead = 0;
    for (let seriesIndex = 0; seriesIndex < cache.series.length; seriesIndex += 1) {
      if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
        context.checkTimeout();
        yield 'checkpoint';
      }
      const series = cache.series[seriesIndex]!;
      const sampleCount = advanceCachedSimpleRangeSeries(series, bounds.rangeStart, bounds.rangeEnd);
      totalSamplesRead += sampleCount;
      if (sampleCount < 2) {continue;}
      let regression = series.regressionCache;
      if (!regression || regression.startIndex !== series.startIndex || regression.endIndex !== series.endIndex) {
        const samples = series.samples as readonly FloatSample[];
        const first = samples[series.startIndex]!;
        const computed = cachedRollingLinearRegression(series, context)
          ?? linearRegression(samples, first.timestamp, series.startIndex, series.endIndex);
        regression = {
          startIndex: series.startIndex,
          endIndex: series.endIndex,
          firstTimestamp: computed.firstTimestamp,
          averageTime: computed.averageTime,
          averageValue: computed.averageValue,
          slope: computed.slope,
        };
        series.regressionCache = regression;
      }
      let value = regression.slope;
      if (cache.name === 'predict_linear') {
        const targetTime = (timestamp - regression.firstTimestamp) / 1_000;
        const intercept = regression.averageValue + regression.slope * (targetTime - regression.averageTime);
        value = regression.slope * cache.predictSeconds! + intercept;
      }
      if (aggregate) {
        updateCachedSimpleRangeAggregate(aggregate, seriesIndex, value, activeGroupIndexes, this.runtime.state.enableDelayedNameRemoval);
      } else {
        const labels = this.runtime.state.enableDelayedNameRemoval
          ? series.labels
          : removeMetricName(series.labels);
        result.push(withDropMetricNameMarker({ labels, timestamp, value }, this.runtime.state.enableDelayedNameRemoval));
      }
    }
    this.runtime.subqueries.consumeSamples(context, totalSamplesRead);
    context.checkTimeout(true);
    if (!aggregate) {return vector(result);}
    return vector(activeGroupIndexes.map((groupIndex) => {
      const group = aggregate.groups[groupIndex]!;
      return withDropMetricNameMarker({
        labels: group.labels,
        timestamp,
        value: cachedSimpleAggregateValue(aggregate, group),
      }, group.dropName);
    }));
  }

  evaluateAlignedCachedRegressionAggregate(
    cache: CachedRegressionRangeCall,
    rangeStart: number,
    rangeEnd: number,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLVector | undefined {
    const aggregate = cache.aggregate;
    const aligned = cache.alignedAggregate;
    if (!aggregate || !aligned || aggregate.operator !== 'sum') {return undefined;}
    const referenceSamples = aligned.referenceSamples;
    let endIndex = aligned.windowEndIndex;
    if (endIndex > 0 && referenceSamples[endIndex - 1]!.timestamp > rangeEnd) {endIndex = 0;}
    while (endIndex < referenceSamples.length
      && referenceSamples[endIndex]!.timestamp <= rangeEnd) {endIndex += 1;}
    let startIndex = aligned.windowStartIndex;
    if (startIndex > endIndex
      || (startIndex > 0 && referenceSamples[startIndex - 1]!.timestamp > rangeStart)) {startIndex = 0;}
    while (startIndex < endIndex
      && referenceSamples[startIndex]!.timestamp <= rangeStart) {startIndex += 1;}
    aligned.windowStartIndex = startIndex;
    aligned.windowEndIndex = endIndex;
    const sampleCount = endIndex - startIndex;
    const totalSamplesRead = sampleCount * cache.series.length;
    resetCachedSimpleRangeAggregate(aggregate);
    if (sampleCount >= 2) {
      for (let groupIndex = 0; groupIndex < aggregate.groups.length; groupIndex += 1) {
        if (groupIndex > 0 && groupIndex % 1_024 === 0) {context.checkTimeout();}
        if (aligned.seriesCounts[groupIndex] === 0) {continue;}
        const regression = linearRegressionForAlignedValues(
          referenceSamples,
          aligned.groupValues[groupIndex]!,
          startIndex,
          endIndex,
          context,
        );
        if (!regression) {return undefined;}
        const value = cache.name === 'predict_linear'
          ? regression.slope * cache.predictSeconds!
            + regression.averageValue
            + regression.slope * ((timestamp - regression.firstTimestamp) / 1_000 - regression.averageTime)
          : regression.slope;
        if (!Number.isFinite(value)) {return undefined;}
        const group = aggregate.groups[groupIndex]!;
        group.sum.value = value;
        group.sum.correction = 0;
        group.count = 1;
        group.extreme = value;
        group.dropName = this.runtime.state.enableDelayedNameRemoval;
      }
    }
    this.runtime.subqueries.consumeSamples(context, totalSamplesRead);
    context.checkTimeout(true);
    const activeGroupIndexes = sampleCount < 2
      ? []
      : aligned.seriesCounts.flatMap((count, groupIndex) => count > 0 ? [groupIndex] : []);
    return cachedSimpleAggregateVector(aggregate, activeGroupIndexes, timestamp);
  }

  cachedRollingExtremeValue(
      name: 'min_over_time' | 'max_over_time',
      series: CachedRangeSelectorSeries,
      context: PromQLQueryContext,
    ): number | undefined {
      const samples = series.samples;
      const startIndex = series.startIndex;
      const endIndex = series.endIndex;
      const queue = series.extremeQueue ??= [];
      let head = series.extremeQueueHead ?? 0;
      let nextIndex = series.extremeQueueNextIndex ?? 0;
      for (; nextIndex < endIndex; nextIndex += 1) {
        if (nextIndex > 0 && nextIndex % 8_192 === 0) {context.checkTimeout();}
        const sample = samples[nextIndex]!;
        if (isNativeHistogramSample(sample)) {return undefined;}
        if (Number.isNaN(sample.value)) {continue;}
        while (queue.length > head) {
          const tailIndex = queue.at(-1)!;
          const tailValue = (samples[tailIndex] as FloatSample).value;
          const combined = name === 'max_over_time'
            ? Math.max(tailValue, sample.value)
            : Math.min(tailValue, sample.value);
          if (!Object.is(combined, sample.value)) {break;}
          queue.pop();
        }
        queue.push(nextIndex);
      }
      while (head < queue.length && queue[head]! < startIndex) {head += 1;}
      if (head > 1_024 && head * 2 > queue.length) {
        queue.splice(0, head);
        head = 0;
      }
      series.extremeQueueHead = head;
      series.extremeQueueNextIndex = nextIndex;
      return head < queue.length ? (samples[queue[head]!] as FloatSample).value : Number.NaN;
    }
}
