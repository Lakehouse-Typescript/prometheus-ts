import type { PromQLVector } from '../ast.js';
import { annotateCounterRangeMetricName, type PromQLQueryContext, type CachedRateAlignedAggregatePlan, type CachedRateAggregatePlan, type CachedRateRangeCall } from './engine-query-cost.js';
import { markCachedAggregateVector } from './engine-cached-aggregate.js';
import { withDropMetricNameMarker } from './engine-query-context.js';
import { vector } from './engine-label-matching.js';

type AlignedRateWindow = Readonly<{ startIndex: number; endIndex: number; sampleCount: number }>;
const annotatedAlignedRateCaches = new WeakSet<CachedRateRangeCall>();

type AlignedRateEvaluationOptions = Readonly<{
  cache: CachedRateRangeCall;
  timestamp: number;
  rangeStart: number;
  rangeEnd: number;
  context: PromQLQueryContext;
  enableDelayedNameRemoval: boolean;
  enableTypeAndUnitLabels: boolean;
  evaluateFallback: (seriesIndex: number, activeGroupIndexes: number[]) => void;
  consumeSamples: (count: number) => void;
}>;

export function cachedCounterExtrapolationFactor(
  firstTimestamp: number,
  lastTimestamp: number,
  sampleCount: number,
  rangeStart: number,
  rangeEnd: number,
  firstValue: number,
  delta: number,
  firstStartTimestamp: number | undefined,
): number {
  let sampledInterval = (lastTimestamp - firstTimestamp) / 1_000;
  const averageSampleInterval = sampleCount > 1 ? sampledInterval / (sampleCount - 1) : 0;
  let durationToStart = (firstTimestamp - rangeStart) / 1_000;
  let durationToEnd = (rangeEnd - lastTimestamp) / 1_000;
  const threshold = averageSampleInterval * 1.1;
  const hasVirtualZero = firstStartTimestamp !== undefined
    && firstStartTimestamp !== 0
    && firstStartTimestamp > rangeStart
    && firstStartTimestamp < firstTimestamp;
  if (hasVirtualZero) {
    durationToStart = 0;
    sampledInterval = (lastTimestamp - firstStartTimestamp) / 1_000;
  } else if (durationToStart >= threshold) {
    durationToStart = averageSampleInterval / 2;
  }
  if (sampledInterval <= 0) {return Number.NaN;}
  if (durationToEnd >= threshold) {durationToEnd = averageSampleInterval / 2;}
  if (delta > 0 && firstValue >= 0) {
    const durationToZero = sampledInterval * (firstValue / delta);
    if (durationToZero < durationToStart) {durationToStart = durationToZero;}
  }
  return (sampledInterval + durationToStart + durationToEnd) / sampledInterval;
}

function alignedRateWindow(
  aligned: CachedRateAlignedAggregatePlan,
  rangeStart: number,
  rangeEnd: number,
): AlignedRateWindow {
  let endIndex = aligned.windowEndIndex;
  while (endIndex < aligned.referenceSamples.length
    && aligned.referenceSamples[endIndex]!.timestamp <= rangeEnd) {endIndex += 1;}
  let startIndex = aligned.windowStartIndex;
  while (startIndex < endIndex
    && aligned.referenceSamples[startIndex]!.timestamp <= rangeStart) {startIndex += 1;}
  return { startIndex, endIndex, sampleCount: endIndex - startIndex };
}

function alignedRateGroupValues(
  cache: CachedRateRangeCall,
  aggregate: CachedRateAggregatePlan,
  aligned: CachedRateAlignedAggregatePlan,
  window: AlignedRateWindow,
  rangeStart: number,
  rangeEnd: number,
): number[] | undefined {
  const values = new Array<number>(aggregate.groups.length).fill(0);
  if (window.sampleCount < 2) {return values;}
  const previous = cache.name === 'irate' ? aligned.referenceSamples[window.endIndex - 2]! : undefined;
  const first = aligned.referenceSamples[window.startIndex]!;
  const last = aligned.referenceSamples[window.endIndex - 1]!;
  const irateIntervalSeconds = previous === undefined ? 0 : (last.timestamp - previous.timestamp) / 1_000;
  const factor = cachedCounterExtrapolationFactor(
    first.timestamp,
    last.timestamp,
    window.sampleCount,
    rangeStart,
    rangeEnd,
    0,
    0,
    undefined,
  );
  for (let groupIndex = 0; groupIndex < aggregate.groups.length; groupIndex += 1) {
    if (aligned.safeGroupCounts[groupIndex] === 0) {continue;}
    const cumulative = aligned.cumulativeValues[groupIndex]!;
    const endValue = cumulative[window.endIndex - 1]!;
    const startValue = cumulative[previous === undefined
      ? window.startIndex : window.endIndex - 2]!;
    const delta = endValue - startValue;
    const scale = Math.max(Math.abs(startValue), Math.abs(endValue));
    // Fall back when subtracting large totals would lose a small delta.
    if (!aligned.exactIntegerTotals && scale > 0 && (delta === 0
      || scale * Number.EPSILON * 8 > Math.abs(delta) * 1e-12)) {
      return undefined;
    }
    let value: number;
    if (cache.name === 'irate') {
      value = delta / irateIntervalSeconds;
    } else if (cache.name === 'rate') {
      value = delta * factor / (cache.rangeMs / 1_000);
    } else {
      value = delta * factor;
    }
    if (!Number.isFinite(value)) {return undefined;}
    values[groupIndex] = value;
  }
  return values;
}

function resetAlignedAggregateGroups(
  aggregate: CachedRateAggregatePlan,
  aligned: CachedRateAlignedAggregatePlan,
  window: AlignedRateWindow,
  values: readonly number[],
  enableDelayedNameRemoval: boolean,
): number[] {
  for (const group of aggregate.groups) {
    group.sum.value = 0;
    group.sum.correction = 0;
    group.count = 0;
    group.dropName = false;
  }
  const activeGroupIndexes: number[] = [];
  if (window.sampleCount < 2) {return activeGroupIndexes;}
  for (let groupIndex = 0; groupIndex < aggregate.groups.length; groupIndex += 1) {
    if (aligned.safeGroupCounts[groupIndex] === 0) {continue;}
    const group = aggregate.groups[groupIndex]!;
    group.sum.value = values[groupIndex]!;
    group.count = 1;
    group.dropName = enableDelayedNameRemoval;
    activeGroupIndexes.push(groupIndex);
  }
  return activeGroupIndexes;
}

function annotateAlignedRateSeries(
  cache: CachedRateRangeCall,
  context: PromQLQueryContext,
  enableTypeAndUnitLabels: boolean,
): void {
  if (annotatedAlignedRateCaches.has(cache)) {return;}
  for (const series of cache.series) {
    if (!series.groupedRateSafe || series.metricNameAnnotated) {continue;}
    annotateCounterRangeMetricName(context, cache.name as 'rate' | 'increase', series.labels, enableTypeAndUnitLabels);
    series.metricNameAnnotated = true;
  }
  annotatedAlignedRateCaches.add(cache);
}

function evaluateAlignedFallbackSeries(
  indexes: readonly number[],
  activeGroupIndexes: number[],
  context: PromQLQueryContext,
  evaluateFallback: AlignedRateEvaluationOptions['evaluateFallback'],
): void {
  for (let fallbackIndex = 0; fallbackIndex < indexes.length; fallbackIndex += 1) {
    if (fallbackIndex > 0 && fallbackIndex % 1_024 === 0) {context.checkTimeout();}
    evaluateFallback(indexes[fallbackIndex]!, activeGroupIndexes);
  }
}

export function evaluateAlignedCachedRateAggregate(
  options: AlignedRateEvaluationOptions,
): PromQLVector | undefined {
  const { cache, timestamp, rangeStart, rangeEnd, context } = options;
  const aggregate = cache.aggregate;
  const aligned = aggregate?.aligned;
  if (!aggregate || !aligned || !aggregate.expression
    || (cache.name !== 'rate' && cache.name !== 'increase' && cache.name !== 'irate')
    || context.rangeEvaluation?.costTracker) {return undefined;}

  const window = alignedRateWindow(aligned, rangeStart, rangeEnd);
  const values = alignedRateGroupValues(cache, aggregate, aligned, window, rangeStart, rangeEnd);
  if (!values) {return undefined;}
  aligned.windowStartIndex = window.startIndex;
  aligned.windowEndIndex = window.endIndex;
  const activeGroupIndexes = resetAlignedAggregateGroups(
    aggregate,
    aligned,
    window,
    values,
    options.enableDelayedNameRemoval,
  );
  if (window.sampleCount >= 2 && cache.name !== 'irate') {
    annotateAlignedRateSeries(cache, context, options.enableTypeAndUnitLabels);
  }
  evaluateAlignedFallbackSeries(aligned.fallbackSeriesIndexes, activeGroupIndexes, context, options.evaluateFallback);
  options.consumeSamples(window.sampleCount * cache.series.length);
  context.checkTimeout(true);
  const result = vector(activeGroupIndexes.map((groupIndex) => {
    const group = aggregate.groups[groupIndex]!;
    return withDropMetricNameMarker({
      labels: group.labels,
      timestamp,
      value: group.sum.value === Infinity || group.sum.value === -Infinity
        ? group.sum.value
        : group.sum.value + group.sum.correction,
    }, group.dropName);
  }));
  return markCachedAggregateVector(result, aggregate.expression);
}
