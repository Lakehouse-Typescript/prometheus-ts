import type { AggregateExpression } from "../ast.js";
import { type FloatSample, type Sample } from "../../model/sample.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  type PromQLQueryContext,
  type CachedRateRangeSeries,
  type CachedRateAlignedAggregatePlan,
  type CachedRateAlignedWindow,
} from './engine-query-cost.js';

export function createAlignedRateWindow(
  series: readonly CachedRateRangeSeries[],
  checkTimeout: () => void,
): CachedRateAlignedWindow | undefined {
  const referenceSamples = series[0]?.samples;
  if (series.length < 8 || !referenceSamples || referenceSamples.length < 2
    || series.length * referenceSamples.length > 262_144) {return undefined;}
  let checked = 0;
  for (let seriesIndex = 1; seriesIndex < series.length; seriesIndex += 1) {
    const samples = series[seriesIndex]!.samples;
    if (samples.length !== referenceSamples.length) {return undefined;}
    for (let index = 0; index < samples.length; index += 1) {
      if ((checked++ & 4_095) === 0) {checkTimeout();}
      if (samples[index]!.timestamp !== referenceSamples[index]!.timestamp) {
        return undefined;
      }
    }
  }
  return { referenceSamples, startIndex: 0, endIndex: 0 };
}

export function advanceAlignedRateWindow(
  window: CachedRateAlignedWindow,
  rangeStart: number,
  rangeEnd: number,
): CachedRateAlignedWindow {
  const samples = window.referenceSamples;
  let endIndex = window.endIndex;
  if (endIndex > 0 && samples[endIndex - 1]!.timestamp > rangeEnd) {
    endIndex = 0;
  }
  while (endIndex < samples.length
    && samples[endIndex]!.timestamp <= rangeEnd) {
    endIndex += 1;
  }
  let startIndex = window.startIndex;
  if (startIndex > endIndex
    || (startIndex > 0 && samples[startIndex - 1]!.timestamp > rangeStart)) {
    startIndex = 0;
  }
  while (startIndex < endIndex
    && samples[startIndex]!.timestamp <= rangeStart) {
    startIndex += 1;
  }
  window.startIndex = startIndex;
  window.endIndex = endIndex;
  return window;
}

export function isCacheableSimpleRangeAggregate(
  expression: AggregateExpression | undefined,
): expression is AggregateExpression {
  return expression !== undefined
    && (expression.operator === 'sum' || expression.operator === 'min' || expression.operator === 'max')
    && expression.parameter === undefined;
}

export async function copySamplesBeforeStale(
  samples: readonly Sample[],
  end: number,
  context: PromQLQueryContext,
): Promise<FloatSample[]> {
  const result = new Array<FloatSample>(end);
  for (let index = 0; index < end; index += 1) {
    if (index > 0 && index % 4_096 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    result[index] = samples[index] as FloatSample;
  }
  return result;
}

export function createAlignedRateAggregatePlan(
  series: readonly CachedRateRangeSeries[],
  groupIndexes: readonly number[],
  groupCount: number,
): CachedRateAlignedAggregatePlan | undefined {
  return buildAlignedRateAggregatePlan(series, groupIndexes, groupCount, false);
}

function addExactRateSamples(
  samples: readonly FloatSample[],
  reference: readonly FloatSample[],
  sums: Float64Array,
): boolean {
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    const next = sums[index]! + sample.value;
    if (sample.timestamp !== reference[index]!.timestamp
      || !Number.isSafeInteger(sample.value)
      || !Number.isSafeInteger(next)) {return false;}
    sums[index] = next;
  }
  return true;
}

function addCenteredRateSamples(
  samples: readonly FloatSample[],
  reference: readonly FloatSample[],
  sums: Float64Array,
  corrections: Float64Array,
): boolean {
  const initialValue = samples[0]!.value;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    if (sample.timestamp !== reference[index]!.timestamp) {return false;}
    // Center counters before summing so their baselines cannot hide changes.
    const change = sample.value - initialValue;
    const previous = sums[index]!;
    const next = previous + change;
    const correction = corrections[index]!
      + (Math.abs(previous) >= Math.abs(change)
        ? (previous - next) + change : (change - next) + previous);
    if (!Number.isFinite(next) || !Number.isFinite(correction)) {return false;}
    corrections[index] = correction;
    sums[index] = next;
  }
  return true;
}

function buildAlignedRateAggregatePlan(
  series: readonly CachedRateRangeSeries[],
  groupIndexes: readonly number[],
  groupCount: number,
  centered: boolean,
): CachedRateAlignedAggregatePlan | undefined {
  const referenceSamples = series[0]?.samples;
  if (!referenceSamples?.length || groupCount === 0
    || groupCount * referenceSamples.length > 262_144) {return undefined;}
  const safeSeriesIndexes: number[] = [];
  const fallbackSeriesIndexes: number[] = [];
  for (let seriesIndex = 0; seriesIndex < series.length; seriesIndex += 1) {
    const item = series[seriesIndex]!;
    if (item.samples.length !== referenceSamples.length) {return undefined;}
    if (item.groupedRateSafe) {safeSeriesIndexes.push(seriesIndex);}
    else {
      if (item.resetIndexes.length > 1_024) {return undefined;}
      fallbackSeriesIndexes.push(seriesIndex);
    }
  }
  if (safeSeriesIndexes.length === 0 || safeSeriesIndexes.length * 2 < series.length) {return undefined;}

  const safeGroupCounts = new Array<number>(groupCount).fill(0);
  const sums = Array.from({ length: groupCount }, () => new Float64Array(referenceSamples.length));
  const corrections = centered ? Array.from(
    { length: groupCount }, () => new Float64Array(referenceSamples.length),
  ) : undefined;
  for (const seriesIndex of safeSeriesIndexes) {
    const groupIndex = groupIndexes[seriesIndex]!;
    safeGroupCounts[groupIndex] = safeGroupCounts[groupIndex]! + 1;
    const values = series[seriesIndex]!.samples;
    const groupSums = sums[groupIndex]!;
    if (!centered) {
      if (!addExactRateSamples(values, referenceSamples, groupSums)) {
        return buildAlignedRateAggregatePlan(
          series, groupIndexes, groupCount, true,
        );
      }
    } else if (!addCenteredRateSamples(
      values, referenceSamples, groupSums, corrections![groupIndex]!,
    )) {
      return undefined;
    }
  }
  for (const seriesIndex of fallbackSeriesIndexes) {
    const values = series[seriesIndex]!.samples;
    for (let sampleIndex = 0; sampleIndex < values.length; sampleIndex += 1) {
      if (values[sampleIndex]!.timestamp !== referenceSamples[sampleIndex]!.timestamp) {return undefined;}
    }
  }
  if (corrections) {
    for (let groupIndex = 0; groupIndex < sums.length; groupIndex += 1) {
      const values = sums[groupIndex]!;
      const groupCorrections = corrections[groupIndex]!;
      for (let index = 0; index < values.length; index += 1) {
        values[index] = values[index]! + groupCorrections[index]!;
        if (!Number.isFinite(values[index]!)) {return undefined;}
      }
    }
  }
  return {
    referenceSamples,
    cumulativeValues: sums,
    exactIntegerTotals: !centered,
    safeGroupCounts,
    fallbackSeriesIndexes,
    windowStartIndex: 0,
    windowEndIndex: 0,
  };
}
