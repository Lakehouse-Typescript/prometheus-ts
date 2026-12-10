import type { PromQLCachedRangeAggregateContext } from './engine-runtime.js';
import type { PromQLVector } from '../ast.js';
import { type PromQLQueryContext, type CachedRateAggregatePlan, type CachedSimpleRangeAggregatePlan, type CachedSimpleRangeFunctionName } from './engine-query-cost.js';
import { incrementCompensatedSum, incrementCompensatedMean, compensatedMeanValue, type CompensatedSum, type CompensatedMean } from './engine-statistics.js';
import { withDropMetricNameMarker } from './engine-query-context.js';
import { vector } from './engine-label-matching.js';
import {
  cachedSimpleAggregateVector,
  canReuseCachedSimpleRangeAggregate,
  resetCachedSimpleRangeAggregate,
} from './engine-cached-range-series.js';
import type { cachedSimpleRangeAggregateWindowState } from './engine-cached-range-series.js';

function alignedRangeWindow(
  referenceSamples: readonly { timestamp: number }[],
  currentStart: number,
  currentEnd: number,
  rangeStart: number,
  rangeEnd: number,
): Readonly<{ startIndex: number; endIndex: number }> {
  let endIndex = currentEnd;
  if (endIndex > 0 && referenceSamples[endIndex - 1]!.timestamp > rangeEnd) {endIndex = 0;}
  while (endIndex < referenceSamples.length && referenceSamples[endIndex]!.timestamp <= rangeEnd) {endIndex += 1;}
  let startIndex = currentStart;
  if (startIndex > endIndex || (startIndex > 0 && referenceSamples[startIndex - 1]!.timestamp > rangeStart)) {startIndex = 0;}
  while (startIndex < endIndex && referenceSamples[startIndex]!.timestamp <= rangeStart) {startIndex += 1;}
  return { startIndex, endIndex };
}

function alignedSimpleRangeValue(
  name: CachedSimpleRangeFunctionName,
  aggregate: CachedSimpleRangeAggregatePlan,
  groupIndex: number,
  startIndex: number,
  endIndex: number,
): number | undefined {
  const sampleCount = endIndex - startIndex;
  const seriesCount = aggregate.aligned!.seriesCounts[groupIndex]!;
  if (name === 'count_over_time') {return sampleCount * seriesCount;}
  if (name === 'present_over_time') {return seriesCount;}

  if (name === 'sum_over_time' || name === 'avg_over_time') {
    const values = aggregate.aligned!.groupValues[groupIndex];
    if (!values) {return undefined;}
    if (name === 'sum_over_time') {
      const sum: CompensatedSum = { value: 0, correction: 0 };
      for (let index = startIndex; index < endIndex; index += 1) {incrementCompensatedSum(sum, values[index]!);}
      return sum.value === Infinity || sum.value === -Infinity ? sum.value : sum.value + sum.correction;
    }
    let mean: CompensatedMean | undefined;
    for (let index = startIndex; index < endIndex; index += 1) {
      if (mean === undefined) {mean = { value: values[index]!, correction: 0, incrementalMean: false };}
      else {incrementCompensatedMean(mean, values[index]!, index - startIndex + 1);}
    }
    return compensatedMeanValue(mean!, sampleCount);
  }

  if (name === 'min_over_time' && aggregate.operator === 'min') {
    const values = aggregate.aligned!.minimumValues[groupIndex];
    if (!values) {return undefined;}
    let value = Infinity;
    for (let index = startIndex; index < endIndex; index += 1) {value = Math.min(value, values[index]!);}
    return value;
  }
  if (name === 'max_over_time' && aggregate.operator === 'max') {
    const values = aggregate.aligned!.maximumValues[groupIndex];
    if (!values) {return undefined;}
    let value = -Infinity;
    for (let index = startIndex; index < endIndex; index += 1) {value = Math.max(value, values[index]!);}
    return value;
  }
  return undefined;
}

export class PromQLCachedRangeAggregateService {
  constructor(private readonly runtime: PromQLCachedRangeAggregateContext) {}

  evaluateAlignedCachedSimpleRangeAggregate(
      name: CachedSimpleRangeFunctionName,
      aggregate: CachedSimpleRangeAggregatePlan,
      rangeStart: number,
      rangeEnd: number,
      timestamp: number,
      context: PromQLQueryContext,
      windowState: ReturnType<typeof cachedSimpleRangeAggregateWindowState>,
    ): PromQLVector | undefined {
      const aligned = aggregate.aligned;
      if (!aligned) {return undefined;}
      const referenceSamples = aligned.referenceSamples;
      const { startIndex, endIndex } = alignedRangeWindow(
        referenceSamples,
        aligned.windowStartIndex,
        aligned.windowEndIndex,
        rangeStart,
        rangeEnd,
      );
      aligned.windowStartIndex = startIndex;
      aligned.windowEndIndex = endIndex;
      const sampleCount = endIndex - startIndex;
      resetCachedSimpleRangeAggregate(aggregate);
      const activeGroupIndexes: number[] = [];
      let totalSamplesRead = 0;
      for (let groupIndex = 0; groupIndex < aggregate.groups.length; groupIndex += 1) {
        if (groupIndex > 0 && groupIndex % 1_024 === 0) {context.checkTimeout();}
        if (sampleCount === 0) {continue;}
        const value = alignedSimpleRangeValue(name, aggregate, groupIndex, startIndex, endIndex);
        if (value === undefined) {return undefined;}
        const group = aggregate.groups[groupIndex]!;
        group.sum.value = value;
        group.sum.correction = 0;
        group.count = 1;
        group.extreme = value;
        group.dropName = this.runtime.state.enableDelayedNameRemoval;
        activeGroupIndexes.push(groupIndex);
        totalSamplesRead += sampleCount * aligned.seriesCounts[groupIndex]!;
      }
      this.runtime.subqueries.consumeSamples(context, totalSamplesRead);
      context.checkTimeout(true);
      windowState.lastRangeStart = rangeStart;
      windowState.lastRangeEnd = rangeEnd;
      windowState.lastSamplesRead = totalSamplesRead;
      windowState.activeGroupIndexes = activeGroupIndexes;
      return cachedSimpleAggregateVector(aggregate, activeGroupIndexes, timestamp);
    }

  cachedAggregateVectorForWindow(
      aggregate: CachedSimpleRangeAggregatePlan | undefined,
      aggregateWindowState: ReturnType<typeof cachedSimpleRangeAggregateWindowState> | undefined,
      rangeStart: number,
      rangeEnd: number,
      timestamp: number,
      context: PromQLQueryContext,
    ): PromQLVector | undefined {
      if (!aggregate || !canReuseCachedSimpleRangeAggregate(aggregateWindowState, rangeStart, rangeEnd)) {return undefined;}
      this.runtime.subqueries.consumeSamples(context, aggregateWindowState.lastSamplesRead);
      context.checkTimeout(true);
      return cachedSimpleAggregateVector(aggregate, aggregateWindowState.activeGroupIndexes, timestamp);
    }

  resetCachedAggregateGroups(aggregate: CachedRateAggregatePlan): void {
      for (const group of aggregate.groups) {
        group.sum.value = 0;
        group.sum.correction = 0;
        group.count = 0;
        group.dropName = false;
      }
    }

  cachedAggregateVector(
      aggregate: CachedRateAggregatePlan,
      activeGroupIndexes: readonly number[],
      timestamp: number,
    ): PromQLVector {
      return vector(activeGroupIndexes.map((groupIndex) => {
        const group = aggregate.groups[groupIndex]!;
        return withDropMetricNameMarker({
          labels: group.labels,
          timestamp,
          value: group.sum.value === Infinity || group.sum.value === -Infinity
            ? group.sum.value
            : group.sum.value + group.sum.correction,
        }, group.dropName);
      }));
    }
}
