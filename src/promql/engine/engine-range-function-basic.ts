import type { PromQLVectorSample } from '../ast.js';
import {
  isNativeHistogramSample, type TimeSeries,
} from '../../model/sample.js';
import { floatSampleHasCounterReset } from './engine-histogram-counter.js';
import { samePromQLFloatValue } from './engine-statistics.js';
import type { RangeFunctionYield, RangeFunctionResume } from './engine-range-types.js';
import type { RangeFunctionOptions, RangeFunctionProgress, RangeFunctionSeriesData } from './engine-range-function-context.js';
import { extendedRangeSampleValueSteps } from './engine-histogram-interpolation.js';

export type RangeFunctionResult = PromQLVectorSample | null | undefined;

export type RangeEndpointName =
  | 'first_over_time' | 'last_over_time'
  | 'ts_of_first_over_time' | 'ts_of_last_over_time';

export function isRangeEndpoint(name: string): name is RangeEndpointName {
  return name === 'first_over_time' || name === 'last_over_time'
    || name === 'ts_of_first_over_time' || name === 'ts_of_last_over_time';
}

export function rangeEndpointSample(
  name: RangeEndpointName,
  series: TimeSeries,
  start: number,
  end: number,
  timestamp: number,
  labels = series.labels,
): PromQLVectorSample | null {
  const first = name === 'first_over_time' || name === 'ts_of_first_over_time';
  const selected = series.samples[first ? start : end - 1];
  if (!selected) {return null;}
  if (name === 'ts_of_first_over_time' || name === 'ts_of_last_over_time') {
    return { labels, timestamp, value: selected.timestamp / 1_000 };
  }
  return isNativeHistogramSample(selected)
    ? { ...selected, labels, timestamp }
    : { labels, timestamp, value: selected.value };
}

export function* evaluateBasicRangeFunctionSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, RangeFunctionResult, RangeFunctionResume> {
  const { name, outputTimestamp, rangeStart, rangeEnd } = options;
  const { series, samples, sampleStart, sampleEnd, sampleCount } = data;
  const labels = series.labels;
  if (options.rangeModifier !== undefined) {
    const value = yield* extendedRangeSampleValueSteps(
      name,
      samples,
      rangeStart,
      rangeEnd,
      options.lookbackDeltaMs,
      options.rangeModifier,
      options.useStartTimestamps,
      options.checkTimeout,
    );
    if (typeof value === 'number') {return { labels, timestamp: outputTimestamp, value };}
    if (value) {return { kind: 'histogram', labels, timestamp: outputTimestamp, histogram: value };}
    return null;
  }
  if (name === 'count_over_time' || name === 'present_over_time') {
    return { labels, timestamp: outputTimestamp, value: name === 'count_over_time' ? sampleCount : 1 };
  }
  if (isRangeEndpoint(name)) {
    return rangeEndpointSample(
      name, series, sampleStart, sampleEnd, outputTimestamp,
    );
  }
  if (name === 'changes' || name === 'resets') {
    const value = yield* countChangesOrResetsSteps(options, data, progress);
    return { labels, timestamp: outputTimestamp, value };
  }
  return undefined;
}

function* countChangesOrResetsSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, number, RangeFunctionResume> {
  let count = 0;
  for (let index = data.sampleStart + 1; index < data.sampleEnd; index += 1) {
    progress.processedSamples += 1;
    if (progress.processedSamples % 1_024 === 0) {yield { kind: 'checkpoint' };}
    options.checkTimeout();
    const previous = data.samples[index - 1];
    const current = data.samples[index];
    if (!previous || !current) {continue;}
    if (options.name === 'changes') {
      if (yield* changedSampleSteps(previous, current)) {count += 1;}
    } else if (yield* resetSampleSteps(options, previous, current)) {
      count += 1;
    }
  }
  return count;
}

function* changedSampleSteps(
  previous: RangeFunctionSeriesData['samples'][number],
  current: RangeFunctionSeriesData['samples'][number],
): Generator<RangeFunctionYield, boolean, RangeFunctionResume> {
  if (isNativeHistogramSample(previous)) {
    if (!isNativeHistogramSample(current)) {return true;}
    return !(yield {
      kind: 'histogram-equal',
      left: previous.histogram,
      right: current.histogram,
    }) as boolean;
  }
  return isNativeHistogramSample(current) || !samePromQLFloatValue(previous.value, current.value);
}

function* resetSampleSteps(
  options: RangeFunctionOptions,
  previous: RangeFunctionSeriesData['samples'][number],
  current: RangeFunctionSeriesData['samples'][number],
): Generator<RangeFunctionYield, boolean, RangeFunctionResume> {
  if (isNativeHistogramSample(previous)) {
    if (!isNativeHistogramSample(current)) {return true;}
    return (yield {
      kind: 'histogram-reset',
      previous,
      current,
      useStartTimestamps: options.useStartTimestamps,
    }) as boolean;
  }
  return isNativeHistogramSample(current) || floatSampleHasCounterReset(previous, current, options.useStartTimestamps);
}
