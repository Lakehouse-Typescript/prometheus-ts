import type { RangeFunctionYield, RangeFunctionResume } from './engine-range-types.js';
import type { RangeFunctionOptions, RangeFunctionProgress, RangeFunctionSeriesData } from './engine-range-function-context.js';
import type { RangeFunctionResult } from './engine-range-function-basic.js';
import { floatSampleHasCounterReset } from './engine-histogram-counter.js';
import { extrapolationFactor } from './engine-histogram-interpolation.js';
import {
  compensatedSumValue, incrementCompensatedSum, type CompensatedSum,
} from './engine-statistics.js';

export function* evaluateSpecialFloatRangeFunctionSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, RangeFunctionResult, RangeFunctionResume> {
  if (!data.hasFloats) {return undefined;}
  if (options.name === 'ts_of_min_over_time' || options.name === 'ts_of_max_over_time') {
    const selected = yield* selectTimestampExtremeSteps(options, data, progress);
    return { labels: data.series.labels, timestamp: options.outputTimestamp, value: selected.timestamp / 1_000 };
  }
  if (options.name === 'double_exponential_smoothing') {
    const value = yield* doubleExponentialSmoothingSteps(options, data, progress);
    return value === undefined ? null : { labels: data.series.labels, timestamp: options.outputTimestamp, value };
  }
  if (options.name === 'integral') {
    const value = yield* integralSteps(options, data, progress);
    return { labels: data.series.labels, timestamp: options.outputTimestamp, value };
  }
  if (options.name === 'mad_over_time') {
    const value = yield* madSteps(data, progress);
    return { labels: data.series.labels, timestamp: options.outputTimestamp, value };
  }
  if (options.name === 'deriv' || options.name === 'predict_linear') {
    const value = yield* regressionSteps(options, data);
    return value === undefined ? null : { labels: data.series.labels, timestamp: options.outputTimestamp, value };
  }
  return undefined;
}

export function* evaluateStandardFloatRangeFunctionSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, RangeFunctionResult, RangeFunctionResume> {
  let value: number;
  switch (options.name) {
    case 'sum_over_time': {
      const sum: CompensatedSum = { value: 0, correction: 0 };
      for (const sample of data.values) {
        progress.processedSamples += 1;
        if (progress.processedSamples % 1_024 === 0) {yield { kind: 'checkpoint' };}
        incrementCompensatedSum(sum, sample);
      }
      value = sum.value === Infinity || sum.value === -Infinity ? sum.value : sum.value + sum.correction;
      break;
    }
    case 'avg_over_time': value = (yield { kind: 'mean', values: data.values }) as number; break;
    case 'min_over_time':
    case 'max_over_time':
      value = yield* floatingExtremeSteps(options, data, progress);
      break;
    case 'quantile_over_time': value = (yield {
      kind: 'quantile',
      q: options.functionParameters[0] ?? Number.NaN,
      values: data.values,
    }) as number; break;
    case 'stdvar_over_time': value = (yield { kind: 'variance', values: data.values }) as number; break;
    case 'stddev_over_time': value = Math.sqrt((yield { kind: 'variance', values: data.values }) as number); break;
    case 'delta':
    case 'idelta':
    case 'rate':
    case 'increase':
    case 'irate':
      {
        const counterValue = yield* floatingCounterRangeSteps(options, data, progress);
        if (counterValue === undefined) {return null;}
        value = counterValue;
      }
      break;
    default: throw new TypeError(`Unknown range function ${JSON.stringify(options.name)}`);
  }
  return { labels: data.series.labels, timestamp: options.outputTimestamp, value };
}

function* selectTimestampExtremeSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, RangeFunctionSeriesData['floatSamples'][number], RangeFunctionResume> {
  let selected = data.floatSamples[0]!;
  for (let index = 1; index < data.floatSamples.length; index += 1) {
    progress.processedSamples += 1;
    if (progress.processedSamples % 1_024 === 0) {yield { kind: 'checkpoint' };}
    const sample = data.floatSamples[index]!;
    const isBetter = options.name === 'ts_of_max_over_time'
      ? sample.value >= selected.value || Number.isNaN(selected.value)
      : sample.value <= selected.value || Number.isNaN(selected.value);
    if (isBetter) {selected = sample;}
  }
  return selected;
}

function* doubleExponentialSmoothingSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, number | undefined, RangeFunctionResume> {
  const smoothingFactor = options.functionParameters[0] ?? Number.NaN;
  const trendFactor = options.functionParameters[1] ?? Number.NaN;
  if (!(smoothingFactor > 0 && smoothingFactor < 1)) {
    throw new RangeError(`Invalid smoothing factor: expected 0 < sf < 1, received ${smoothingFactor}`);
  }
  if (!(trendFactor > 0 && trendFactor < 1)) {
    throw new RangeError(`Invalid trend factor: expected 0 < tf < 1, received ${trendFactor}`);
  }
  if (data.floatSamples.length < 2) {return undefined;}
  let previousSmoothed = 0;
  let smoothed = data.floatSamples[0]!.value;
  let trend = data.floatSamples[1]!.value - data.floatSamples[0]!.value;
  for (let index = 1; index < data.floatSamples.length; index += 1) {
    progress.processedSamples += 1;
    if (progress.processedSamples % 1_024 === 0) {yield { kind: 'checkpoint' };}
    const sample = data.floatSamples[index]!;
    const scaledValue = smoothingFactor * sample.value;
    if (index > 1) {trend = trendFactor * (smoothed - previousSmoothed) + (1 - trendFactor) * trend;}
    const scaledTrend = (1 - smoothingFactor) * (smoothed + trend);
    previousSmoothed = smoothed;
    smoothed = scaledValue + scaledTrend;
  }
  return smoothed;
}

function* integralSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, number, RangeFunctionResume> {
  const requested = options.functionParameters[0] ?? 2;
  const strategy = Number.isInteger(requested) && requested >= 0 && requested <= 2 ? requested : 2;
  const sum = { value: 0, correction: 0 };
  for (let index = 1; index < data.floatSamples.length; index += 1) {
    progress.processedSamples += 1;
    if (progress.processedSamples % 1_024 === 0) {yield { kind: 'checkpoint' };}
    options.checkTimeout();
    const previous = data.floatSamples[index - 1]!;
    const current = data.floatSamples[index]!;
    const previousValue = Number.isNaN(previous.value) ? 0 : previous.value;
    const currentValue = Number.isNaN(current.value) ? 0 : current.value;
    const interval = integralIntervalValue(
      strategy, previousValue, currentValue,
    );
    if (interval.value !== 0 || interval.correction !== 0) {
      const seconds = (current.timestamp - previous.timestamp) / 1_000;
      sum.correction += interval.correction * seconds;
      incrementCompensatedSum(sum, interval.value * seconds);
    }
  }
  return compensatedSumValue(sum);
}

function integralIntervalValue(
  strategy: number, previous: number, current: number,
): CompensatedSum {
  if (strategy === 0) {return { value: previous, correction: 0 };}
  if (strategy === 1) {return { value: current, correction: 0 };}
  let average = { value: previous, correction: 0 };
  incrementCompensatedSum(average, current);
  if (!Number.isFinite(average.value)
    && Number.isFinite(previous) && Number.isFinite(current)) {
    average = { value: previous / 2, correction: 0 };
    incrementCompensatedSum(average, current / 2);
  } else {
    average.value /= 2;
    average.correction /= 2;
  }
  return average;
}

function* madSteps(
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, number, RangeFunctionResume> {
  const median = (yield { kind: 'quantile', q: 0.5, values: data.values }) as number;
  let hasNaN = false;
  const deviations: number[] = [];
  for (const sample of data.values) {
    progress.processedSamples += 1;
    if (progress.processedSamples % 1_024 === 0) {yield { kind: 'checkpoint' };}
    if (Number.isNaN(sample)) {hasNaN = true;}
    deviations.push(Math.abs(sample - median));
  }
  if (hasNaN) {return Number.NaN;}
  return (yield { kind: 'quantile', q: 0.5, values: deviations }) as number;
}

function* regressionSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
): Generator<RangeFunctionYield, number | undefined, RangeFunctionResume> {
  if (data.floatSamples.length < 2) {return undefined;}
  const regression = (yield {
    kind: 'regression',
    samples: data.floatSamples,
    interceptTimestamp: options.name === 'deriv' ? data.floatSamples[0]!.timestamp : options.outputTimestamp,
  }) as { slope: number; intercept: number };
  return options.name === 'deriv'
    ? regression.slope
    : regression.slope * (options.functionParameters[0] ?? Number.NaN) + regression.intercept;
}

function* floatingExtremeSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, number, RangeFunctionResume> {
  const operator = options.name === 'min_over_time' ? 'min' : 'max';
  let extreme = Number.NaN;
  for (const sample of data.values) {
    progress.processedSamples += 1;
    if (progress.processedSamples % 1_024 === 0) {yield { kind: 'checkpoint' };}
    if (Number.isNaN(sample)) {continue;}
    if (Number.isNaN(extreme)) {extreme = sample;}
    else if (operator === 'min') {extreme = Math.min(extreme, sample);}
    else {extreme = Math.max(extreme, sample);}
  }
  return extreme;
}

function* floatingCounterRangeSteps(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, number | undefined, RangeFunctionResume> {
  const first = data.floatSamples[0]!;
  const last = data.floatSamples.at(-1)!;
  const hasFirstStartTimestamp = options.useStartTimestamps
    && first.startTimestamp !== undefined
    && first.startTimestamp !== 0
    && first.startTimestamp > options.rangeStart
    && first.startTimestamp < first.timestamp;
  const isRate = options.name === 'rate' || options.name === 'increase';
  if (data.values.length < 2 && !(hasFirstStartTimestamp && isRate)) {return undefined;}
  if (options.name === 'idelta' || options.name === 'irate') {
    return instantFloatCounterValue(options, data);
  }
  let delta = last.value - first.value;
  if (isRate) {
    delta = yield* addFloatCounterResets(options, data, delta, progress);
    if (hasFirstStartTimestamp) {delta += first.value;}
    let value = extrapolatedFloatValue(data.floatSamples, delta, options.rangeStart, options.rangeEnd, true, options.useStartTimestamps);
    if (options.name === 'rate') {value /= options.rangeMs / 1_000;}
    return value;
  }
  return extrapolatedFloatValue(data.floatSamples, delta, options.rangeStart, options.rangeEnd, false);
}

function instantFloatCounterValue(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
): number {
  const previous = data.floatSamples.at(-2)!;
  const last = data.floatSamples.at(-1)!;
  let delta = last.value - previous.value;
  if (options.name === 'irate' && floatSampleHasCounterReset(previous, last, options.useStartTimestamps)) {
    delta = last.value;
  }
  return options.name === 'irate' ? delta / ((last.timestamp - previous.timestamp) / 1_000) : delta;
}

function* addFloatCounterResets(
  options: RangeFunctionOptions,
  data: RangeFunctionSeriesData,
  initialDelta: number,
  progress: RangeFunctionProgress,
): Generator<RangeFunctionYield, number, RangeFunctionResume> {
  let delta = initialDelta;
  for (let index = 1; index < data.values.length; index += 1) {
    progress.processedSamples += 1;
    if (progress.processedSamples % 1_024 === 0) {yield { kind: 'checkpoint' };}
    options.checkTimeout();
    const current = data.values[index];
    const previous = data.values[index - 1];
    const currentSample = data.floatSamples[index];
    const previousSample = data.floatSamples[index - 1];
    if (currentSample && previousSample && current !== undefined && previous !== undefined
      && floatSampleHasCounterReset(previousSample, currentSample, options.useStartTimestamps)) {delta += previous;}
  }
  return delta;
}

function extrapolatedFloatValue(
  samples: RangeFunctionSeriesData['floatSamples'],
  delta: number,
  rangeStart: number,
  rangeEnd: number,
  isCounter: boolean,
  useStartTimestamps = false,
): number {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last) {return Number.NaN;}
  const factor = extrapolationFactor(
    first.timestamp,
    last.timestamp,
    samples.length,
    rangeStart,
    rangeEnd,
    isCounter ? { firstValue: first.value, delta } : undefined,
    isCounter && useStartTimestamps ? first.startTimestamp : undefined,
  );
  return delta * factor;
}
