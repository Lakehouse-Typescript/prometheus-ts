import type { AggregateExpression } from "../ast.js";
import { type FloatSample, type Sample } from "../../model/sample.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { type PromQLQueryContext, type CachedRateRangeSeries, type CachedRateAlignedAggregatePlan } from "./engine-query-cost.js";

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
  const referenceSamples = series[0]?.samples;
  if (!referenceSamples || groupCount === 0 || groupCount * referenceSamples.length > 262_144) {return undefined;}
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
  const corrections = Array.from({ length: groupCount }, () => new Float64Array(referenceSamples.length));
  for (const seriesIndex of safeSeriesIndexes) {
    const groupIndex = groupIndexes[seriesIndex]!;
    safeGroupCounts[groupIndex] = safeGroupCounts[groupIndex]! + 1;
    const values = series[seriesIndex]!.samples;
    const groupSums = sums[groupIndex]!;
    const groupCorrections = corrections[groupIndex]!;
    for (let sampleIndex = 0; sampleIndex < values.length; sampleIndex += 1) {
      const sample = values[sampleIndex]!;
      if (sample.timestamp !== referenceSamples[sampleIndex]!.timestamp) {return undefined;}
      const value = sample.value;
      const previous = groupSums[sampleIndex]!;
      const adjusted = value - groupCorrections[sampleIndex]!;
      const next = previous + adjusted;
      const correction = (next - previous) - adjusted;
      if (!Number.isFinite(next)) {return undefined;}
      if (!Number.isFinite(correction)) {return undefined;}
      groupCorrections[sampleIndex] = correction;
      groupSums[sampleIndex] = next;
    }
  }
  for (const seriesIndex of fallbackSeriesIndexes) {
    const values = series[seriesIndex]!.samples;
    for (let sampleIndex = 0; sampleIndex < values.length; sampleIndex += 1) {
      if (values[sampleIndex]!.timestamp !== referenceSamples[sampleIndex]!.timestamp) {return undefined;}
    }
  }
  for (let groupIndex = 0; groupIndex < sums.length; groupIndex += 1) {
    const values = sums[groupIndex]!;
    const groupCorrections = corrections[groupIndex]!;
    for (let sampleIndex = 0; sampleIndex < values.length; sampleIndex += 1) {
      if (!Number.isFinite(values[sampleIndex]!) || !Number.isFinite(groupCorrections[sampleIndex]!)) {return undefined;}
    }
  }
  return {
    referenceSamples,
    cumulativeValues: sums,
    safeGroupCounts,
    fallbackSeriesIndexes,
    windowStartIndex: 0,
    windowEndIndex: 0,
  };
}
