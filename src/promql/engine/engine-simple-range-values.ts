import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type {
  CachedRangeSelectorSeries,
  CachedSimpleRangeFunctionName,
  PromQLQueryContext,
} from './engine-query-cost.js';
import type { Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  cachedRollingAverageValue,
  cachedRollingSumValue,
} from './engine-cached-range-series.js';
import {
  compensatedMeanValue,
  compensatedSumValue,
  incrementCompensatedMean,
  incrementCompensatedSum,
} from './engine-statistics.js';

export async function calculateSimpleRangeValue(
  runtime: PromQLRangeEvaluationContext,
  name: CachedSimpleRangeFunctionName,
  item: CachedRangeSelectorSeries,
  sampleCount: number,
  context: PromQLQueryContext,
): Promise<number> {
  switch (name) {
    case 'count_over_time':
      return sampleCount;
    case 'present_over_time':
      return 1;
    case 'min_over_time':
    case 'max_over_time':
      return (
        runtime.cachedRegressionRange.cachedRollingExtremeValue(
          name,
          item,
          context,
        ) ?? calculateSimpleRangeExtreme(name, item, context)
      );
    case 'sum_over_time':
      if (sampleCount === 1) {
        return (
          (item.samples[item.startIndex] as Extract<Sample, { value: number }>)
            .value /
            1 +
          0
        );
      }
      return (
        cachedRollingSumValue(item) ??
        (await calculateSimpleRangeSum(item, context))
      );
    case 'avg_over_time':
      if (sampleCount === 1) {
        return (
          (item.samples[item.startIndex] as Extract<Sample, { value: number }>)
            .value /
            1 +
          0
        );
      }
      return (
        cachedRollingAverageValue(item, sampleCount) ??
        (await calculateSimpleRangeAverage(item, sampleCount, context))
      );
    default:
      return Number.NaN;
  }
}

function calculateSimpleRangeExtreme(
  name: 'min_over_time' | 'max_over_time',
  item: CachedRangeSelectorSeries,
  context: PromQLQueryContext,
): number {
  let extreme = Number.NaN;
  for (let index = item.startIndex; index < item.endIndex; index += 1) {
    if (index > item.startIndex && (index - item.startIndex) % 8_192 === 0) {
      context.checkTimeout();
    }
    const value = (item.samples[index] as Extract<Sample, { value: number }>)
      .value;
    if (Number.isNaN(value)) {
      continue;
    }
    if (Number.isNaN(extreme)) {
      extreme = value;
    } else if (name === 'min_over_time') {
      extreme = Math.min(extreme, value);
    } else {
      extreme = Math.max(extreme, value);
    }
  }
  return extreme;
}

async function calculateSimpleRangeSum(
  item: CachedRangeSelectorSeries,
  context: PromQLQueryContext,
): Promise<number> {
  const sum = { value: 0, correction: 0 };
  for (let index = item.startIndex; index < item.endIndex; index += 1) {
    if (index > item.startIndex && (index - item.startIndex) % 8_192 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    incrementCompensatedSum(
      sum,
      (item.samples[index] as Extract<Sample, { value: number }>).value,
    );
  }
  return compensatedSumValue(sum);
}

async function calculateSimpleRangeAverage(
  item: CachedRangeSelectorSeries,
  sampleCount: number,
  context: PromQLQueryContext,
): Promise<number> {
  let mean:
    { value: number; correction: number; incrementalMean: boolean } | undefined;
  for (let index = item.startIndex; index < item.endIndex; index += 1) {
    if (index > item.startIndex && (index - item.startIndex) % 8_192 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const sample = item.samples[index] as Extract<Sample, { value: number }>;
    if (mean === undefined) {
      mean = { value: sample.value, correction: 0, incrementalMean: false };
    } else {
      incrementCompensatedMean(mean, sample.value, index - item.startIndex + 1);
    }
  }
  return compensatedMeanValue(mean!, sampleCount);
}
