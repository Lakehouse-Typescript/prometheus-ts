import type { SelectorExpression } from '../ast.js';
import { isNativeHistogramSample, type FloatSample, type Sample } from '../../model/sample.js';
import { CUSTOM_BUCKET_SCHEMA, type NativeHistogram, type NativeHistogramSample } from '../../model/histogram.js';
import { reconcileNativeHistograms, histogramLayoutMatches, scaleNativeHistogram, histogramPopulations, toFloatHistogram } from './engine-histogram-operations.js';
import { nativeHistogramHasReset, isStartTimestampReset, floatSampleHasCounterReset } from './engine-histogram-counter.js';
import { histogramCountAsNumber, samePromQLFloatValue } from './engine-statistics.js';
import { type RangeFunctionYield, type RangeFunctionResume } from './engine-range-types.js';
import { isFloatVectorSample } from './engine-function-helpers.js';

export function extrapolationFactor(
  firstTimestamp: number,
  lastTimestamp: number,
  sampleCount: number,
  rangeStart: number,
  rangeEnd: number,
  counter?: Readonly<{ firstValue: number; delta: number }>,
  firstStartTimestamp?: number,
): number {
  let sampledInterval = (lastTimestamp - firstTimestamp) / 1_000;
  const averageSampleInterval = sampleCount > 1 ? sampledInterval / (sampleCount - 1) : 0;
  let durationToStart = (firstTimestamp - rangeStart) / 1_000;
  let durationToEnd = (rangeEnd - lastTimestamp) / 1_000;
  const threshold = averageSampleInterval * 1.1;
  const hasVirtualZero = counter !== undefined
    && firstStartTimestamp !== undefined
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
  if (counter && counter.delta > 0 && counter.firstValue >= 0) {
    const durationToZero = sampledInterval * (counter.firstValue / counter.delta);
    if (durationToZero < durationToStart) {durationToStart = durationToZero;}
  }
  return (sampledInterval + durationToStart + durationToEnd) / sampledInterval;
}

export type SelectorRangeModifier = NonNullable<SelectorExpression['rangeModifier']>;

export function sampleIndexAtOrBefore(samples: readonly Sample[], timestamp: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if ((samples[middle]?.timestamp ?? Infinity) <= timestamp) {low = middle + 1;}
    else {high = middle;}
  }
  return low - 1;
}

export function sampleIndexAtOrAfter(samples: readonly Sample[], timestamp: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if ((samples[middle]?.timestamp ?? Infinity) < timestamp) {low = middle + 1;}
    else {high = middle;}
  }
  return low;
}

export function sampleRangeAtTimestamp(
  samples: readonly Sample[],
  timestamp: number,
): Readonly<{ start: number; end: number }> {
  const start = sampleIndexAtOrAfter(samples, timestamp);
  if (samples[start]?.timestamp !== timestamp) {return { start, end: start };}
  return { start, end: sampleIndexAtOrBefore(samples, timestamp) + 1 };
}

export function startTimestampResetAfter(timestamp: number, sample: Sample, useStartTimestamps: boolean): boolean {
  const startTimestamp = sample.startTimestamp ?? 0;
  return useStartTimestamps && startTimestamp !== 0
    && startTimestamp > timestamp && startTimestamp < sample.timestamp;
}

export function interpolateFloatPoints(
  left: Readonly<{ timestamp: number; value: number }>,
  right: Readonly<{ timestamp: number; value: number }>,
  timestamp: number,
  isCounter: boolean,
): number {
  if (timestamp === left.timestamp) {return left.value;}
  const fraction = (timestamp - left.timestamp) / (right.timestamp - left.timestamp);
  const leftValue = isCounter && right.value < left.value ? 0 : left.value;
  return leftValue + (right.value - leftValue) * fraction;
}

export function interpolateNativeHistogram(
  left: NativeHistogramSample,
  right: NativeHistogramSample,
  fraction: number,
  isCounter: boolean,
  useStartTimestamps: boolean,
): NativeHistogram | undefined {
  const [alignedLeft, alignedRight] = reconcileNativeHistograms([left.histogram, right.histogram]) ?? [];
  if (!alignedLeft || !alignedRight || !histogramLayoutMatches(alignedLeft, alignedRight)) {return undefined;}
  if (isCounter && nativeHistogramHasReset(left, right, useStartTimestamps)) {
    return scaleNativeHistogram(alignedRight, fraction);
  }

  const custom = alignedLeft.schema === CUSTOM_BUCKET_SCHEMA;
  const leftNegative = custom ? [] : histogramPopulations(alignedLeft, 'negative');
  const rightNegative = custom ? [] : histogramPopulations(alignedRight, 'negative');
  const leftPositive = histogramPopulations(alignedLeft, custom ? 'custom' : 'positive');
  const rightPositive = histogramPopulations(alignedRight, custom ? 'custom' : 'positive');
  const interpolate = (before: number, after: number) => before + (after - before) * fraction;
  return toFloatHistogram(
    alignedLeft,
    interpolate(histogramCountAsNumber(alignedLeft.count), histogramCountAsNumber(alignedRight.count)),
    interpolate(alignedLeft.sum, alignedRight.sum),
    interpolate(histogramCountAsNumber(alignedLeft.zeroCount), histogramCountAsNumber(alignedRight.zeroCount)),
    leftNegative.map((count, index) => interpolate(count, rightNegative[index]!)),
    leftPositive.map((count, index) => interpolate(count, rightPositive[index]!)),
    alignedLeft.counterResetHint === 'gauge' && alignedRight.counterResetHint === 'gauge' ? 'gauge' : 'unknown',
  );
}

export function interpolateNativeHistogramAt(
  left: NativeHistogramSample,
  right: NativeHistogramSample,
  timestamp: number,
  isCounter: boolean,
  useStartTimestamps: boolean,
): NativeHistogram | undefined {
  const duration = right.timestamp - left.timestamp;
  return interpolateNativeHistogram(left, right, (timestamp - left.timestamp) / duration, isCounter, useStartTimestamps);
}

type FloatBoundary = Readonly<{ value: number; startTimestamp: number }>;

export function computeLeftFloatBoundary(
  samples: readonly FloatSample[],
  firstIndex: number,
  rangeStart: number,
  lookbackStart: number,
  modifier: SelectorRangeModifier,
  isCounter: boolean,
  useStartTimestamps: boolean,
): FloatBoundary {
  const first = samples[firstIndex]!;
  let value = first.value;
  let startTimestamp = first.startTimestamp ?? 0;
  if (first.timestamp === rangeStart) {return { value, startTimestamp };}
  if (first.timestamp > rangeStart) {
    if (isCounter && startTimestampResetAfter(lookbackStart, first, useStartTimestamps)) {
      if (startTimestampResetAfter(rangeStart, first, useStartTimestamps)) {value = 0;}
      else if (modifier === 'smoothed') {
        value = interpolateFloatPoints({ timestamp: startTimestamp, value: 0 }, first, rangeStart, isCounter);
      } else {value = 0;}
    }
    if (startTimestamp > rangeStart) {startTimestamp = 0;}
    return { value, startTimestamp };
  }

  const next = samples[firstIndex + 1];
  if (next && isCounter) {
    const nextStartTimestamp = next.startTimestamp ?? 0;
    if (startTimestampResetAfter(rangeStart, next, useStartTimestamps)) {
      if (modifier === 'smoothed') {
        value = interpolateFloatPoints(first, { timestamp: nextStartTimestamp, value: 0 }, rangeStart, isCounter);
      }
    } else if (useStartTimestamps && isStartTimestampReset(
      startTimestamp,
      first.timestamp,
      nextStartTimestamp,
      next.timestamp,
    )) {
      value = modifier === 'smoothed'
        ? interpolateFloatPoints({ timestamp: nextStartTimestamp, value: 0 }, next, rangeStart, isCounter)
        : 0;
      startTimestamp = nextStartTimestamp;
    } else if (modifier === 'smoothed') {
      value = interpolateFloatPoints(first, next, rangeStart, isCounter);
    }
  } else if (next && modifier === 'smoothed') {
    value = interpolateFloatPoints(first, next, rangeStart, isCounter);
  }
  return { value, startTimestamp };
}

export function computeRightFloatBoundary(
  samples: readonly FloatSample[],
  lastIndex: number,
  rangeEnd: number,
  isCounter: boolean,
  useStartTimestamps: boolean,
): FloatBoundary {
  const last = samples[lastIndex]!;
  let value = last.value;
  let startTimestamp = last.startTimestamp ?? 0;
  if (last.timestamp <= rangeEnd) {return { value, startTimestamp };}
  if (lastIndex === 0) {
    if (!isCounter) {return { value, startTimestamp };}
    value = interpolateFloatPoints({ timestamp: startTimestamp, value: 0 }, last, rangeEnd, isCounter);
    return { value, startTimestamp };
  }

  const previous = samples[lastIndex - 1]!;
  const previousStartTimestamp = previous.startTimestamp ?? 0;
  if (isCounter && startTimestampResetAfter(rangeEnd, last, useStartTimestamps)) {
    value = interpolateFloatPoints(previous, { timestamp: startTimestamp, value: 0 }, rangeEnd, isCounter);
    startTimestamp = previousStartTimestamp;
  } else if (isCounter && useStartTimestamps && isStartTimestampReset(
    previousStartTimestamp,
    previous.timestamp,
    startTimestamp,
    last.timestamp,
  )) {
    value = interpolateFloatPoints({ timestamp: startTimestamp, value: 0 }, last, rangeEnd, isCounter);
  } else {
    value = interpolateFloatPoints(previous, last, rangeEnd, isCounter);
  }
  if (startTimestamp > rangeEnd) {startTimestamp = 0;}
  return { value, startTimestamp };
}

function* applyCounterResetsSteps(
  samples: readonly FloatSample[],
  firstIndex: number,
  lastIndex: number,
  rangeStart: number,
  rangeEnd: number,
  left: FloatBoundary,
  right: FloatBoundary,
  useStartTimestamps: boolean,
  checkTimeout: () => void,
): Generator<RangeFunctionYield, number, RangeFunctionResume> {
  let value = right.value - left.value;
  let previousValue = left.value;
  let previousTimestamp = rangeStart;
  let previousStartTimestamp = left.startTimestamp;
  let firstPoint = firstIndex;
  let lastPoint = lastIndex;
  if (samples[firstPoint]!.timestamp <= rangeStart) {firstPoint += 1;}
  if (samples[lastPoint]!.timestamp >= rangeEnd) {lastPoint -= 1;}
  for (let index = firstPoint; index <= lastPoint; index += 1) {
    checkTimeout();
    if ((index - firstPoint + 1) % 1_024 === 0) {yield { kind: 'checkpoint' };}
    const sample = samples[index]!;
    const startTimestamp = sample.startTimestamp ?? 0;
    if (sample.value < previousValue || (useStartTimestamps && isStartTimestampReset(
      previousStartTimestamp,
      previousTimestamp,
      startTimestamp,
      sample.timestamp,
    ))) {value += previousValue;}
    previousValue = sample.value;
    previousTimestamp = sample.timestamp;
    previousStartTimestamp = startTimestamp;
  }
  if (right.value < previousValue || (useStartTimestamps && isStartTimestampReset(
    previousStartTimestamp,
    previousTimestamp,
    right.startTimestamp,
    rangeEnd,
  ))) {value += previousValue;}
  return value;
}

export function* extendedFloatRangeValueSteps(
  name: string,
  samples: readonly FloatSample[],
  rangeStart: number,
  rangeEnd: number,
  lookbackDeltaMs: number,
  modifier: SelectorRangeModifier,
  useStartTimestamps: boolean,
  checkTimeout: () => void,
): Generator<RangeFunctionYield, number | undefined, RangeFunctionResume> {
  const firstIndex = Math.max(0, sampleIndexAtOrBefore(samples, rangeStart));
  const lastIndex = modifier === 'smoothed'
    ? Math.min(sampleIndexAtOrAfter(samples, rangeEnd), samples.length - 1)
    : sampleIndexAtOrBefore(samples, rangeEnd);
  const isCounter = name === 'rate' || name === 'increase';
  const first = samples[firstIndex]!;
  const lookbackStart = rangeStart - lookbackDeltaMs;
  if (invalidSmoothedFloatRange(modifier, isCounter, first, rangeEnd, lookbackStart, useStartTimestamps)) {
    return undefined;
  }
  const left = computeLeftFloatBoundary(
    samples, firstIndex, rangeStart, lookbackStart, modifier, isCounter, useStartTimestamps,
  );
  const right = computeRightFloatBoundary(samples, lastIndex, rangeEnd, isCounter, useStartTimestamps);
  let value = right.value - left.value;
  if (isCounter) {
    value = yield* applyCounterResetsSteps(
      samples,
      firstIndex,
      lastIndex,
      rangeStart,
      rangeEnd,
      left,
      right,
      useStartTimestamps,
      checkTimeout,
    );
  }
  return name === 'rate' ? value / ((rangeEnd - rangeStart) / 1_000) : value;
}

function invalidSmoothedFloatRange(
  modifier: SelectorRangeModifier,
  isCounter: boolean,
  first: FloatSample,
  rangeEnd: number,
  lookbackStart: number,
  useStartTimestamps: boolean,
): boolean {
  return modifier === 'smoothed' && first.timestamp > rangeEnd
    && (!isCounter || !startTimestampResetAfter(lookbackStart, first, useStartTimestamps)
      || startTimestampResetAfter(rangeEnd, first, useStartTimestamps));
}

export function* extendedHistogramRangeValueSteps(
  name: string,
  samples: readonly NativeHistogramSample[],
  rangeStart: number,
  rangeEnd: number,
  modifier: SelectorRangeModifier,
  useStartTimestamps: boolean,
  checkTimeout: () => void,
): Generator<RangeFunctionYield, NativeHistogram | undefined, RangeFunctionResume> {
  const firstIndex = Math.max(0, sampleIndexAtOrBefore(samples, rangeStart));
  const lastIndex = modifier === 'smoothed'
    ? Math.min(sampleIndexAtOrAfter(samples, rangeEnd), samples.length - 1)
    : sampleIndexAtOrBefore(samples, rangeEnd);
  if (modifier === 'smoothed' && samples[firstIndex]!.timestamp > rangeEnd) {return undefined;}

  const isCounter = name === 'rate' || name === 'increase';
  const first = samples[firstIndex]!;
  const last = samples[lastIndex]!;
  let left = first.histogram;
  if (modifier === 'smoothed' && first.timestamp < rangeStart) {
    const next = samples[firstIndex + 1]!;
    const interpolated = (yield {
      kind: 'histogram-interpolate',
      left: first,
      right: next,
      fraction: (rangeStart - first.timestamp) / (next.timestamp - first.timestamp),
      isCounter,
      useStartTimestamps,
    }) as NativeHistogram | undefined;
    if (!interpolated) {return undefined;}
    left = interpolated;
  }
  let right = last.histogram;
  if (modifier === 'smoothed' && last.timestamp > rangeEnd && lastIndex > 0) {
    const previous = samples[lastIndex - 1]!;
    const interpolated = (yield {
      kind: 'histogram-interpolate',
      left: previous,
      right: last,
      fraction: (rangeEnd - previous.timestamp) / (last.timestamp - previous.timestamp),
      isCounter,
      useStartTimestamps,
    }) as NativeHistogram | undefined;
    if (!interpolated) {return undefined;}
    right = interpolated;
  }

  let increase = (yield {
    kind: 'histogram-difference', previous: left, current: right,
  }) as NativeHistogram | undefined;
  if (!increase) {return undefined;}
  if (isCounter) {
    const corrections = yield* extendedHistogramCorrections(
      samples, firstIndex, lastIndex, rangeStart, left, right,
      modifier, checkTimeout,
    );
    if (corrections.length > 0) {
      increase = (yield {
        kind: 'histogram-combine',
        histograms: [increase, ...corrections],
        average: false,
      }) as NativeHistogram | undefined;
    }
    if (name === 'rate' && increase) {
      increase = (yield {
        kind: 'histogram-scale',
        histogram: increase,
        factor: 1 / ((rangeEnd - rangeStart) / 1_000),
      }) as NativeHistogram | undefined;
    }
  }
  return increase;
}

function* extendedHistogramCorrections(
  samples: readonly NativeHistogramSample[],
  firstIndex: number, lastIndex: number, rangeStart: number,
  left: NativeHistogram, right: NativeHistogram,
  modifier: SelectorRangeModifier, checkTimeout: () => void,
): Generator<RangeFunctionYield, NativeHistogram[], RangeFunctionResume> {
  let first = firstIndex + 1;
  const last = lastIndex - 1;
  let previous: NativeHistogramSample = {
    kind: 'histogram', labels: samples[firstIndex]!.labels,
    timestamp: rangeStart, histogram: left,
  };
  const following = samples[first];
  if (modifier === 'smoothed' && samples[firstIndex]!.timestamp < rangeStart
    && following) {
    const reset = (yield {
      kind: 'histogram-reset', previous: samples[firstIndex]!,
      current: following, useStartTimestamps: false,
    }) as boolean;
    if (reset) {
      previous = following;
      first += 1;
    }
  }
  if (first > last + 1) {return [];}
  const corrections: NativeHistogram[] = [];
  for (let index = first; index <= last; index += 1) {
    if ((index - first) % 1_024 === 0) {checkTimeout();}
    if (index > first && (index - first) % 1_024 === 0) {
      yield { kind: 'checkpoint' };
    }
    const current = samples[index]!;
    const reset = (yield {
      kind: 'histogram-reset', previous, current, useStartTimestamps: false,
    }) as boolean;
    if (reset) {corrections.push(previous.histogram);}
    previous = current;
  }
  const boundary: NativeHistogramSample = {
    kind: 'histogram', labels: samples[lastIndex]!.labels,
    timestamp: samples[lastIndex]!.timestamp, histogram: right,
  };
  const reset = (yield {
    kind: 'histogram-reset', previous, current: boundary,
    useStartTimestamps: false,
  }) as boolean;
  if (reset) {corrections.push(previous.histogram);}
  return corrections;
}

function* countExtendedChangesSteps(
  name: 'changes' | 'resets',
  samples: readonly Sample[],
  firstIndex: number,
  lastIndex: number,
  useStartTimestamps: boolean,
  checkTimeout: () => void,
): Generator<RangeFunctionYield, number, RangeFunctionResume> {
  let count = 0;
  for (let index = firstIndex + 1; index <= lastIndex; index += 1) {
    if ((index - firstIndex) % 1_024 === 0) {yield { kind: 'checkpoint' };}
    checkTimeout();
    const previous = samples[index - 1];
    const current = samples[index];
    if (previous && current) {
      count += yield* changedSampleCountSteps(name, previous, current, useStartTimestamps);
    }
  }
  return count;
}

function* changedSampleCountSteps(
  name: 'changes' | 'resets',
  previous: Sample,
  current: Sample,
  useStartTimestamps: boolean,
): Generator<RangeFunctionYield, number, RangeFunctionResume> {
  if (name === 'changes') {
    if (isNativeHistogramSample(previous)) {
      if (!isNativeHistogramSample(current)) {return 1;}
      const equal = (yield { kind: 'histogram-equal', left: previous.histogram, right: current.histogram }) as boolean;
      return equal ? 0 : 1;
    }
    return isNativeHistogramSample(current) || !samePromQLFloatValue(previous.value, current.value) ? 1 : 0;
  }
  if (isNativeHistogramSample(previous)) {
    if (!isNativeHistogramSample(current)) {return 1;}
    const reset = (yield { kind: 'histogram-reset', previous, current, useStartTimestamps }) as boolean;
    return reset ? 1 : 0;
  }
  return isNativeHistogramSample(current) || floatSampleHasCounterReset(previous, current, useStartTimestamps) ? 1 : 0;
}

export function* extendedRangeSampleValueSteps(
  name: string,
  samples: readonly Sample[],
  rangeStart: number,
  rangeEnd: number,
  lookbackDeltaMs: number,
  modifier: SelectorRangeModifier,
  useStartTimestamps: boolean,
  checkTimeout: () => void,
): Generator<RangeFunctionYield, number | NativeHistogram | undefined, RangeFunctionResume> {
  if (samples.length === 0 || rangeEnd <= rangeStart) {return undefined;}
  const firstIndex = Math.max(0, sampleIndexAtOrBefore(samples, rangeStart));
  const lastIndex = modifier === 'smoothed'
    ? Math.min(sampleIndexAtOrAfter(samples, rangeEnd), samples.length - 1)
    : sampleIndexAtOrBefore(samples, rangeEnd);
  if (lastIndex < 0 || samples[lastIndex]!.timestamp <= rangeStart) {return undefined;}

  if (name === 'changes' || name === 'resets') {
    return yield* countExtendedChangesSteps(name, samples, firstIndex, lastIndex, useStartTimestamps, checkTimeout);
  }

  const histograms: NativeHistogramSample[] = [];
  const floats: FloatSample[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    if (index > 0 && index % 1_024 === 0) {
      checkTimeout();
      yield { kind: 'checkpoint' };
    }
    const sample = samples[index]!;
    if (isNativeHistogramSample(sample)) {histograms.push(sample);}
    else if (isFloatVectorSample(sample)) {floats.push(sample);}
  }
  if (histograms.length > 0 && floats.length > 0) {return undefined;}
  if (histograms.length > 0) {
    return yield* extendedHistogramRangeValueSteps(
      name,
      histograms,
      rangeStart,
      rangeEnd,
      modifier,
      useStartTimestamps,
      checkTimeout,
    );
  }
  return yield* extendedFloatRangeValueSteps(
    name,
    floats,
    rangeStart,
    rangeEnd,
    lookbackDeltaMs,
    modifier,
    useStartTimestamps,
    checkTimeout,
  );
}
