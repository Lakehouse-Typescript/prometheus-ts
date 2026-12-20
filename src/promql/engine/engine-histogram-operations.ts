import { CUSTOM_BUCKET_SCHEMA, createPromQLNativeHistogram, createPromQLNativeHistogramAsync, nativeHistogramBuckets, reduceNativeHistogramBucketIndex, type NativeHistogram, type HistogramSpan } from '../../model/histogram.js';
import { histogramCountAsNumber, yieldPromQLHistogramWork, createCompensatedMean, incrementCompensatedMean, incrementCompensatedSum, compensatedMeanValue, compensatedSumValue, type CompensatedSum, type CompensatedMean } from './engine-statistics.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import {
  histogramPopulationsBySideCooperatively,
} from './engine-histogram-cooperative.js';
import {
  customBucketIndex, intersectCustomBounds,
} from './engine-histogram-custom-bounds.js';
import { combinedHistogramResetHint } from './engine-histogram-reset-hints.js';
import {
  isInReconciledZeroBucket, reconcileZeroBuckets,
} from './engine-histogram-zero-buckets.js';

export function histogramLayoutMatches(left: NativeHistogram, right: NativeHistogram): boolean {
  const sameSpans = (a: NativeHistogram['negativeSpans'], b: NativeHistogram['negativeSpans']) =>
    a.length === b.length && a.every((span, index) => span.offset === b[index]?.offset && span.length === b[index]?.length);
  return left.schema === right.schema
    && left.zeroThreshold === right.zeroThreshold
    && left.customValues.length === right.customValues.length
    && left.customValues.every((value, index) =>
      value === right.customValues[index])
    && sameSpans(left.negativeSpans, right.negativeSpans)
    && sameSpans(left.positiveSpans, right.positiveSpans);
}

function* compareHistogramEqualityLayout(
  left: NativeHistogram, right: NativeHistogram,
): Generator<number, boolean> {
  if (left.schema !== right.schema || left.zeroThreshold !== right.zeroThreshold
    || left.customValues.length !== right.customValues.length) {return false;}
  let processed = 0;
  for (let index = 0; index < left.customValues.length; index += 1) {
    if (left.customValues[index] !== right.customValues[index]) {return false;}
    if (++processed % 1_024 === 0) {yield processed;}
  }
  for (const side of ['negativeSpans', 'positiveSpans'] as const) {
    const a = left[side];
    const b = right[side];
    let aIndex = 0;
    let bIndex = 0;
    while (aIndex < a.length || bIndex < b.length) {
      let aOffset = 0;
      let aLength = 0;
      while (aIndex < a.length && aLength === 0) {
        const span = a[aIndex++]!;
        aOffset += span.offset;
        aLength = span.length;
        if (++processed % 1_024 === 0) {yield processed;}
      }
      let bOffset = 0;
      let bLength = 0;
      while (bIndex < b.length && bLength === 0) {
        const span = b[bIndex++]!;
        bOffset += span.offset;
        bLength = span.length;
        if (++processed % 1_024 === 0) {yield processed;}
      }
      if (aLength === 0 && bLength === 0) {break;}
      if (aOffset !== bOffset || aLength !== bLength) {return false;}
    }
  }
  return true;
}

async function histogramEqualityLayoutMatchesCooperatively(
  left: NativeHistogram, right: NativeHistogram, context: PromQLQueryContext,
): Promise<boolean> {
  const comparison = compareHistogramEqualityLayout(left, right);
  let step = comparison.next();
  while (!step.done) {
    await yieldPromQLHistogramWork(context, step.value);
    step = comparison.next();
  }
  return step.value;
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
  customBounds?: readonly number[],
  zeroThreshold = histogram.zeroThreshold,
): Map<number, number> {
  const populations = new Map<number, number>();
  const divisor = 2 ** (histogram.schema - schema);
  for (const bucket of nativeHistogramBuckets(histogram)) {
    if (bucket.side !== side) {continue;}
    if (isInReconciledZeroBucket(
      bucket, histogram.zeroThreshold, zeroThreshold,
    )) {
      continue;
    }
    let index = bucket.index;
    if (schema !== CUSTOM_BUCKET_SCHEMA) {
      index = reduceNativeHistogramBucketIndex(index, divisor);
    } else if (customBounds !== undefined) {
      index = customBucketIndex(histogram.customValues, index, customBounds);
    }
    populations.set(index, (populations.get(index) ?? 0) + histogramCountAsNumber(bucket.count));
  }
  return populations;
}

export function reconcileNativeHistograms(histograms: readonly NativeHistogram[]): NativeHistogram[] | undefined {
  const first = histograms[0];
  if (!first) {return undefined;}
  const custom = first.schema === CUSTOM_BUCKET_SCHEMA;
  if (histograms.some((histogram) => (histogram.schema === CUSTOM_BUCKET_SCHEMA) !== custom)) {return undefined;}
  const differentZeroBuckets = histograms.some((histogram) =>
    histogram.zeroThreshold !== first.zeroThreshold);
  const zeroPlan = differentZeroBuckets
    ? reconcileZeroBuckets(histograms) : undefined;
  if (differentZeroBuckets && !zeroPlan) {return undefined;}
  const zeroThreshold = zeroPlan?.threshold ?? first.zeroThreshold;
  let customBounds = first.customValues;
  if (custom) {
    for (let index = 1; index < histograms.length; index += 1) {
      customBounds = intersectCustomBounds(
        customBounds, histograms[index]!.customValues,
      );
    }
  }
  let schema = first.schema;
  if (!custom) {
    for (let index = 1; index < histograms.length; index += 1) {
      schema = Math.min(schema, histograms[index]!.schema);
    }
  }
  const bucketMaps = histograms.map((histogram) => ({
    negative: custom ? new Map<number, number>() : bucketPopulationMap(
      histogram, 'negative', schema, undefined, zeroThreshold,
    ),
    positive: bucketPopulationMap(
      histogram, custom ? 'custom' : 'positive', schema,
      custom ? customBounds : undefined,
      zeroThreshold,
    ),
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
      zeroCount: zeroPlan?.counts[index]
        ?? histogramCountAsNumber(histogram.zeroCount),
      zeroThreshold,
      negativeSpans,
      positiveSpans,
      customValues: customBounds,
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

function mapNativeHistogramValues(
  histogram: NativeHistogram,
  transform: (value: number) => number,
  counterResetHint: NativeHistogram['counterResetHint'],
): NativeHistogram {
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  return toFloatHistogram(
    histogram,
    transform(histogramCountAsNumber(histogram.count)),
    transform(histogram.sum),
    custom ? 0 : transform(histogramCountAsNumber(histogram.zeroCount)),
    custom ? [] : histogramPopulations(histogram, 'negative').map(transform),
    histogramPopulations(histogram, custom ? 'custom' : 'positive')
      .map(transform),
    counterResetHint,
  );
}

export function scaleNativeHistogram(
  histogram: NativeHistogram, factor: number,
): NativeHistogram {
  return mapNativeHistogramValues(
    histogram, (value) => value * factor,
    factor < 0 ? 'gauge' : histogram.counterResetHint,
  );
}

async function mapNativeHistogramValuesCooperatively(
  histogram: NativeHistogram,
  transform: (value: number) => number,
  counterResetHint: NativeHistogram['counterResetHint'],
  context: PromQLQueryContext,
): Promise<NativeHistogram> {
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  const populations = await histogramPopulationsBySideCooperatively(histogram, context);
  const scaleCounts = async (counts: readonly number[]): Promise<number[]> => {
    const scaled: number[] = [];
    for (let index = 0; index < counts.length; index += 1) {
      scaled.push(transform(counts[index]!));
      await yieldPromQLHistogramWork(context, index + 1);
    }
    return scaled;
  };
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: histogram.schema,
    count: transform(histogramCountAsNumber(histogram.count)),
    sum: transform(histogram.sum),
    zeroCount: custom ? 0
      : transform(histogramCountAsNumber(histogram.zeroCount)),
    zeroThreshold: histogram.zeroThreshold,
    negativeSpans: histogram.negativeSpans,
    positiveSpans: histogram.positiveSpans,
    customValues: histogram.customValues,
    counterResetHint,
    negativeCounts: custom ? [] : await scaleCounts(populations.negative),
    positiveCounts: await scaleCounts(populations.positive),
  }, context.checkTimeout);
}

export function scaleNativeHistogramCooperatively(
  histogram: NativeHistogram,
  factor: number,
  context: PromQLQueryContext,
): Promise<NativeHistogram> {
  return mapNativeHistogramValuesCooperatively(
    histogram, (value) => value * factor,
    factor < 0 ? 'gauge' : histogram.counterResetHint, context,
  );
}

export function divideNativeHistogramByScalar(
  histogram: NativeHistogram, divisor: number,
): NativeHistogram {
  if (divisor !== 0) {
    return mapNativeHistogramValues(
      histogram, (value) => value / divisor,
      divisor < 0 ? 'gauge' : histogram.counterResetHint,
    );
  }
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  return createPromQLNativeHistogram({
    representation: 'float',
    schema: histogram.schema,
    count: histogramCountAsNumber(histogram.count) / divisor,
    sum: histogram.sum / divisor,
    zeroCount: custom ? 0
      : histogramCountAsNumber(histogram.zeroCount) / divisor,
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
): Promise<NativeHistogram> {
  if (divisor !== 0) {
    return mapNativeHistogramValuesCooperatively(
      histogram, (value) => value / divisor,
      divisor < 0 ? 'gauge' : histogram.counterResetHint, context,
    );
  }
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: histogram.schema,
    count: histogramCountAsNumber(histogram.count) / divisor,
    sum: histogram.sum / divisor,
    zeroCount: custom ? 0
      : histogramCountAsNumber(histogram.zeroCount) / divisor,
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
  const counterResetHint = combinedHistogramResetHint(compatible);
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

const floatBits = new DataView(new ArrayBuffer(8));

function equalHistogramFloat(left: number, right: number): boolean {
  if (!Number.isNaN(left) || !Number.isNaN(right)) {
    return Object.is(left, right);
  }
  floatBits.setFloat64(0, left);
  const bits = floatBits.getBigUint64(0);
  floatBits.setFloat64(0, right);
  return bits === floatBits.getBigUint64(0);
}

function histogramTotalsEqual(
  left: NativeHistogram, right: NativeHistogram,
): boolean {
  return equalHistogramFloat(
    histogramCountAsNumber(left.count), histogramCountAsNumber(right.count),
  )
    && equalHistogramFloat(left.sum, right.sum)
    && equalHistogramFloat(
      histogramCountAsNumber(left.zeroCount),
      histogramCountAsNumber(right.zeroCount),
    );
}

function* compareHistogramBuckets(
  left: NativeHistogram, right: NativeHistogram,
): Generator<number, boolean> {
  for (const side of ['negative', 'positive'] as const) {
    const buckets = (
      histogram: NativeHistogram,
    ): readonly (number | bigint)[] => {
      if (histogram.representation === 'integer') {
        return side === 'negative'
          ? histogram.negativeDeltas : histogram.positiveDeltas;
      }
      return side === 'negative'
        ? histogram.negativeCounts : histogram.positiveCounts;
    };
    const a = buckets(left);
    const b = buckets(right);
    if (a.length !== b.length) {return false;}
    let leftCount = 0n;
    let rightCount = 0n;
    for (let index = 0; index < a.length; index += 1) {
      const x = a[index]!;
      const y = b[index]!;
      const leftValue = typeof x === 'bigint' ? Number(leftCount += x) : x;
      const rightValue = typeof y === 'bigint' ? Number(rightCount += y) : y;
      if (!equalHistogramFloat(leftValue, rightValue)) {return false;}
      if ((index + 1) % 1_024 === 0) {yield index + 1;}
    }
  }
  return true;
}

export function nativeHistogramsEqual(left: NativeHistogram, right: NativeHistogram): boolean {
  const layout = compareHistogramEqualityLayout(left, right);
  let layoutStep = layout.next();
  while (!layoutStep.done) {layoutStep = layout.next();}
  if (!layoutStep.value || !histogramTotalsEqual(left, right)) {return false;}
  const comparison = compareHistogramBuckets(left, right);
  let step = comparison.next();
  while (!step.done) {step = comparison.next();}
  return step.value;
}

export async function nativeHistogramsEqualCooperatively(
  left: NativeHistogram,
  right: NativeHistogram,
  context: PromQLQueryContext,
): Promise<boolean> {
  if (!(await histogramEqualityLayoutMatchesCooperatively(
    left, right, context,
  ))) {
    return false;
  }
  if (!histogramTotalsEqual(left, right)) {return false;}
  const comparison = compareHistogramBuckets(left, right);
  let step = comparison.next();
  while (!step.done) {
    await yieldPromQLHistogramWork(context, step.value);
    step = comparison.next();
  }
  return step.value;
}
