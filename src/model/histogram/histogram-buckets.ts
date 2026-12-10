import { sortCooperatively } from '../../util/sort.js';
import { type NativeHistogram, type NativeHistogramBucket, type HistogramSpan, type NativeHistogramInput, createNativeHistogram, CUSTOM_BUCKET_SCHEMA } from './histogram-types.js';
import { histogramCheckpoint, createNativeHistogramAsync } from './histogram-async.js';

export function bucketUpperBound(schema: number, index: number): number {
  const maximumFiniteBucketIndex = 1_024 * (2 ** schema);
  if (index === maximumFiniteBucketIndex) {return Number.MAX_VALUE;}
  if (index > maximumFiniteBucketIndex) {return Number.POSITIVE_INFINITY;}
  return 2 ** ((2 ** -schema) * index);
}

export function createHistogramBucket(
  histogram: NativeHistogram,
  side: 'negative' | 'positive' | 'custom',
  index: number,
  count: bigint | number,
): NativeHistogramBucket {
  if (side === 'custom') {
    const lower = index === 0 ? Number.NEGATIVE_INFINITY : histogram.customValues[index - 1]!;
    const upper = histogram.customValues[index] ?? Number.POSITIVE_INFINITY;
    return Object.freeze({ side, index, lower, upper, lowerInclusive: index === 0, upperInclusive: true, count });
  }
  const upper = bucketUpperBound(histogram.schema, index);
  const lower = bucketUpperBound(histogram.schema, index - 1);
  return Object.freeze({
    side,
    index,
    lower: side === 'negative' ? -upper : lower,
    upper: side === 'negative' ? -lower : upper,
    lowerInclusive: side === 'negative',
    upperInclusive: side !== 'negative',
    count,
  });
}

export function appendExpandedBuckets(
  output: NativeHistogramBucket[],
  histogram: NativeHistogram,
  side: 'negative' | 'positive' | 'custom',
  spans: readonly HistogramSpan[],
  values: readonly (bigint | number)[],
): void {
  let end = 0;
  let valueIndex = 0;
  let integerCount = 0n;
  for (let spanIndex = 0; spanIndex < spans.length; spanIndex += 1) {
    const span = spans[spanIndex]!;
    const start = spanIndex === 0 ? span.offset : end + span.offset;
    for (let offset = 0; offset < span.length; offset += 1) {
      const rawCount = values[valueIndex++]!;
      const count = typeof rawCount === 'bigint' ? (integerCount += rawCount) : rawCount;
      output.push(createHistogramBucket(histogram, side, start + offset, count));
    }
    end = start + span.length;
  }
}

export async function appendExpandedBucketsAsync(
  output: NativeHistogramBucket[],
  histogram: NativeHistogram,
  side: 'negative' | 'positive' | 'custom',
  spans: readonly HistogramSpan[],
  values: readonly (bigint | number)[],
  checkTimeout?: () => void,
): Promise<void> {
  let end = 0;
  let valueIndex = 0;
  let integerCount = 0n;
  for (let spanIndex = 0; spanIndex < spans.length; spanIndex += 1) {
    const span = spans[spanIndex]!;
    const start = spanIndex === 0 ? span.offset : end + span.offset;
    for (let offset = 0; offset < span.length; offset += 1) {
      const rawCount = values[valueIndex++]!;
      const count = typeof rawCount === 'bigint' ? (integerCount += rawCount) : rawCount;
      output.push(createHistogramBucket(histogram, side, start + offset, count));
      if (valueIndex % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
    }
    end = start + span.length;
    if ((spanIndex + 1) % 4_096 === 0) {await histogramCheckpoint(checkTimeout);}
  }
}

export function compareHistogramBuckets(left: NativeHistogramBucket, right: NativeHistogramBucket): number {
  return left.lower - right.lower || left.upper - right.upper;
}

export function nativeHistogramBuckets(histogramInput: NativeHistogramInput | NativeHistogram): readonly NativeHistogramBucket[] {
  const histogram = createNativeHistogram(histogramInput);
  const buckets: NativeHistogramBucket[] = [];
  if (histogram.representation === 'integer') {
    appendExpandedBuckets(buckets, histogram, histogram.schema === CUSTOM_BUCKET_SCHEMA ? 'custom' : 'negative', histogram.negativeSpans, histogram.negativeDeltas);
    appendExpandedBuckets(buckets, histogram, histogram.schema === CUSTOM_BUCKET_SCHEMA ? 'custom' : 'positive', histogram.positiveSpans, histogram.positiveDeltas);
  } else {
    appendExpandedBuckets(buckets, histogram, histogram.schema === CUSTOM_BUCKET_SCHEMA ? 'custom' : 'negative', histogram.negativeSpans, histogram.negativeCounts);
    appendExpandedBuckets(buckets, histogram, histogram.schema === CUSTOM_BUCKET_SCHEMA ? 'custom' : 'positive', histogram.positiveSpans, histogram.positiveCounts);
  }
  if (histogram.schema !== CUSTOM_BUCKET_SCHEMA) {
    buckets.push(Object.freeze({
      side: 'zero',
      index: 0,
      lower: -histogram.zeroThreshold,
      upper: histogram.zeroThreshold,
      lowerInclusive: true,
      upperInclusive: true,
      count: histogram.zeroCount,
    }));
  }
  buckets.sort(compareHistogramBuckets);
  return Object.freeze(buckets);
}

export async function nativeHistogramBucketsAsync(
  histogramInput: NativeHistogramInput | NativeHistogram,
  checkTimeout?: () => void,
): Promise<readonly NativeHistogramBucket[]> {
  const histogram = await createNativeHistogramAsync(histogramInput, checkTimeout);
  const buckets: NativeHistogramBucket[] = [];
  if (histogram.representation === 'integer') {
    await appendExpandedBucketsAsync(buckets, histogram, histogram.schema === CUSTOM_BUCKET_SCHEMA ? 'custom' : 'negative', histogram.negativeSpans, histogram.negativeDeltas, checkTimeout);
    await appendExpandedBucketsAsync(buckets, histogram, histogram.schema === CUSTOM_BUCKET_SCHEMA ? 'custom' : 'positive', histogram.positiveSpans, histogram.positiveDeltas, checkTimeout);
  } else {
    await appendExpandedBucketsAsync(buckets, histogram, histogram.schema === CUSTOM_BUCKET_SCHEMA ? 'custom' : 'negative', histogram.negativeSpans, histogram.negativeCounts, checkTimeout);
    await appendExpandedBucketsAsync(buckets, histogram, histogram.schema === CUSTOM_BUCKET_SCHEMA ? 'custom' : 'positive', histogram.positiveSpans, histogram.positiveCounts, checkTimeout);
  }
  if (histogram.schema !== CUSTOM_BUCKET_SCHEMA) {
    buckets.push(Object.freeze({
      side: 'zero',
      index: 0,
      lower: -histogram.zeroThreshold,
      upper: histogram.zeroThreshold,
      lowerInclusive: true,
      upperInclusive: true,
      count: histogram.zeroCount,
    }));
  }
  await sortCooperatively(buckets, compareHistogramBuckets, checkTimeout);
  return Object.freeze(buckets);
}
