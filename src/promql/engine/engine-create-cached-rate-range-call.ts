import type { PromQLCachedRateCallContext } from './engine-runtime.js';
import type { PromQLVector, PromQLVectorSample } from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { cachedCounterExtrapolationFactor, evaluateAlignedCachedRateAggregate } from './engine-cached-rate-aligned-aggregate.js';
import {
  annotateCounterRangeMetricName,
  type PromQLQueryContext,
  type CachedRateRangeCall,
  type CachedRateRangeSeries,
  type CachedRateAlignedWindow,
} from './engine-query-cost.js';
import {
  advanceAlignedRateWindow,
} from './engine-cached-rate-range-bounds-utils.js';
import { markCachedAggregateVector } from './engine-cached-aggregate.js';
import { incrementCompensatedSum } from './engine-statistics.js';
import { withDropMetricNameMarker } from './engine-query-context.js';
import { vector } from './engine-label-matching.js';
import { rangePosition } from '../expression-position.js';
import { floatSampleHasCounterReset } from './engine-histogram-counter.js';
import {
  annotateStartTimeOverlap, hasOverlapInWindow,
} from './engine-start-time-annotations.js';

function annotateCachedStartTimeOverlap(
  cache: CachedRateRangeCall,
  series: CachedRateRangeSeries,
  context: PromQLQueryContext,
): void {
  if (!context.useStartTimestamps
    || (cache.name !== 'rate' && cache.name !== 'increase')
    || !series.overlapIndexes?.length) {return;}
  if (hasOverlapInWindow(
    series.overlapIndexes, series.startIndex, series.endIndex,
  )) {
    annotateStartTimeOverlap(
      context, series.labels, rangePosition(cache.expression),
    );
  }
}

export class PromQLCachedRateCallService {
  constructor(private readonly runtime: PromQLCachedRateCallContext) {}


*evaluateCachedRateSeries(
  cache: CachedRateRangeCall,
  series: CachedRateRangeSeries,
  seriesIndex: number,
  timestamp: number,
  rangeStart: number,
  rangeEnd: number,
  context: PromQLQueryContext,
  samples: PromQLVectorSample[],
  activeGroupIndexes: number[],
): Generator<'checkpoint', number> {
  const sampleCount = this.advanceCachedRateSeries(series, rangeStart, rangeEnd);
  if (sampleCount > 0) {
    const uniqueStartIndex = Math.max(series.startIndex, series.highestReadEndIndex);
    const uniqueSampleCount = Math.max(0, series.endIndex - uniqueStartIndex);
    series.highestReadEndIndex = Math.max(series.highestReadEndIndex, series.endIndex);
    context.rangeEvaluation?.costTracker?.recordOptimizedRangeWindow(
      cache.selector.matchers,
      series.labels,
      sampleCount,
      uniqueSampleCount,
    );
  }
  if (sampleCount === 0) {return 0;}
  annotateCachedStartTimeOverlap(cache, series, context);
  if (cache.name === 'resets') {
    const value = series.resetEndIndex - series.resetStartIndex;
    this.runtime.cachedRateHelpers.appendCachedRateSample(cache, series, seriesIndex, timestamp, value, samples, activeGroupIndexes);
    return sampleCount;
  }

  const first = series.samples[series.startIndex]!;
  const hasFirstStartTimestamp = context.useStartTimestamps
    && first.startTimestamp !== undefined
    && first.startTimestamp !== 0
    && first.startTimestamp > rangeStart
    && first.startTimestamp < first.timestamp;
  if (cache.name === 'irate') {
    this.appendInstantRate(cache, series, seriesIndex, timestamp, sampleCount, samples, activeGroupIndexes);
    return sampleCount;
  }
  if (sampleCount >= 2 || hasFirstStartTimestamp) {
    yield* this.appendCounterRate(
      cache,
      series,
      seriesIndex,
      timestamp,
      rangeStart,
      rangeEnd,
      hasFirstStartTimestamp,
      context,
      samples,
      activeGroupIndexes,
    );
  }
  return sampleCount;
}

evaluateCachedRateSeriesFast(
  cache: CachedRateRangeCall,
  series: CachedRateRangeSeries,
  seriesIndex: number,
  timestamp: number,
  rangeStart: number,
  rangeEnd: number,
  context: PromQLQueryContext,
  samples: PromQLVectorSample[],
  activeGroupIndexes: number[],
  alignedWindow?: CachedRateAlignedWindow,
): number {
  const sampleCount = this.advanceCachedRateSeries(
    series, rangeStart, rangeEnd, alignedWindow,
  );
  if (sampleCount > 0) {
    const uniqueStartIndex = Math.max(series.startIndex, series.highestReadEndIndex);
    const uniqueSampleCount = Math.max(0, series.endIndex - uniqueStartIndex);
    series.highestReadEndIndex = Math.max(series.highestReadEndIndex, series.endIndex);
    context.rangeEvaluation?.costTracker?.recordOptimizedRangeWindow(
      cache.selector.matchers,
      series.labels,
      sampleCount,
      uniqueSampleCount,
    );
  }
  if (sampleCount === 0) {return 0;}
  annotateCachedStartTimeOverlap(cache, series, context);
  if (cache.name === 'resets') {
    this.runtime.cachedRateHelpers.appendCachedRateSample(
      cache,
      series,
      seriesIndex,
      timestamp,
      series.resetEndIndex - series.resetStartIndex,
      samples,
      activeGroupIndexes,
    );
    return sampleCount;
  }

  const first = series.samples[series.startIndex]!;
  const hasFirstStartTimestamp = context.useStartTimestamps
    && first.startTimestamp !== undefined
    && first.startTimestamp !== 0
    && first.startTimestamp > rangeStart
    && first.startTimestamp < first.timestamp;
  if (cache.name === 'irate') {
    this.appendInstantRate(cache, series, seriesIndex, timestamp, sampleCount, samples, activeGroupIndexes);
  } else if (sampleCount >= 2 || hasFirstStartTimestamp) {
    let delta = series.samples[series.endIndex - 1]!.value - first.value;
    for (let resetIndex = series.resetStartIndex; resetIndex < series.resetEndIndex; resetIndex += 1) {
      const sampleIndex = series.resetIndexes[resetIndex]!;
      if (sampleIndex > series.startIndex && sampleIndex < series.endIndex) {
        delta += series.samples[sampleIndex - 1]!.value;
      }
    }
    if (hasFirstStartTimestamp) {delta += first.value;}
    this.appendCounterRateValue(
      cache,
      series,
      seriesIndex,
      timestamp,
      rangeStart,
      rangeEnd,
      hasFirstStartTimestamp,
      delta,
      context,
      samples,
      activeGroupIndexes,
    );
  }
  return sampleCount;
}

advanceCachedRateSeries(
  series: CachedRateRangeSeries, rangeStart: number, rangeEnd: number,
  alignedWindow?: CachedRateAlignedWindow,
): number {
  if (alignedWindow) {
    if (series.endIndex > alignedWindow.endIndex) {series.resetEndIndex = 0;}
    if (series.startIndex > alignedWindow.startIndex) {
      series.resetStartIndex = 0;
    }
    series.startIndex = alignedWindow.startIndex;
    series.endIndex = alignedWindow.endIndex;
  } else {
    while (series.endIndex < series.samples.length
      && series.samples[series.endIndex]!.timestamp <= rangeEnd) {
      series.endIndex += 1;
    }
    while (series.startIndex < series.endIndex
      && series.samples[series.startIndex]!.timestamp <= rangeStart) {
      series.startIndex += 1;
    }
  }
  if (series.resetIndexes.length > 0) {
    while (series.resetStartIndex < series.resetIndexes.length
      && series.resetIndexes[series.resetStartIndex]! <= series.startIndex) {series.resetStartIndex += 1;}
    while (series.resetEndIndex < series.resetIndexes.length
      && series.resetIndexes[series.resetEndIndex]! < series.endIndex) {series.resetEndIndex += 1;}
  }
  return series.endIndex - series.startIndex;
}

evaluateCachedRateSeriesValueFast(
  cache: CachedRateRangeCall,
  series: CachedRateRangeSeries,
  rangeStart: number,
  rangeEnd: number,
  context: PromQLQueryContext,
  alignedWindow?: CachedRateAlignedWindow,
): number | undefined {
  const sampleCount = this.advanceCachedRateSeries(
    series,
    rangeStart,
    rangeEnd,
    alignedWindow,
  );
  if (sampleCount === 0) {return undefined;}
  annotateCachedStartTimeOverlap(cache, series, context);
  if (cache.name === 'resets') {
    return series.resetEndIndex - series.resetStartIndex;
  }

  const first = series.samples[series.startIndex]!;
  const hasFirstStartTimestamp = context.useStartTimestamps
    && first.startTimestamp !== undefined
    && first.startTimestamp !== 0
    && first.startTimestamp > rangeStart
    && first.startTimestamp < first.timestamp;
  if (cache.name === 'irate') {
    if (sampleCount < 2) {return undefined;}
    const previous = series.samples[series.endIndex - 2]!;
    const last = series.samples[series.endIndex - 1]!;
    const reset = series.resetEndIndex > 0
      && series.resetIndexes[series.resetEndIndex - 1] === series.endIndex - 1;
    const delta = reset ? last.value : last.value - previous.value;
    return delta / ((last.timestamp - previous.timestamp) / 1_000);
  }
  if (sampleCount < 2 && !hasFirstStartTimestamp) {return undefined;}

  let delta = series.samples[series.endIndex - 1]!.value - first.value;
  for (
    let resetIndex = series.resetStartIndex;
    resetIndex < series.resetEndIndex;
    resetIndex += 1
  ) {
    const sampleIndex = series.resetIndexes[resetIndex]!;
    if (sampleIndex > series.startIndex && sampleIndex < series.endIndex) {
      delta += series.samples[sampleIndex - 1]!.value;
    }
  }
  if (hasFirstStartTimestamp) {delta += first.value;}
  if (
    !series.metricNameAnnotated &&
    (cache.name === 'rate' || cache.name === 'increase')
  ) {
    annotateCounterRangeMetricName(
      context,
      cache.name,
      series.labels,
      this.runtime.state.enableTypeAndUnitLabels,
    );
    series.metricNameAnnotated = true;
  }
  const factor = cachedCounterExtrapolationFactor(
    first.timestamp,
    series.samples[series.endIndex - 1]!.timestamp,
    sampleCount,
    rangeStart,
    rangeEnd,
    first.value,
    delta,
    hasFirstStartTimestamp ? first.startTimestamp : undefined,
  );
  return cache.name === 'rate'
    ? (delta * factor) / (cache.rangeMs / 1_000)
    : delta * factor;
}

appendInstantRate(
  cache: CachedRateRangeCall,
  series: CachedRateRangeSeries,
  seriesIndex: number,
  timestamp: number,
  sampleCount: number,
  samples: PromQLVectorSample[],
  activeGroupIndexes: number[],
): void {
  if (sampleCount < 2) {return;}
  const previous = series.samples[series.endIndex - 2]!;
  const last = series.samples[series.endIndex - 1]!;
  const reset = series.resetEndIndex > 0
    && series.resetIndexes[series.resetEndIndex - 1] === series.endIndex - 1;
  const delta = reset ? last.value : last.value - previous.value;
  const value = delta / ((last.timestamp - previous.timestamp) / 1_000);
  this.runtime.cachedRateHelpers.appendCachedRateSample(cache, series, seriesIndex, timestamp, value, samples, activeGroupIndexes);
}

*appendCounterRate(
  cache: CachedRateRangeCall,
  series: CachedRateRangeSeries,
  seriesIndex: number,
  timestamp: number,
  rangeStart: number,
  rangeEnd: number,
  hasFirstStartTimestamp: boolean,
  context: PromQLQueryContext,
  samples: PromQLVectorSample[],
  activeGroupIndexes: number[],
): Generator<'checkpoint', void> {
  const delta = yield* this.cachedCounterRangeDelta(series, context, hasFirstStartTimestamp);
  this.appendCounterRateValue(
    cache,
    series,
    seriesIndex,
    timestamp,
    rangeStart,
    rangeEnd,
    hasFirstStartTimestamp,
    delta,
    context,
    samples,
    activeGroupIndexes,
  );
}

appendCounterRateValue(
  cache: CachedRateRangeCall,
  series: CachedRateRangeSeries,
  seriesIndex: number,
  timestamp: number,
  rangeStart: number,
  rangeEnd: number,
  hasFirstStartTimestamp: boolean,
  delta: number,
  context: PromQLQueryContext,
  samples: PromQLVectorSample[],
  activeGroupIndexes: number[],
): void {
  const first = series.samples[series.startIndex]!;
  const last = series.samples[series.endIndex - 1]!;
  const sampleCount = series.endIndex - series.startIndex;
  if (!series.metricNameAnnotated) {
    if (cache.name === 'rate' || cache.name === 'increase') {
      annotateCounterRangeMetricName(context, cache.name, series.labels, this.runtime.state.enableTypeAndUnitLabels);
    }
    series.metricNameAnnotated = true;
  }
  const factor = cachedCounterExtrapolationFactor(
    first.timestamp,
    last.timestamp,
    sampleCount,
    rangeStart,
    rangeEnd,
    first.value,
    delta,
    hasFirstStartTimestamp ? first.startTimestamp : undefined,
  );
  const value = cache.name === 'rate' ? delta * factor / (cache.rangeMs / 1_000) : delta * factor;
  this.runtime.cachedRateHelpers.appendCachedRateSample(cache, series, seriesIndex, timestamp, value, samples, activeGroupIndexes);
}

*cachedCounterRangeDelta(
  series: CachedRateRangeSeries,
  context: PromQLQueryContext,
  hasFirstStartTimestamp: boolean,
): Generator<'checkpoint', number> {
  const first = series.samples[series.startIndex]!;
  const last = series.samples[series.endIndex - 1]!;
  let delta = last.value - first.value;
  for (let resetIndex = series.resetStartIndex; resetIndex < series.resetEndIndex; resetIndex += 1) {
    if (resetIndex > series.resetStartIndex && (resetIndex - series.resetStartIndex) % 1_024 === 0) {
      yield 'checkpoint';
      context.checkTimeout();
    }
    const sampleIndex = series.resetIndexes[resetIndex]!;
    if (sampleIndex > series.startIndex && sampleIndex < series.endIndex) {
      delta += series.samples[sampleIndex - 1]!.value;
    }
  }
  if (hasFirstStartTimestamp) {delta += first.value;}
  return delta;
}

evaluateAlignedCachedRateAggregate(
  cache: CachedRateRangeCall,
  timestamp: number,
  rangeStart: number,
  rangeEnd: number,
  context: PromQLQueryContext,
): PromQLVector | undefined {
  return evaluateAlignedCachedRateAggregate({
    cache,
    timestamp,
    rangeStart,
    rangeEnd,
    context,
    enableDelayedNameRemoval: this.runtime.state.enableDelayedNameRemoval,
    enableTypeAndUnitLabels: this.runtime.state.enableTypeAndUnitLabels,
    evaluateFallback: (seriesIndex, activeGroupIndexes) => this.evaluateCachedRateSeriesFast(
      cache,
      cache.series[seriesIndex]!,
      seriesIndex,
      timestamp,
      rangeStart,
      rangeEnd,
      context,
      [],
      activeGroupIndexes,
    ),
    consumeSamples: (count) => this.runtime.subqueries.consumeSamples(context, count),
  });
}

*evaluateGroupedCachedIrateSteps(
  cache: CachedRateRangeCall,
  timestamp: number,
  rangeStart: number,
  rangeEnd: number,
  context: PromQLQueryContext,
): Generator<'checkpoint', PromQLVector> {
  const aggregate = cache.aggregate!;
  for (const group of aggregate.groups) {
    group.sum.value = 0;
    group.sum.correction = 0;
    group.count = 0;
    group.dropName = false;
  }
  const activeGroupIndexes: number[] = [];
  let totalSamplesRead = 0;
  for (let seriesIndex = 0; seriesIndex < cache.series.length; seriesIndex += 1) {
    if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {context.checkTimeout();}
    const series = cache.series[seriesIndex]!;
    const samples = series.samples;
    while (series.endIndex < samples.length && samples[series.endIndex]!.timestamp <= rangeEnd) {series.endIndex += 1;}
    while (series.startIndex < series.endIndex && samples[series.startIndex]!.timestamp <= rangeStart) {series.startIndex += 1;}
    const sampleCount = series.endIndex - series.startIndex;
    totalSamplesRead += sampleCount;
    if (sampleCount >= 2) {
      const previous = samples[series.endIndex - 2]!;
      const last = samples[series.endIndex - 1]!;
      const reset = floatSampleHasCounterReset(
        previous, last, context.useStartTimestamps,
      );
      const delta = reset ? last.value : last.value - previous.value;
      const value = delta / ((last.timestamp - previous.timestamp) / 1_000);
      const groupIndex = aggregate.groupIndexes[seriesIndex]!;
      const group = aggregate.groups[groupIndex]!;
      if (group.count === 0) {activeGroupIndexes.push(groupIndex);}
      group.count += 1;
      group.dropName ||= this.runtime.state.enableDelayedNameRemoval;
      incrementCompensatedSum(group.sum, value);
    }
    if (seriesIndex > 0 && seriesIndex % 8_192 === 0) {yield 'checkpoint';}
  }
  this.runtime.subqueries.consumeSamples(context, totalSamplesRead);
  context.checkTimeout(true);
  const result = this.runtime.cachedRangeAggregate.cachedAggregateVector(aggregate, activeGroupIndexes, timestamp);
  return aggregate.expression === undefined ? result : markCachedAggregateVector(result, aggregate.expression);
}

*evaluateCachedRateRangeSteps(
    cache: CachedRateRangeCall,
    timestamp: number,
    context: PromQLQueryContext,
  ): Generator<'checkpoint', PromQLVector> {
    const rangeEnd = cache.selector.at === undefined
      ? timestamp - cache.selector.offsetMs
      : this.runtime.subqueries.resolveAtTimestamp(cache.selector.at, timestamp, context) - cache.selector.offsetMs;
    const rangeStart = rangeEnd - cache.rangeMs;
    const alignedAggregate = this.evaluateAlignedCachedRateAggregate(cache, timestamp, rangeStart, rangeEnd, context);
    if (alignedAggregate !== undefined) {return alignedAggregate;}
  const alignedWindow = cache.alignedWindow
    ? advanceAlignedRateWindow(cache.alignedWindow, rangeStart, rangeEnd)
    : undefined;
  if (cache.name === 'irate' && cache.aggregate && !context.rangeEvaluation?.costTracker) {
    return yield* this.evaluateGroupedCachedIrateSteps(cache, timestamp, rangeStart, rangeEnd, context);
  }
    const samples: PromQLVectorSample[] = [];
    const activeGroupIndexes: number[] = [];
    if (cache.aggregate) {
      for (const group of cache.aggregate.groups) {
        group.sum.value = 0;
        group.sum.correction = 0;
        group.count = 0;
        group.dropName = false;
      }
    }
    let processedSeries = 0;
    let totalSamplesRead = 0;
    for (const series of cache.series) {
      if (processedSeries % 1_024 === 0) {context.checkTimeout();}
      const sampleCount = series.resetIndexes.length <= 1_024
        ? this.evaluateCachedRateSeriesFast(
          cache,
          series,
          processedSeries,
          timestamp,
          rangeStart,
          rangeEnd,
          context,
          samples,
          activeGroupIndexes,
          alignedWindow,
        )
        : yield* this.evaluateCachedRateSeries(
          cache,
          series,
          processedSeries,
          timestamp,
          rangeStart,
          rangeEnd,
          context,
          samples,
          activeGroupIndexes,
        );
      totalSamplesRead += sampleCount;
      processedSeries += 1;
      if (processedSeries > 0 && processedSeries % 8_192 === 0) {yield 'checkpoint';}
    }
    this.runtime.subqueries.consumeSamples(context, totalSamplesRead);
    context.checkTimeout(true);
    if (!cache.aggregate) {return vector(samples);}
    const result = vector(activeGroupIndexes.map((groupIndex) => {
      const group = cache.aggregate!.groups[groupIndex]!;
      return withDropMetricNameMarker({
        labels: group.labels,
        timestamp,
        value: group.sum.value === Infinity || group.sum.value === -Infinity
          ? group.sum.value
          : group.sum.value + group.sum.correction,
      }, group.dropName);
    }));
    return cache.aggregate.expression === undefined
      ? result
      : markCachedAggregateVector(result, cache.aggregate.expression);
  }

evaluateCachedRateRange(
    cache: CachedRateRangeCall,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLVector {
    const steps = this.evaluateCachedRateRangeSteps(cache, timestamp, context);
    let step = steps.next();
    while (!step.done) {
      context.checkTimeout();
      step = steps.next();
    }
    return step.value;
  }

async evaluateCachedRateRangeCooperatively(
    cache: CachedRateRangeCall,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLVector> {
    const steps = this.evaluateCachedRateRangeSteps(cache, timestamp, context);
    let step = steps.next();
    while (!step.done) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
      step = steps.next();
    }
    return step.value;
  }

}
