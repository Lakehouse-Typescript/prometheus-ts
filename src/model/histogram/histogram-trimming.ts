import { type NativeHistogramBucket, type NativeHistogramInput, type NativeHistogram, createNativeHistogram, CUSTOM_BUCKET_SCHEMA, expandSpanIndices, createPromQLNativeHistogram, type HistogramSpan } from './histogram-types.js';
import { nativeHistogramBuckets, nativeHistogramBucketsAsync } from './histogram-buckets.js';
import { histogramCheckpoint, createNativeHistogramAsync, createPromQLNativeHistogramAsync } from './histogram-async.js';
import {
  bucketSpansFromIndices, integerBucketCounts,
} from './histogram-resolution.js';

type TrimmedBucketLayout = Readonly<{
  spans: readonly HistogramSpan[]; counts: readonly number[];
}>;

function compactTrimmedBuckets(
  spans: readonly HistogramSpan[], counts: readonly number[], compact: boolean,
): TrimmedBucketLayout {
  if (!compact) {return { spans, counts };}
  const indices = expandSpanIndices(spans);
  const retained = indices.filter((_, index) => counts[index] !== 0);
  return {
    spans: bucketSpansFromIndices(retained),
    counts: counts.filter((count) => count !== 0),
  };
}

async function compactTrimmedBucketsAsync(
  spans: readonly HistogramSpan[], counts: readonly number[], compact: boolean,
  checkTimeout?: () => void,
): Promise<TrimmedBucketLayout> {
  if (!compact) {return { spans, counts };}
  const indices = await expandSpanIndicesAsync(spans, checkTimeout);
  const retained: number[] = [];
  const retainedCounts: number[] = [];
  for (let index = 0; index < indices.length; index += 1) {
    if (counts[index] !== 0) {
      retained.push(indices[index]!);
      retainedCounts.push(counts[index]!);
    }
    if ((index + 1) % 1_024 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  return { spans: bucketSpansFromIndices(retained), counts: retainedCounts };
}

export function histogramCountAsNumber(count: bigint | number): number {
  return typeof count === 'bigint' ? Number(count) : count;
}

export function histogramBucketFractionBelow(bucket: NativeHistogramBucket, threshold: number, linear: boolean): number {
  if (linear) {return (threshold - bucket.lower) / (bucket.upper - bucket.lower);}
  const logLower = Math.log2(Math.abs(bucket.lower));
  const logUpper = Math.log2(Math.abs(bucket.upper));
  const logThreshold = Math.log2(Math.abs(threshold));
  return threshold > 0
    ? (logThreshold - logLower) / (logUpper - logLower)
    : 1 - ((logThreshold - logUpper) / (logLower - logUpper));
}

export function histogramBucketMidpoint(lower: number, upper: number, positive: boolean, linear: boolean): number {
  if (!Number.isFinite(lower)) {
    if (!Number.isFinite(upper)) {return 0;}
    return upper > 0 ? upper / 2 : upper;
  }
  if (!Number.isFinite(upper)) {return lower;}
  if (linear) {return (lower + upper) / 2;}
  const geometricMean = Math.sqrt(Math.abs(lower * upper));
  return positive ? geometricMean : -geometricMean;
}

export function trimInfiniteHistogramBucket(
  bucket: NativeHistogramBucket,
  threshold: number,
  trimUpper: boolean,
  count: number,
): { count: number; midpoint: number } {
  const zeroIfInfinite = (value: number): number => Number.isFinite(value) ? value : 0;
  if (bucket.lower === -Infinity) {
    if (trimUpper) {
      if (threshold > 0 && bucket.upper > 0 && Number.isFinite(bucket.upper)) {
        return { count: count * threshold / bucket.upper, midpoint: threshold / 2 };
      }
      if (bucket.upper <= 0) {return { count, midpoint: threshold };}
      return { count: 0, midpoint: zeroIfInfinite(bucket.upper) };
    }
    if (threshold >= 0 && bucket.upper > threshold && Number.isFinite(bucket.upper)) {
      return { count: count * (1 - threshold / bucket.upper), midpoint: (threshold + bucket.upper) / 2 };
    }
    return { count: 0, midpoint: zeroIfInfinite(bucket.upper) };
  }
  if (trimUpper) {return { count: 0, midpoint: zeroIfInfinite(bucket.lower) };}
  return { count, midpoint: threshold };
}

export function trimHistogramBucket(
  bucket: NativeHistogramBucket,
  threshold: number,
  trimUpper: boolean,
  positive: boolean,
  custom: boolean,
): { count: number; midpoint: number } {
  const count = histogramCountAsNumber(bucket.count);
  const keepAll = trimUpper ? bucket.upper <= threshold : bucket.lower >= threshold;
  const containsThreshold = trimUpper ? bucket.lower < threshold : bucket.upper > threshold;
  if (keepAll) {
    return {
      count,
      midpoint: histogramBucketMidpoint(bucket.lower, bucket.upper, positive, custom),
    };
  }
  if (!containsThreshold) {return { count: 0, midpoint: 0 };}
  if (!Number.isFinite(bucket.lower) || !Number.isFinite(bucket.upper)) {
    return trimInfiniteHistogramBucket(bucket, threshold, trimUpper, count);
  }

  const underCount = count * histogramBucketFractionBelow(bucket, threshold, custom);
  return trimUpper
    ? { count: underCount, midpoint: histogramBucketMidpoint(bucket.lower, threshold, positive, custom) }
    : { count: count - underCount, midpoint: histogramBucketMidpoint(threshold, bucket.upper, positive, custom) };
}

export function trimZeroHistogramBucket(
  bucket: NativeHistogramBucket,
  threshold: number,
  hasNegative: boolean,
  hasPositive: boolean,
  trimUpper: boolean,
): { count: number; midpoint: number } {
  const effectiveLower = hasPositive && !hasNegative ? 0 : bucket.lower;
  const effectiveUpper = hasNegative && !hasPositive ? 0 : bucket.upper;
  const count = histogramCountAsNumber(bucket.count);
  if (trimUpper) {
    if (threshold <= effectiveLower) {return { count: 0, midpoint: 0 };}
    if (threshold >= effectiveUpper) {
      return { count, midpoint: (effectiveLower + effectiveUpper) / 2 };
    }
    return {
      count: count * (threshold - effectiveLower) / (effectiveUpper - effectiveLower),
      midpoint: (effectiveLower + threshold) / 2,
    };
  }
  if (threshold <= effectiveLower) {
    return { count, midpoint: (effectiveLower + effectiveUpper) / 2 };
  }
  if (threshold >= effectiveUpper) {return { count: 0, midpoint: 0 };}
  return {
    count: count * (effectiveUpper - threshold) / (effectiveUpper - effectiveLower),
    midpoint: (threshold + effectiveUpper) / 2,
  };
}

export function trimNativeHistogram(
  histogramInput: NativeHistogramInput | NativeHistogram,
  threshold: number,
  trimUpper: boolean,
): NativeHistogram | undefined {
  if (Number.isNaN(threshold)) {return undefined;}
  const histogram = createNativeHistogram(histogramInput);
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  const negativeCountsByIndex = new Map<number, number>();
  const positiveCountsByIndex = new Map<number, number>();
  const buckets = nativeHistogramBuckets(histogram);
  let updatedCount = 0;
  let updatedSum = 0;
  let hasNegative = false;
  let hasPositive = false;
  let trimmedBuckets = false;
  let zeroCount = histogramCountAsNumber(histogram.zeroCount);

  for (const bucket of buckets) {
    if (bucket.side === 'zero') {continue;}
    const originalCount = histogramCountAsNumber(bucket.count);
    const positive = bucket.side === 'positive' || bucket.side === 'custom';
    if (originalCount !== 0) {
      if (bucket.side === 'negative') {hasNegative = true;}
      else {hasPositive = true;}
    } else {continue;}
    const trimmed = trimHistogramBucket(bucket, threshold, trimUpper, positive, custom);
    if (bucket.side === 'negative') {negativeCountsByIndex.set(bucket.index, trimmed.count);}
    else {positiveCountsByIndex.set(bucket.index, trimmed.count);}
    updatedCount += trimmed.count;
    updatedSum += trimmed.midpoint * trimmed.count;
    if (trimmed.count !== originalCount) {trimmedBuckets = true;}
  }

  if (!custom) {
    const zeroBucket = buckets.find(({ side }) => side === 'zero')!;
    const originalZeroCount = histogramCountAsNumber(zeroBucket.count);
    if (originalZeroCount > 0) {
      const trimmed = trimZeroHistogramBucket(zeroBucket, threshold, hasNegative, hasPositive, trimUpper);
      zeroCount = trimmed.count;
      updatedCount += trimmed.count;
      updatedSum += trimmed.midpoint * trimmed.count;
      if (trimmed.count !== originalZeroCount) {trimmedBuckets = true;}
    }
  }

  const negativeCounts = custom
    ? []
    : expandSpanIndices(histogram.negativeSpans).map((index) =>
      negativeCountsByIndex.get(index) ?? 0);
  const positiveCounts = expandSpanIndices(histogram.positiveSpans)
    .map((index) => positiveCountsByIndex.get(index) ?? 0);
  const negative = compactTrimmedBuckets(
    histogram.negativeSpans, negativeCounts, trimmedBuckets,
  );
  const positive = compactTrimmedBuckets(
    histogram.positiveSpans, positiveCounts, trimmedBuckets,
  );
  return createPromQLNativeHistogram({
    representation: 'float',
    schema: histogram.schema,
    count: trimmedBuckets ? updatedCount : histogramCountAsNumber(histogram.count),
    sum: trimmedBuckets ? updatedSum : histogram.sum,
    zeroCount,
    zeroThreshold: histogram.zeroThreshold,
    negativeSpans: negative.spans,
    positiveSpans: positive.spans,
    customValues: histogram.customValues,
    counterResetHint: histogram.counterResetHint,
    negativeCounts: negative.counts,
    positiveCounts: positive.counts,
  });
}

export async function expandSpanIndicesAsync(
  spans: readonly HistogramSpan[],
  checkTimeout?: () => void,
): Promise<number[]> {
  const indices: number[] = [];
  let end = 0;
  for (let spanIndex = 0; spanIndex < spans.length; spanIndex += 1) {
    const span = spans[spanIndex]!;
    const start = spanIndex === 0 ? span.offset : end + span.offset;
    for (let offset = 0; offset < span.length; offset += 1) {
      indices.push(start + offset);
      if (indices.length % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
    }
    end = start + span.length;
    if ((spanIndex + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  return indices;
}

export async function trimNativeHistogramAsync(
  histogramInput: NativeHistogramInput | NativeHistogram,
  threshold: number,
  trimUpper: boolean,
  checkTimeout?: () => void,
): Promise<NativeHistogram | undefined> {
  if (Number.isNaN(threshold)) {return undefined;}
  const histogram = await createNativeHistogramAsync(histogramInput, checkTimeout);
  const custom = histogram.schema === CUSTOM_BUCKET_SCHEMA;
  const negativeCountsByIndex = new Map<number, number>();
  const positiveCountsByIndex = new Map<number, number>();
  const buckets = await nativeHistogramBucketsAsync(histogram, checkTimeout);
  let updatedCount = 0;
  let updatedSum = 0;
  let hasNegative = false;
  let hasPositive = false;
  let trimmedBuckets = false;
  let zeroCount = histogramCountAsNumber(histogram.zeroCount);
  let zeroBucket: NativeHistogramBucket | undefined;

  for (let index = 0; index < buckets.length; index += 1) {
    if ((index + 1) % 1_024 === 0) {await histogramCheckpoint(checkTimeout);}
    const bucket = buckets[index]!;
    if (bucket.side === 'zero') {
      zeroBucket = bucket;
      continue;
    }
    const originalCount = histogramCountAsNumber(bucket.count);
    const positive = bucket.side === 'positive' || bucket.side === 'custom';
    if (originalCount !== 0) {
      if (bucket.side === 'negative') {hasNegative = true;}
      else {hasPositive = true;}
    } else {continue;}
    const trimmed = trimHistogramBucket(bucket, threshold, trimUpper, positive, custom);
    if (bucket.side === 'negative') {negativeCountsByIndex.set(bucket.index, trimmed.count);}
    else {positiveCountsByIndex.set(bucket.index, trimmed.count);}
    updatedCount += trimmed.count;
    updatedSum += trimmed.midpoint * trimmed.count;
    if (trimmed.count !== originalCount) {trimmedBuckets = true;}
  }

  if (!custom) {
    if (!zeroBucket) {throw new RangeError('A native histogram zero bucket is missing');}
    const originalZeroCount = histogramCountAsNumber(zeroBucket.count);
    if (originalZeroCount > 0) {
      const trimmed = trimZeroHistogramBucket(zeroBucket, threshold, hasNegative, hasPositive, trimUpper);
      zeroCount = trimmed.count;
      updatedCount += trimmed.count;
      updatedSum += trimmed.midpoint * trimmed.count;
      if (trimmed.count !== originalZeroCount) {trimmedBuckets = true;}
    }
  }

  const negativeIndices = custom ? [] : await expandSpanIndicesAsync(histogram.negativeSpans, checkTimeout);
  const positiveIndices = await expandSpanIndicesAsync(histogram.positiveSpans, checkTimeout);
  const negativeCounts: number[] = [];
  const positiveCounts: number[] = [];
  for (const index of negativeIndices) {
    negativeCounts.push(negativeCountsByIndex.get(index) ?? 0);
    if (negativeCounts.length % 1_024 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  for (const index of positiveIndices) {
    positiveCounts.push(positiveCountsByIndex.get(index) ?? 0);
    if (positiveCounts.length % 1_024 === 0) {await histogramCheckpoint(checkTimeout);}
  }
  const negative = await compactTrimmedBucketsAsync(
    histogram.negativeSpans, negativeCounts, trimmedBuckets, checkTimeout,
  );
  const positive = await compactTrimmedBucketsAsync(
    histogram.positiveSpans, positiveCounts, trimmedBuckets, checkTimeout,
  );
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: histogram.schema,
    count: trimmedBuckets ? updatedCount : histogramCountAsNumber(histogram.count),
    sum: trimmedBuckets ? updatedSum : histogram.sum,
    zeroCount,
    zeroThreshold: histogram.zeroThreshold,
    negativeSpans: negative.spans,
    positiveSpans: positive.spans,
    customValues: histogram.customValues,
    counterResetHint: histogram.counterResetHint,
    negativeCounts: negative.counts,
    positiveCounts: positive.counts,
  }, checkTimeout);
}

export function nativeHistogramBucketCount(histogramInput: NativeHistogramInput | NativeHistogram): bigint | number {
  const histogram = createNativeHistogram(histogramInput);
  if (histogram.representation === 'integer') {
    const negative = integerBucketCounts(histogram.negativeDeltas).reduce((sum, value) => sum + value, 0n);
    const positive = integerBucketCounts(histogram.positiveDeltas).reduce((sum, value) => sum + value, 0n);
    return negative + positive + histogram.zeroCount;
  }
  return [...histogram.negativeCounts, ...histogram.positiveCounts, histogram.zeroCount]
    .reduce((sum, value) => sum + value, 0);
}
