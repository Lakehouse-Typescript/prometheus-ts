import { CUSTOM_BUCKET_SCHEMA, createPromQLNativeHistogramAsync, nativeHistogramBuckets, type NativeHistogram, type NativeHistogramSample } from '../../model/histogram.js';
import { type FloatSample } from '../../model/sample.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { reconcileNativeHistogramsCooperatively, histogramPopulationsBySideCooperatively } from './engine-histogram-cooperative.js';
import { customBoundsMatch } from './engine-histogram-custom-bounds.js';
import { histogramCountAsNumber, yieldPromQLHistogramWork } from './engine-statistics.js';
import { scaleNativeHistogramCooperatively, reconcileNativeHistograms, histogramLayoutMatches, histogramPopulations, toFloatHistogram } from './engine-histogram-operations.js';

type HistogramIncrease = {
  count: number;
  sum: number;
  zero: number;
  negative: number[];
  positive: number[];
  processed: number;
};

function hasHistogramLayoutReset(
  previous: NativeHistogram, current: NativeHistogram,
): boolean {
  return previous.schema !== CUSTOM_BUCKET_SCHEMA
    && current.schema !== CUSTOM_BUCKET_SCHEMA
    && (current.schema > previous.schema
      || current.zeroThreshold < previous.zeroThreshold);
}

export function histogramBucketKindsDiffer(
  left: NativeHistogram, right: NativeHistogram,
): boolean {
  return (left.schema === CUSTOM_BUCKET_SCHEMA)
    !== (right.schema === CUSTOM_BUCKET_SCHEMA);
}

function initialResetChangesLayout(
  previous: NativeHistogram, current: NativeHistogram,
): boolean {
  return histogramBucketKindsDiffer(previous, current)
    || (previous.schema === CUSTOM_BUCKET_SCHEMA
      && !customBoundsMatch(previous.customValues, current.customValues));
}

function zeroHistogramLike(histogram: NativeHistogram): NativeHistogram {
  return {
    representation: 'float', schema: histogram.schema,
    count: 0, sum: 0, zeroCount: 0, zeroThreshold: histogram.zeroThreshold,
    negativeSpans: [], positiveSpans: [], customValues: histogram.customValues,
    negativeCounts: [], positiveCounts: [], counterResetHint: 'unknown',
  };
}

function hasVirtualHistogramZero(
  sample: NativeHistogramSample, useStartTimestamps: boolean,
  rangeStart: number | undefined,
): boolean {
  const start = sample.startTimestamp ?? 0;
  return useStartTimestamps && rangeStart !== undefined && start !== 0
    && start > rangeStart && start < sample.timestamp;
}

async function histogramPopulationDifferencesCooperatively(
  before: NativeHistogram,
  after: NativeHistogram,
  custom: boolean,
  context: PromQLQueryContext,
): Promise<Pick<HistogramIncrease, 'negative' | 'positive' | 'processed'>> {
  const beforePopulations = await histogramPopulationsBySideCooperatively(before, context);
  const afterPopulations = await histogramPopulationsBySideCooperatively(after, context);
  const negative: number[] = [];
  const positive: number[] = [];
  let processed = 0;
  if (!custom) {
    for (let index = 0; index < afterPopulations.negative.length; index += 1) {
      negative.push(afterPopulations.negative[index]! - beforePopulations.negative[index]!);
      processed += 1;
      await yieldPromQLHistogramWork(context, processed);
    }
  }
  for (let index = 0; index < afterPopulations.positive.length; index += 1) {
    positive.push(afterPopulations.positive[index]! - beforePopulations.positive[index]!);
    processed += 1;
    await yieldPromQLHistogramWork(context, processed);
  }
  return { negative, positive, processed };
}

async function addHistogramToIncreaseCooperatively(
  increase: HistogramIncrease,
  histogram: NativeHistogram,
  custom: boolean,
  context: PromQLQueryContext,
): Promise<void> {
  increase.count += histogramCountAsNumber(histogram.count);
  increase.sum += histogram.sum;
  increase.zero += histogramCountAsNumber(histogram.zeroCount);
  const populations = await histogramPopulationsBySideCooperatively(histogram, context);
  if (!custom) {
    for (let index = 0; index < populations.negative.length; index += 1) {
      increase.negative[index] = increase.negative[index]! + populations.negative[index]!;
      increase.processed += 1;
      await yieldPromQLHistogramWork(context, increase.processed);
    }
  }
  for (let index = 0; index < populations.positive.length; index += 1) {
    increase.positive[index] = increase.positive[index]! + populations.positive[index]!;
    increase.processed += 1;
    await yieldPromQLHistogramWork(context, increase.processed);
  }
}

async function histogramIncreaseIsNonnegativeCooperatively(
  increase: Pick<HistogramIncrease, 'negative' | 'positive'>,
  context: PromQLQueryContext,
): Promise<boolean> {
  let processed = 0;
  for (const value of increase.negative) {
    if (value < 0) {return false;}
    processed += 1;
    await yieldPromQLHistogramWork(context, processed);
  }
  for (const value of increase.positive) {
    if (value < 0) {return false;}
    processed += 1;
    await yieldPromQLHistogramWork(context, processed);
  }
  return true;
}

function addHistogramToIncrease(increase: HistogramIncrease, histogram: NativeHistogram, custom: boolean): void {
  increase.count += histogramCountAsNumber(histogram.count);
  increase.sum += histogram.sum;
  increase.zero += histogramCountAsNumber(histogram.zeroCount);
  if (!custom) {
    histogramPopulations(histogram, 'negative').forEach((population, bucket) => {
      increase.negative[bucket] = increase.negative[bucket]! + population;
    });
  }
  histogramPopulations(histogram, custom ? 'custom' : 'positive').forEach((population, bucket) => {
    increase.positive[bucket] = increase.positive[bucket]! + population;
  });
}

function addResetIncreases(
  samples: readonly NativeHistogramSample[],
  useStartTimestamps: boolean,
  custom: boolean,
  increase: HistogramIncrease,
  checkTimeout?: () => void,
  originalSamples: readonly NativeHistogramSample[] = samples,
): void {
  for (let index = 1; index < samples.length; index += 1) {
    checkTimeout?.();
    const previous = samples[index - 1];
    const current = samples[index];
    if (!previous || !current || !nativeHistogramHasReset(
      originalSamples[index - 1]!, originalSamples[index]!, useStartTimestamps,
    )) {continue;}
    addHistogramToIncrease(increase, previous.histogram, custom);
  }
}

export async function nativeHistogramHasResetCooperatively(
  previous: NativeHistogramSample,
  current: NativeHistogramSample,
  useStartTimestamps: boolean,
  context: PromQLQueryContext,
): Promise<boolean> {
  const before = previous.histogram;
  const after = current.histogram;
  if (useStartTimestamps && isStartTimestampReset(
    previous.startTimestamp ?? 0,
    previous.timestamp,
    current.startTimestamp ?? 0,
    current.timestamp,
  )) {return true;}
  if (after.counterResetHint === 'reset') {return true;}
  if (after.counterResetHint === 'no-reset') {return false;}
  if (hasHistogramLayoutReset(before, after)) {return true;}
  const compatible = await reconcileNativeHistogramsCooperatively([before, after], context);
  const reconciledBefore = compatible?.[0];
  const reconciledAfter = compatible?.[1];
  if (!reconciledBefore || !reconciledAfter) {return true;}
  if (reconciledAfter.zeroThreshold > after.zeroThreshold) {return true;}
  if (histogramCountAsNumber(reconciledAfter.count) < histogramCountAsNumber(reconciledBefore.count)
    || histogramCountAsNumber(reconciledAfter.zeroCount) < histogramCountAsNumber(reconciledBefore.zeroCount)) {return true;}
  const previousPopulations = await histogramPopulationsBySideCooperatively(reconciledBefore, context);
  const currentPopulations = await histogramPopulationsBySideCooperatively(reconciledAfter, context);
  for (const side of ['negative', 'positive'] as const) {
    for (let index = 0; index < currentPopulations[side].length; index += 1) {
      if (currentPopulations[side][index]! < previousPopulations[side][index]!) {return true;}
      await yieldPromQLHistogramWork(context, index + 1);
    }
  }
  return false;
}

export async function nativeHistogramDifferenceCooperatively(
  previous: NativeHistogram,
  current: NativeHistogram,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
  const compatible = await reconcileNativeHistogramsCooperatively([previous, current], context);
  const reconciledPrevious = compatible?.[0];
  const reconciledCurrent = compatible?.[1];
  if (!reconciledPrevious || !reconciledCurrent) {return undefined;}
  const custom = reconciledCurrent.schema === CUSTOM_BUCKET_SCHEMA;
  const previousPopulations = await histogramPopulationsBySideCooperatively(reconciledPrevious, context);
  const currentPopulations = await histogramPopulationsBySideCooperatively(reconciledCurrent, context);
  const negativeCounts: number[] = [];
  const positiveCounts: number[] = [];
  let processed = 0;
  if (!custom) {
    for (let index = 0; index < currentPopulations.negative.length; index += 1) {
      negativeCounts.push(currentPopulations.negative[index]! - previousPopulations.negative[index]!);
      processed += 1;
      await yieldPromQLHistogramWork(context, processed);
    }
  }
  for (let index = 0; index < currentPopulations.positive.length; index += 1) {
    positiveCounts.push(currentPopulations.positive[index]! - previousPopulations.positive[index]!);
    processed += 1;
    await yieldPromQLHistogramWork(context, processed);
  }
  const count = histogramCountAsNumber(reconciledCurrent.count) - histogramCountAsNumber(reconciledPrevious.count);
  const zeroCount = histogramCountAsNumber(reconciledCurrent.zeroCount) - histogramCountAsNumber(reconciledPrevious.zeroCount);
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: reconciledCurrent.schema,
    count,
    sum: reconciledCurrent.sum - reconciledPrevious.sum,
    zeroCount,
    zeroThreshold: reconciledCurrent.zeroThreshold,
    negativeSpans: reconciledCurrent.negativeSpans,
    positiveSpans: reconciledCurrent.positiveSpans,
    customValues: reconciledCurrent.customValues,
    counterResetHint: 'gauge',
    negativeCounts,
    positiveCounts,
  }, context.checkTimeout);
}

export async function nativeHistogramCounterIncreaseCooperatively(
  samples: readonly NativeHistogramSample[],
  useStartTimestamps: boolean,
  rangeStart: number | undefined,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
  if (samples.length === 0) {return undefined;}
  if (samples.length === 1
    && !hasVirtualHistogramZero(samples[0]!, useStartTimestamps, rangeStart)) {
    return undefined;
  }
  if (samples.length > 1
    && initialResetChangesLayout(samples[0]!.histogram, samples[1]!.histogram)
    && !hasVirtualHistogramZero(samples[0]!, useStartTimestamps, rangeStart)
    && await nativeHistogramHasResetCooperatively(
      samples[0]!, samples[1]!, useStartTimestamps, context,
    )) {
    samples = [
      { ...samples[0]!, histogram: zeroHistogramLike(samples[1]!.histogram) },
      ...samples.slice(1),
    ];
  }
  const histograms: NativeHistogram[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    histograms.push(sample.histogram);
    await yieldPromQLHistogramWork(context, index + 1);
  }
  const compatible = await reconcileNativeHistogramsCooperatively(histograms, context);
  if (!compatible || compatible.length !== samples.length) {return undefined;}
  const firstSample = samples[0]!;
  const first = compatible[0]!;
  const last = compatible.at(-1)!;
  const firstStartTimestamp = firstSample.startTimestamp ?? 0;
  const hasVirtualZero = useStartTimestamps
    && rangeStart !== undefined
    && firstStartTimestamp !== 0
    && firstStartTimestamp > rangeStart
    && firstStartTimestamp < firstSample.timestamp;
  const custom = first.schema === CUSTOM_BUCKET_SCHEMA;
  const populationIncrease = await histogramPopulationDifferencesCooperatively(first, last, custom, context);
  const increase: HistogramIncrease = {
    count: histogramCountAsNumber(last.count) - histogramCountAsNumber(first.count),
    sum: last.sum - first.sum,
    zero: histogramCountAsNumber(last.zeroCount) - histogramCountAsNumber(first.zeroCount),
    ...populationIncrease,
  };

  for (let index = 1; index < samples.length; index += 1) {
    const previous = samples[index - 1]!;
    const current = samples[index]!;
    if (await nativeHistogramHasResetCooperatively(previous, current, useStartTimestamps, context)) {
      await addHistogramToIncreaseCooperatively(increase, compatible[index - 1]!, custom, context);
    }
    await yieldPromQLHistogramWork(context, index);
  }

  if (hasVirtualZero) {
    await addHistogramToIncreaseCooperatively(increase, first, custom, context);
  }

  if (increase.count < 0 || increase.zero < 0) {return undefined;}
  if (!await histogramIncreaseIsNonnegativeCooperatively(increase, context)) {return undefined;}
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: last.schema,
    count: increase.count,
    sum: increase.sum,
    zeroCount: increase.zero,
    zeroThreshold: last.zeroThreshold,
    negativeSpans: last.negativeSpans,
    positiveSpans: last.positiveSpans,
    customValues: last.customValues,
    counterResetHint: 'gauge',
    negativeCounts: increase.negative,
    positiveCounts: increase.positive,
  }, context.checkTimeout);
}

export async function interpolateNativeHistogramCooperatively(
  left: NativeHistogramSample,
  right: NativeHistogramSample,
  fraction: number,
  isCounter: boolean,
  useStartTimestamps: boolean,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
  const compatible = await reconcileNativeHistogramsCooperatively([left.histogram, right.histogram], context);
  const alignedLeft = compatible?.[0];
  const alignedRight = compatible?.[1];
  if (!alignedLeft || !alignedRight) {return undefined;}
  if (isCounter && await nativeHistogramHasResetCooperatively(left, right, useStartTimestamps, context)) {
    return scaleNativeHistogramCooperatively(alignedRight, fraction, context);
  }
  const custom = alignedLeft.schema === CUSTOM_BUCKET_SCHEMA;
  const leftPopulations = await histogramPopulationsBySideCooperatively(alignedLeft, context);
  const rightPopulations = await histogramPopulationsBySideCooperatively(alignedRight, context);
  const interpolate = (before: number, after: number) => before + (after - before) * fraction;
  const negativeCounts: number[] = [];
  const positiveCounts: number[] = [];
  let processed = 0;
  if (!custom) {
    for (let index = 0; index < leftPopulations.negative.length; index += 1) {
      negativeCounts.push(interpolate(leftPopulations.negative[index]!, rightPopulations.negative[index]!));
      processed += 1;
      await yieldPromQLHistogramWork(context, processed);
    }
  }
  for (let index = 0; index < leftPopulations.positive.length; index += 1) {
    positiveCounts.push(interpolate(leftPopulations.positive[index]!, rightPopulations.positive[index]!));
    processed += 1;
    await yieldPromQLHistogramWork(context, processed);
  }
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: alignedLeft.schema,
    count: interpolate(histogramCountAsNumber(alignedLeft.count), histogramCountAsNumber(alignedRight.count)),
    sum: interpolate(alignedLeft.sum, alignedRight.sum),
    zeroCount: interpolate(histogramCountAsNumber(alignedLeft.zeroCount), histogramCountAsNumber(alignedRight.zeroCount)),
    zeroThreshold: alignedLeft.zeroThreshold,
    negativeSpans: alignedLeft.negativeSpans,
    positiveSpans: alignedLeft.positiveSpans,
    customValues: alignedLeft.customValues,
    counterResetHint: alignedLeft.counterResetHint === 'gauge' && alignedRight.counterResetHint === 'gauge' ? 'gauge' : 'unknown',
    negativeCounts,
    positiveCounts,
  }, context.checkTimeout);
}

export function isStartTimestampReset(
  previousStartTimestamp: number,
  previousTimestamp: number,
  currentStartTimestamp: number,
  currentTimestamp: number,
): boolean {
  if (previousStartTimestamp === currentStartTimestamp
    || currentStartTimestamp === 0
    || currentStartTimestamp >= currentTimestamp) {return false;}
  if (currentStartTimestamp < previousTimestamp) {return false;}
  if (currentStartTimestamp > previousTimestamp) {return true;}
  if (previousStartTimestamp > previousTimestamp) {return false;}
  return previousStartTimestamp !== 0 && previousStartTimestamp !== previousTimestamp;
}

export function floatSampleHasCounterReset(previous: FloatSample, current: FloatSample, useStartTimestamps: boolean): boolean {
  return current.value < previous.value || (useStartTimestamps && isStartTimestampReset(
    previous.startTimestamp ?? 0,
    previous.timestamp,
    current.startTimestamp ?? 0,
    current.timestamp,
  ));
}

export function nativeHistogramHasReset(
  previous: NativeHistogramSample,
  current: NativeHistogramSample,
  useStartTimestamps: boolean,
): boolean {
  const before = previous.histogram;
  const after = current.histogram;
  if (useStartTimestamps && isStartTimestampReset(
    previous.startTimestamp ?? 0,
    previous.timestamp,
    current.startTimestamp ?? 0,
    current.timestamp,
  )) {return true;}
  if (after.counterResetHint === 'reset') {return true;}
  if (after.counterResetHint === 'no-reset') {return false;}
  if (hasHistogramLayoutReset(before, after)) {return true;}
  const [reconciledBefore, reconciledAfter] = reconcileNativeHistograms([before, after]) ?? [];
  if (!reconciledBefore || !reconciledAfter || !histogramLayoutMatches(reconciledBefore, reconciledAfter)) {return true;}
  if (reconciledAfter.zeroThreshold > after.zeroThreshold) {return true;}
  if (histogramCountAsNumber(reconciledAfter.count) < histogramCountAsNumber(reconciledBefore.count)) {return true;}
  const previousBuckets = nativeHistogramBuckets(reconciledBefore);
  const currentBuckets = nativeHistogramBuckets(reconciledAfter);
  return currentBuckets.some((bucket, index) =>
    histogramCountAsNumber(bucket.count) < histogramCountAsNumber(previousBuckets[index]!.count));
}

export function nativeHistogramDifference(previous: NativeHistogram, current: NativeHistogram): NativeHistogram | undefined {
  const [reconciledPrevious, reconciledCurrent] = reconcileNativeHistograms([previous, current]) ?? [];
  if (!reconciledPrevious || !reconciledCurrent || !histogramLayoutMatches(reconciledPrevious, reconciledCurrent)) {return undefined;}
  const custom = reconciledCurrent.schema === CUSTOM_BUCKET_SCHEMA;
  const negativePrevious = custom ? [] : histogramPopulations(reconciledPrevious, 'negative');
  const negativeCurrent = custom ? [] : histogramPopulations(reconciledCurrent, 'negative');
  const positivePrevious = histogramPopulations(reconciledPrevious, custom ? 'custom' : 'positive');
  const positiveCurrent = histogramPopulations(reconciledCurrent, custom ? 'custom' : 'positive');
  const negativeCounts = negativeCurrent.map((count, index) => count - negativePrevious[index]!);
  const positiveCounts = positiveCurrent.map((count, index) => count - positivePrevious[index]!);
  const count = histogramCountAsNumber(reconciledCurrent.count) - histogramCountAsNumber(reconciledPrevious.count);
  const zeroCount = histogramCountAsNumber(reconciledCurrent.zeroCount) - histogramCountAsNumber(reconciledPrevious.zeroCount);
  return toFloatHistogram(
    reconciledCurrent,
    count,
    reconciledCurrent.sum - reconciledPrevious.sum,
    zeroCount,
    negativeCounts,
    positiveCounts,
    'gauge',
  );
}

export function nativeHistogramCounterIncrease(
  samples: readonly NativeHistogramSample[],
  useStartTimestamps: boolean,
  rangeStart?: number,
  checkTimeout?: () => void,
): NativeHistogram | undefined {
  if (samples.length === 0) {return undefined;}
  if (samples.length === 1
    && !hasVirtualHistogramZero(samples[0]!, useStartTimestamps, rangeStart)) {
    return undefined;
  }
  if (samples.length > 1
    && initialResetChangesLayout(samples[0]!.histogram, samples[1]!.histogram)
    && !hasVirtualHistogramZero(samples[0]!, useStartTimestamps, rangeStart)
    && nativeHistogramHasReset(samples[0]!, samples[1]!, useStartTimestamps)) {
    samples = [
      { ...samples[0]!, histogram: zeroHistogramLike(samples[1]!.histogram) },
      ...samples.slice(1),
    ];
  }
  const compatible = reconcileNativeHistograms(samples.map((sample) => sample.histogram));
  if (!compatible || compatible.length !== samples.length) {return undefined;}
  const normalizedSamples = samples.map((sample, index) => ({ ...sample, histogram: compatible[index]! }));
  const first = normalizedSamples[0]!;
  const last = normalizedSamples.at(-1)!;
  const firstStartTimestamp = first.startTimestamp ?? 0;
  const hasVirtualZero = useStartTimestamps
    && rangeStart !== undefined
    && firstStartTimestamp !== 0
    && firstStartTimestamp > rangeStart
    && firstStartTimestamp < first.timestamp;
  const custom = first.histogram.schema === CUSTOM_BUCKET_SCHEMA;
  const firstNegative = custom ? [] : histogramPopulations(first.histogram, 'negative');
  const lastNegative = custom ? [] : histogramPopulations(last.histogram, 'negative');
  const firstPositive = histogramPopulations(first.histogram, custom ? 'custom' : 'positive');
  const lastPositive = histogramPopulations(last.histogram, custom ? 'custom' : 'positive');
  const increase: HistogramIncrease = {
    negative: lastNegative.map((count, index) => count - firstNegative[index]!),
    positive: lastPositive.map((count, index) => count - firstPositive[index]!),
    count: histogramCountAsNumber(last.histogram.count) - histogramCountAsNumber(first.histogram.count),
    sum: last.histogram.sum - first.histogram.sum,
    zero: histogramCountAsNumber(last.histogram.zeroCount) - histogramCountAsNumber(first.histogram.zeroCount),
    processed: 0,
  };
  addResetIncreases(
    normalizedSamples, useStartTimestamps, custom, increase,
    checkTimeout, samples,
  );

  if (hasVirtualZero) {
    addHistogramToIncrease(increase, first.histogram, custom);
  }

  if (increase.count < 0 || increase.zero < 0
    || increase.negative.some((value) => value < 0) || increase.positive.some((value) => value < 0)) {return undefined;}
  return toFloatHistogram(last.histogram, increase.count, increase.sum, increase.zero, increase.negative, increase.positive, 'gauge');
}
