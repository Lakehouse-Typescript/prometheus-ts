import { CUSTOM_BUCKET_SCHEMA, createPromQLNativeHistogram, createPromQLNativeHistogramAsync, nativeHistogramBuckets, reduceNativeHistogramBucketIndex, type NativeHistogram, type HistogramSpan } from '../../model/histogram.js';
import { histogramCountAsNumber, yieldPromQLHistogramWork, createCompensatedMean, incrementCompensatedMean, incrementCompensatedSum, compensatedMeanValue, compensatedSumValue, type CompensatedSum, type CompensatedMean } from './engine-statistics.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { histogramPopulationsBySideCooperatively, reconcileNativeHistogramsCooperatively } from './engine-histogram-cooperative.js';

export function histogramLayoutMatches(left: NativeHistogram, right: NativeHistogram): boolean {
  const sameSpans = (a: NativeHistogram['negativeSpans'], b: NativeHistogram['negativeSpans']) =>
    a.length === b.length && a.every((span, index) => span.offset === b[index]?.offset && span.length === b[index]?.length);
  return left.schema === right.schema
    && left.zeroThreshold === right.zeroThreshold
    && left.customValues.length === right.customValues.length
    && left.customValues.every((value, index) => Object.is(value, right.customValues[index]))
    && sameSpans(left.negativeSpans, right.negativeSpans)
    && sameSpans(left.positiveSpans, right.positiveSpans);
}

export function histogramPopulations(histogram: NativeHistogram, side: 'negative' | 'positive' | 'custom'): number[] {
  return nativeHistogramBuckets(histogram)
    .filter((bucket) => bucket.side === side)
    .sort((left, right) => left.index - right.index)
    .map((bucket) => histogramCountAsNumber(bucket.count));
}

export function bucketSpans(indices: readonly number[]): readonly HistogramSpan[] {
  const sorted = [...new Set(indices)].sort((left, right) => left - right);
  if (sorted.length === 0) {return [];}
  const runs: { start: number; end: number }[] = [];
  for (const index of sorted) {
    const last = runs.at(-1);
    if (last && index === last.end + 1) {last.end = index;}
    else {runs.push({ start: index, end: index });}
  }
  let previousEnd = 0;
  return runs.map((run, index) => {
    const span = { offset: index === 0 ? run.start : run.start - previousEnd, length: run.end - run.start + 1 };
    previousEnd = run.end + 1;
    return span;
  });
}

export function bucketPopulationMap(
  histogram: NativeHistogram,
  side: 'negative' | 'positive' | 'custom',
  schema: number,
): Map<number, number> {
  const populations = new Map<number, number>();
  const divisor = 2 ** (histogram.schema - schema);
  for (const bucket of nativeHistogramBuckets(histogram)) {
    if (bucket.side !== side) {continue;}
    const index = schema === CUSTOM_BUCKET_SCHEMA
      ? bucket.index
      : reduceNativeHistogramBucketIndex(bucket.index, divisor);
    populations.set(index, (populations.get(index) ?? 0) + histogramCountAsNumber(bucket.count));
  }
  return populations;
}

export function reconcileNativeHistograms(histograms: readonly NativeHistogram[]): NativeHistogram[] | undefined {
  const first = histograms[0];
  if (!first) {return undefined;}
  const custom = first.schema === CUSTOM_BUCKET_SCHEMA;
  if (histograms.some((histogram) => (histogram.schema === CUSTOM_BUCKET_SCHEMA) !== custom)) {return undefined;}
  if (histograms.some((histogram) => histogram.zeroThreshold !== first.zeroThreshold
    || histogram.customValues.length !== first.customValues.length
    || !histogram.customValues.every((value, index) => Object.is(value, first.customValues[index])))) {return undefined;}
  let schema = first.schema;
  if (!custom) {
    for (let index = 1; index < histograms.length; index += 1) {
      schema = Math.min(schema, histograms[index]!.schema);
    }
  }
  const bucketMaps = histograms.map((histogram) => ({
    negative: custom ? new Map<number, number>() : bucketPopulationMap(histogram, 'negative', schema),
    positive: bucketPopulationMap(histogram, custom ? 'custom' : 'positive', schema),
  }));
  const negativeIndices = [...new Set(bucketMaps.flatMap(({ negative }) => [...negative.keys()]))].sort((a, b) => a - b);
  const positiveIndices = [...new Set(bucketMaps.flatMap(({ positive }) => [...positive.keys()]))].sort((a, b) => a - b);
  const negativeSpans = custom ? [] : bucketSpans(negativeIndices);
  const positiveSpans = bucketSpans(positiveIndices);
  return histograms.map((histogram, index) => {
    const populations = bucketMaps[index]!;
    return createPromQLNativeHistogram({
      representation: 'float',
      schema,
      count: histogramCountAsNumber(histogram.count),
      sum: histogram.sum,
      zeroCount: histogramCountAsNumber(histogram.zeroCount),
      zeroThreshold: histogram.zeroThreshold,
      negativeSpans,
      positiveSpans,
      customValues: histogram.customValues,
      counterResetHint: histogram.counterResetHint,
      negativeCounts: negativeIndices.map((bucket) => populations.negative.get(bucket) ?? 0),
      positiveCounts: positiveIndices.map((bucket) => populations.positive.get(bucket) ?? 0),
    });
  });
}

export function toFloatHistogram(
  template: NativeHistogram,
  count: number,
  sum: number,
  zeroCount: number,
  negativeCounts: readonly number[],
  positiveCounts: readonly number[],
  counterResetHint: NativeHistogram['counterResetHint'],
): NativeHistogram {
  return createPromQLNativeHistogram({
    representation: 'float',
    schema: template.schema,
    count,
    sum,
    zeroCount,
    zeroThreshold: template.zeroThreshold,
    negativeSpans: template.negativeSpans,
    positiveSpans: template.positiveSpans,
    customValues: template.customValues,
    counterResetHint,
    negativeCounts,
    positiveCounts,
  });
}

export function scaleNativeHistogram(histogram: NativeHistogram, factor: number): NativeHistogram | undefined {
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  return toFloatHistogram(
    histogram,
    histogramCountAsNumber(histogram.count) * factor,
    histogram.sum * factor,
    histogramCountAsNumber(histogram.zeroCount) * factor,
    custom ? [] : histogramPopulations(histogram, 'negative').map((count) => count * factor),
    histogramPopulations(histogram, custom ? 'custom' : 'positive').map((count) => count * factor),
    factor < 0 ? 'gauge' : histogram.counterResetHint,
  );
}

export async function scaleNativeHistogramCooperatively(
  histogram: NativeHistogram,
  factor: number,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  const populations = await histogramPopulationsBySideCooperatively(histogram, context);
  const scaleCounts = async (counts: readonly number[]): Promise<number[]> => {
    const scaled: number[] = [];
    for (let index = 0; index < counts.length; index += 1) {
      scaled.push(counts[index]! * factor);
      await yieldPromQLHistogramWork(context, index + 1);
    }
    return scaled;
  };
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: histogram.schema,
    count: histogramCountAsNumber(histogram.count) * factor,
    sum: histogram.sum * factor,
    zeroCount: histogramCountAsNumber(histogram.zeroCount) * factor,
    zeroThreshold: histogram.zeroThreshold,
    negativeSpans: histogram.negativeSpans,
    positiveSpans: histogram.positiveSpans,
    customValues: histogram.customValues,
    counterResetHint: factor < 0 ? 'gauge' : histogram.counterResetHint,
    negativeCounts: custom ? [] : await scaleCounts(populations.negative),
    positiveCounts: await scaleCounts(populations.positive),
  }, context.checkTimeout);
}

export function divideNativeHistogramByScalar(histogram: NativeHistogram, divisor: number): NativeHistogram | undefined {
  if (divisor !== 0) {return scaleNativeHistogram(histogram, 1 / divisor);}
  const divideByZero = (value: number): number =>
    value === 0 || Number.isNaN(value) ? Number.NaN : Math.sign(value) * Number.POSITIVE_INFINITY;
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  return createPromQLNativeHistogram({
    representation: 'float',
    schema: histogram.schema,
    count: divideByZero(histogramCountAsNumber(histogram.count)),
    sum: divideByZero(histogram.sum),
    zeroCount: custom ? 0 : divideByZero(histogramCountAsNumber(histogram.zeroCount)),
    zeroThreshold: histogram.zeroThreshold,
    negativeSpans: [],
    positiveSpans: [],
    customValues: histogram.customValues,
    counterResetHint: histogram.counterResetHint,
    negativeCounts: [],
    positiveCounts: [],
  });
}

export async function divideNativeHistogramByScalarCooperatively(
  histogram: NativeHistogram,
  divisor: number,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
  if (divisor !== 0) {return scaleNativeHistogramCooperatively(histogram, 1 / divisor, context);}
  const divideByZero = (value: number): number =>
    value === 0 || Number.isNaN(value) ? Number.NaN : Math.sign(value) * Number.POSITIVE_INFINITY;
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: histogram.schema,
    count: divideByZero(histogramCountAsNumber(histogram.count)),
    sum: divideByZero(histogram.sum),
    zeroCount: custom ? 0 : divideByZero(histogramCountAsNumber(histogram.zeroCount)),
    zeroThreshold: histogram.zeroThreshold,
    negativeSpans: [],
    positiveSpans: [],
    customValues: histogram.customValues,
    counterResetHint: histogram.counterResetHint,
    negativeCounts: [],
    positiveCounts: [],
  }, context.checkTimeout);
}

export function combineNativeHistograms(histograms: readonly NativeHistogram[], average = false): NativeHistogram | undefined {
  const compatible = reconcileNativeHistograms(histograms);
  const first = compatible?.[0];
  if (!first || compatible.length !== histograms.length
    || compatible.some((histogram) => !histogramLayoutMatches(first, histogram))) {return undefined;}
  const custom = first.schema === CUSTOM_BUCKET_SCHEMA;
  const createAccumulator = (value: number): CompensatedSum | CompensatedMean => average
    ? createCompensatedMean(value)
    : { value: 0, correction: 0 };
  const count = createAccumulator(histogramCountAsNumber(first.count));
  const sum = createAccumulator(first.sum);
  const zeroCount = createAccumulator(histogramCountAsNumber(first.zeroCount));
  const negativeCounts = (custom ? [] : histogramPopulations(first, 'negative')).map(createAccumulator);
  const positiveCounts = histogramPopulations(first, custom ? 'custom' : 'positive').map(createAccumulator);
  const accumulate = (accumulator: CompensatedSum | CompensatedMean, value: number, sampleCount: number): void => {
    if ('incrementalMean' in accumulator) {incrementCompensatedMean(accumulator, value, sampleCount);}
    else {incrementCompensatedSum(accumulator, value);}
  };
  const resolve = (accumulator: CompensatedSum | CompensatedMean): number => 'incrementalMean' in accumulator
    ? compensatedMeanValue(accumulator, compatible.length)
    : compensatedSumValue(accumulator);
  for (let histogramIndex = average ? 1 : 0; histogramIndex < compatible.length; histogramIndex += 1) {
    const histogram = compatible[histogramIndex]!;
    const sampleCount = histogramIndex + 1;
    accumulate(count, histogramCountAsNumber(histogram.count), sampleCount);
    accumulate(sum, histogram.sum, sampleCount);
    accumulate(zeroCount, histogramCountAsNumber(histogram.zeroCount), sampleCount);
    if (!custom) {
      histogramPopulations(histogram, 'negative').forEach((population, index) => {
        accumulate(negativeCounts[index]!, population, sampleCount);
      });
    }
    histogramPopulations(histogram, custom ? 'custom' : 'positive').forEach((population, index) => {
      accumulate(positiveCounts[index]!, population, sampleCount);
    });
  }
  const counterResetHint = compatible.some((histogram) => histogram.counterResetHint === 'gauge') ? 'gauge' : 'unknown';
  return toFloatHistogram(
    first,
    resolve(count),
    resolve(sum),
    resolve(zeroCount),
    negativeCounts.map(resolve),
    positiveCounts.map(resolve),
    counterResetHint,
  );
}

export function nativeHistogramsEqual(left: NativeHistogram, right: NativeHistogram): boolean {
  const [compatibleLeft, compatibleRight] = reconcileNativeHistograms([left, right]) ?? [];
  if (!compatibleLeft || !compatibleRight
    || !histogramLayoutMatches(compatibleLeft, compatibleRight)
    || histogramCountAsNumber(compatibleLeft.count) !== histogramCountAsNumber(compatibleRight.count)
    || !Object.is(compatibleLeft.sum, compatibleRight.sum)
    || histogramCountAsNumber(compatibleLeft.zeroCount) !== histogramCountAsNumber(compatibleRight.zeroCount)) {return false;}
  const leftBuckets = nativeHistogramBuckets(compatibleLeft);
  const rightBuckets = nativeHistogramBuckets(compatibleRight);
  return leftBuckets.length === rightBuckets.length && leftBuckets.every((bucket, index) => {
    const other = rightBuckets[index];
    return other !== undefined
      && bucket.side === other.side
      && Object.is(bucket.lower, other.lower)
      && Object.is(bucket.upper, other.upper)
      && histogramCountAsNumber(bucket.count) === histogramCountAsNumber(other.count);
  });
}

export async function nativeHistogramsEqualCooperatively(
  left: NativeHistogram,
  right: NativeHistogram,
  context: PromQLQueryContext,
): Promise<boolean> {
  const compatible = await reconcileNativeHistogramsCooperatively([left, right], context);
  const compatibleLeft = compatible?.[0];
  const compatibleRight = compatible?.[1];
  if (!compatibleLeft || !compatibleRight
    || histogramCountAsNumber(compatibleLeft.count) !== histogramCountAsNumber(compatibleRight.count)
    || !Object.is(compatibleLeft.sum, compatibleRight.sum)
    || histogramCountAsNumber(compatibleLeft.zeroCount) !== histogramCountAsNumber(compatibleRight.zeroCount)) {return false;}
  const leftPopulations = await histogramPopulationsBySideCooperatively(compatibleLeft, context);
  const rightPopulations = await histogramPopulationsBySideCooperatively(compatibleRight, context);
  for (const side of ['negative', 'positive'] as const) {
    if (leftPopulations[side].length !== rightPopulations[side].length) {return false;}
    for (let index = 0; index < leftPopulations[side].length; index += 1) {
      if (leftPopulations[side][index] !== rightPopulations[side][index]) {return false;}
      await yieldPromQLHistogramWork(context, index + 1);
    }
  }
  return true;
}
