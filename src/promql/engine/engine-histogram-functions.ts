import { nativeHistogramBuckets, nativeHistogramBucketsAsync, type NativeHistogram, type NativeHistogramBucket } from '../../model/histogram.js';
import { histogramCountAsNumber, yieldPromQLHistogramWork } from './engine-statistics.js';
import { type PromQLQueryContext } from './engine-query-cost.js';

type QuantileSelection = Readonly<{
  bucket: NativeHistogramBucket | undefined;
  fraction: number;
  accumulated: number;
  rank: number;
}>;

function invalidHistogramQuantile(
  q: number,
  count: NativeHistogram['count'],
): Readonly<{ value: number; nanObservationEffect?: 'skewed' | 'above' }> | undefined {
  if (q < 0) {return { value: -Infinity };}
  if (q > 1) {return { value: Infinity };}
  if (Number.isNaN(q) || count === 0 || count === 0n) {return { value: Number.NaN };}
  return undefined;
}

function findQuantileBucket(buckets: readonly NativeHistogramBucket[], rank: number, forward: boolean): QuantileSelection {
  let accumulated = 0;
  let bucket: NativeHistogramBucket | undefined;
  let fraction = Number.NaN;
  const start = forward ? 0 : buckets.length - 1;
  const end = forward ? buckets.length : -1;
  const increment = forward ? 1 : -1;
  for (let index = start; index !== end; index += increment) {
    const candidate = buckets[index]!;
    const count = histogramCountAsNumber(candidate.count);
    if (count <= 0) {continue;}
    const previous = accumulated;
    accumulated += count;
    if (accumulated >= rank) {
      bucket = candidate;
      fraction = forward ? (rank - previous) / count : (accumulated - rank) / count;
      break;
    }
  }
  return { bucket, fraction, accumulated, rank };
}

async function findQuantileBucketCooperatively(
  buckets: readonly NativeHistogramBucket[],
  rank: number,
  forward: boolean,
  context: PromQLQueryContext,
): Promise<QuantileSelection> {
  let accumulated = 0;
  let bucket: NativeHistogramBucket | undefined;
  let fraction = Number.NaN;
  const start = forward ? 0 : buckets.length - 1;
  const end = forward ? buckets.length : -1;
  const increment = forward ? 1 : -1;
  for (let index = start; index !== end; index += increment) {
    const candidate = buckets[index]!;
    const count = histogramCountAsNumber(candidate.count);
    if (count > 0) {
      const previous = accumulated;
      accumulated += count;
      if (accumulated >= rank) {
        bucket = candidate;
        fraction = forward ? (rank - previous) / count : (accumulated - rank) / count;
        break;
      }
    }
    await yieldPromQLHistogramWork(context, forward ? index + 1 : buckets.length - index);
  }
  return { bucket, fraction, accumulated, rank };
}

function finishHistogramQuantile(
  histogram: NativeHistogram,
  buckets: readonly NativeHistogramBucket[],
  bucketCount: number,
  selection: QuantileSelection,
  hasNaNObservations: boolean,
): Readonly<{ value: number; nanObservationEffect?: 'skewed' | 'above' }> {
  if (!selection.bucket) {
    if (hasNaNObservations && (bucketCount === 0 || selection.accumulated < selection.rank)) {
      return { value: Number.NaN, nanObservationEffect: 'above' };
    }
    return { value: buckets.at(-1)?.upper ?? Number.NaN };
  }
  const adjusted = histogramQuantileBounds(histogram, selection.bucket);
  if ('value' in adjusted) {
    return { value: adjusted.value, ...(hasNaNObservations ? { nanObservationEffect: 'skewed' } : {}) };
  }
  const fraction = Math.max(0, Math.min(1, selection.fraction));
  const value = selection.bucket.side === 'custom' || selection.bucket.side === 'zero'
    ? adjusted.lower + (adjusted.upper - adjusted.lower) * fraction
    : exponentialQuantileValue(adjusted.lower, adjusted.upper, fraction);
  return { value, ...(hasNaNObservations ? { nanObservationEffect: 'skewed' } : {}) };
}

function histogramQuantileBounds(
  histogram: NativeHistogram,
  bucket: NativeHistogramBucket,
): Readonly<{ lower: number; upper: number } | { value: number }> {
  let lower = bucket.lower;
  let upper = bucket.upper;
  if (bucket.side === 'zero') {
    const hasNegative = histogram.representation === 'integer'
      ? histogram.negativeDeltas.length > 0
      : histogram.negativeCounts.length > 0;
    const hasPositive = histogram.representation === 'integer'
      ? histogram.positiveDeltas.length > 0
      : histogram.positiveCounts.length > 0;
    if (!hasNegative && hasPositive) {lower = 0;}
    else if (!hasPositive && hasNegative) {upper = 0;}
  } else if (bucket.side === 'custom') {
    if (lower === -Infinity) {
      if (upper <= 0) {return { value: upper };}
      lower = 0;
    } else if (upper === Infinity) {
      return { value: lower };
    }
  }
  return { lower, upper };
}

function exponentialQuantileValue(lower: number, upper: number, fraction: number): number {
  const logLower = Math.log2(Math.abs(lower));
  const logUpper = Math.log2(Math.abs(upper));
  if (lower > 0) {return 2 ** (logLower + (logUpper - logLower) * fraction);}
  return -(2 ** (logUpper + (logLower - logUpper) * (1 - fraction)));
}

export function nativeHistogramQuantile(
  q: number,
  histogram: NativeHistogram,
): Readonly<{ value: number; nanObservationEffect?: 'skewed' | 'above' }> {
  const invalid = invalidHistogramQuantile(q, histogram.count);
  if (invalid) {return invalid;}
  const buckets = nativeHistogramBuckets(histogram);
  const totalCount = histogramCountAsNumber(histogram.count);
  const bucketCount = buckets.reduce((sum, bucket) => sum + histogramCountAsNumber(bucket.count), 0);
  const hasNaNObservations = Number.isNaN(histogram.sum) && bucketCount < totalCount;
  const forward = Number.isNaN(histogram.sum) || q < 0.5;
  const rank = forward ? q * totalCount : (1 - q) * totalCount;
  const selection = findQuantileBucket(buckets, rank, forward);
  return finishHistogramQuantile(histogram, buckets, bucketCount, selection, hasNaNObservations);
}

export async function nativeHistogramQuantileCooperatively(
  q: number,
  histogram: NativeHistogram,
  context: PromQLQueryContext,
): Promise<Readonly<{ value: number; nanObservationEffect?: 'skewed' | 'above' }>> {
  const invalid = invalidHistogramQuantile(q, histogram.count);
  if (invalid) {return invalid;}
  const buckets = await nativeHistogramBucketsAsync(histogram, context.checkTimeout);
  const totalCount = histogramCountAsNumber(histogram.count);
  let bucketCount = 0;
  for (let index = 0; index < buckets.length; index += 1) {
    bucketCount += histogramCountAsNumber(buckets[index]!.count);
    await yieldPromQLHistogramWork(context, index + 1);
  }
  const hasNaNObservations = Number.isNaN(histogram.sum) && bucketCount < totalCount;
  const forward = Number.isNaN(histogram.sum) || q < 0.5;
  const rank = forward ? q * totalCount : (1 - q) * totalCount;
  const selection = await findQuantileBucketCooperatively(buckets, rank, forward, context);
  return finishHistogramQuantile(histogram, buckets, bucketCount, selection, hasNaNObservations);
}

type HistogramFractionBucket = NativeHistogramBucket & { count: number };
type HistogramFractionRanks = { lowerRank: number | undefined; upperRank: number | undefined };

function fractionBucketBounds(
  histogram: NativeHistogram,
  bucket: HistogramFractionBucket,
): Readonly<{ lower: number; upper: number }> {
  let lower = bucket.lower;
  let upper = bucket.upper;
  if (bucket.side === 'zero') {
    const hasNegative = histogram.representation === 'integer'
      ? histogram.negativeDeltas.length > 0
      : histogram.negativeCounts.length > 0;
    const hasPositive = histogram.representation === 'integer'
      ? histogram.positiveDeltas.length > 0
      : histogram.positiveCounts.length > 0;
    if (!hasNegative && hasPositive) {lower = 0;}
    else if (!hasPositive && hasNegative) {upper = 0;}
  } else if (bucket.side === 'custom' && lower === -Infinity && upper > 0) {
    lower = 0;
  }
  return { lower, upper };
}

function cumulativeHistogramFractionRank(
  value: number,
  lower: number,
  upper: number,
  side: NativeHistogramBucket['side'],
  count: number,
  rank: number,
): number {
  if (lower === -Infinity) {return count;}
  let fraction: number;
  if (side === 'custom' || side === 'zero' || (lower <= 0 && upper >= 0)) {
    fraction = (value - lower) / (upper - lower);
  } else if (lower > 0) {
    fraction = (Math.log2(value) - Math.log2(lower)) / (Math.log2(upper) - Math.log2(lower));
  } else {
    fraction = (Math.log2(Math.abs(lower)) - Math.log2(Math.abs(value)))
      / (Math.log2(Math.abs(lower)) - Math.log2(Math.abs(upper)));
  }
  return rank + count * fraction;
}

function updateHistogramFractionRanks(
  ranks: HistogramFractionRanks,
  bucket: HistogramFractionBucket,
  bounds: Readonly<{ lower: number; upper: number }>,
  lower: number,
  upper: number,
  rank: number,
): void {
  if (ranks.lowerRank === undefined && bounds.lower >= lower) {ranks.lowerRank = rank;}
  if (ranks.upperRank === undefined && bounds.lower >= upper) {ranks.upperRank = rank;}
  if (ranks.lowerRank === undefined && bounds.lower < lower && bounds.upper > lower) {
    ranks.lowerRank = cumulativeHistogramFractionRank(lower, bounds.lower, bounds.upper, bucket.side, bucket.count, rank);
  }
  if (ranks.upperRank === undefined && bounds.lower < upper && bounds.upper > upper) {
    ranks.upperRank = cumulativeHistogramFractionRank(upper, bounds.lower, bounds.upper, bucket.side, bucket.count, rank);
  }
}

function findHistogramFractionRanks(
  histogram: NativeHistogram,
  buckets: readonly HistogramFractionBucket[],
  lower: number,
  upper: number,
): HistogramFractionRanks {
  const ranks: HistogramFractionRanks = { lowerRank: undefined, upperRank: undefined };
  let rank = 0;
  for (const bucket of buckets) {
    const bounds = fractionBucketBounds(histogram, bucket);
    updateHistogramFractionRanks(ranks, bucket, bounds, lower, upper, rank);
    if (ranks.lowerRank !== undefined && ranks.upperRank !== undefined) {break;}
    rank += bucket.count;
  }
  return ranks;
}

async function findHistogramFractionRanksCooperatively(
  histogram: NativeHistogram,
  buckets: readonly HistogramFractionBucket[],
  lower: number,
  upper: number,
  context: PromQLQueryContext,
): Promise<HistogramFractionRanks> {
  const ranks: HistogramFractionRanks = { lowerRank: undefined, upperRank: undefined };
  let rank = 0;
  for (let index = 0; index < buckets.length; index += 1) {
    const bucket = buckets[index]!;
    const bounds = fractionBucketBounds(histogram, bucket);
    updateHistogramFractionRanks(ranks, bucket, bounds, lower, upper, rank);
    if (ranks.lowerRank !== undefined && ranks.upperRank !== undefined) {break;}
    rank += bucket.count;
    await yieldPromQLHistogramWork(context, index + 1);
  }
  return ranks;
}

export function nativeHistogramFraction(
  lower: number,
  upper: number,
  histogram: NativeHistogram,
): Readonly<{ value: number; hasNaNObservations: boolean }> {
  if (histogram.count === 0 || histogram.count === 0n || Number.isNaN(lower) || Number.isNaN(upper)) {
    return { value: Number.NaN, hasNaNObservations: false };
  }
  if (lower >= upper) {return { value: 0, hasNaNObservations: false };}
  const buckets = nativeHistogramBuckets(histogram).map((bucket) => ({
    ...bucket,
    count: histogramCountAsNumber(bucket.count),
  }));
  const histogramCount = histogramCountAsNumber(histogram.count);
  const nonNaNCount = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  const hasNaNObservations = Number.isNaN(histogram.sum) && nonNaNCount < histogramCount;
  const { lowerRank, upperRank } = findHistogramFractionRanks(histogram, buckets, lower, upper);
  const bucketCount = hasNaNObservations ? nonNaNCount : histogramCount;
  const boundedLowerRank = Math.min(lowerRank ?? bucketCount, bucketCount);
  const boundedUpperRank = Math.min(upperRank ?? bucketCount, bucketCount);
  return {
    value: (boundedUpperRank - boundedLowerRank) / histogramCount,
    hasNaNObservations,
  };
}

export async function nativeHistogramFractionCooperatively(
  lower: number,
  upper: number,
  histogram: NativeHistogram,
  context: PromQLQueryContext,
): Promise<Readonly<{ value: number; hasNaNObservations: boolean }>> {
  if (histogram.count === 0 || histogram.count === 0n || Number.isNaN(lower) || Number.isNaN(upper)) {
    return { value: Number.NaN, hasNaNObservations: false };
  }
  if (lower >= upper) {return { value: 0, hasNaNObservations: false };}
  const nativeBuckets = await nativeHistogramBucketsAsync(histogram, context.checkTimeout);
  const buckets: (NativeHistogramBucket & { count: number })[] = [];
  let nonNaNCount = 0;
  for (let index = 0; index < nativeBuckets.length; index += 1) {
    const bucket = nativeBuckets[index]!;
    const count = histogramCountAsNumber(bucket.count);
    buckets.push({ ...bucket, count });
    nonNaNCount += count;
    await yieldPromQLHistogramWork(context, index + 1);
  }
  const histogramCount = histogramCountAsNumber(histogram.count);
  const hasNaNObservations = Number.isNaN(histogram.sum) && nonNaNCount < histogramCount;
  const { lowerRank, upperRank } = await findHistogramFractionRanksCooperatively(histogram, buckets, lower, upper, context);
  const bucketCount = hasNaNObservations ? nonNaNCount : histogramCount;
  const boundedLowerRank = Math.min(lowerRank ?? bucketCount, bucketCount);
  const boundedUpperRank = Math.min(upperRank ?? bucketCount, bucketCount);
  return {
    value: (boundedUpperRank - boundedLowerRank) / histogramCount,
    hasNaNObservations,
  };
}

export function classicHistogramFraction(
  lower: number,
  upper: number,
  bucketsInput: readonly { upperBound: number; count: number }[],
): number {
  if (Number.isNaN(lower) || Number.isNaN(upper)) {return Number.NaN;}
  const sorted = [...bucketsInput].sort((left, right) => left.upperBound - right.upperBound);
  const buckets: { upperBound: number; count: number }[] = [];
  for (const bucket of sorted) {
    const previous = buckets.at(-1);
    if (previous?.upperBound === bucket.upperBound) {previous.count += bucket.count;}
    else {buckets.push({ ...bucket });}
  }
  if (buckets.length === 0 || buckets.at(-1)?.upperBound !== Infinity) {return Number.NaN;}
  const total = buckets.at(-1)!.count;
  if (total === 0 || Number.isNaN(total)) {return Number.NaN;}
  if (lower >= upper) {return 0;}

  const cumulativeAt = (value: number): number => {
    if (value === -Infinity) {return 0;}
    if (value === Infinity) {return total;}
    const bucketIndex = buckets.findIndex((bucket) => value <= bucket.upperBound);
    const bucket = buckets[bucketIndex]!;
    const previous = buckets[bucketIndex - 1];
    if (!previous) {
      if (bucket.upperBound <= 0) {return bucket.count;}
      const fraction = value / bucket.upperBound;
      return bucket.count * fraction;
    }
    if (bucket.upperBound === Infinity) {return previous.count;}
    const fraction = (value - previous.upperBound) / (bucket.upperBound - previous.upperBound);
    return previous.count + (bucket.count - previous.count) * fraction;
  };

  return (cumulativeAt(upper) - cumulativeAt(lower)) / total;
}

export function nativeHistogramStdvar(histogram: NativeHistogram): number {
  const buckets = nativeHistogramBuckets(histogram);
  const count = histogramCountAsNumber(histogram.count);
  const average = histogram.sum / count;
  let variance = 0;
  let correction = 0;

  for (const bucket of buckets) {
    const population = histogramCountAsNumber(bucket.count);
    if (population === 0) {continue;}
    let center: number;
    if (bucket.side === 'custom') {center = (bucket.upper + bucket.lower) / 2;}
    else if (bucket.side === 'zero') {center = 0;}
    else {
      center = Math.sqrt(bucket.upper * bucket.lower);
      if (bucket.upper < 0) {center = -center;}
    }
    const term = population * (center - average) ** 2;
    const adjusted = term - correction;
    const next = variance + adjusted;
    correction = (next - variance) - adjusted;
    variance = next;
  }

  return (variance + correction) / count;
}

export async function nativeHistogramStdvarCooperatively(
  histogram: NativeHistogram,
  context: PromQLQueryContext,
): Promise<number> {
  const buckets = await nativeHistogramBucketsAsync(histogram, context.checkTimeout);
  const count = histogramCountAsNumber(histogram.count);
  const average = histogram.sum / count;
  let variance = 0;
  let correction = 0;

  for (let index = 0; index < buckets.length; index += 1) {
    const bucket = buckets[index]!;
    const population = histogramCountAsNumber(bucket.count);
    if (population !== 0) {
      let center: number;
      if (bucket.side === 'custom') {center = (bucket.upper + bucket.lower) / 2;}
      else if (bucket.side === 'zero') {center = 0;}
      else {
        center = Math.sqrt(bucket.upper * bucket.lower);
        if (bucket.upper < 0) {center = -center;}
      }
      const term = population * (center - average) ** 2;
      const adjusted = term - correction;
      const next = variance + adjusted;
      correction = (next - variance) - adjusted;
      variance = next;
    }
    await yieldPromQLHistogramWork(context, index + 1);
  }

  return (variance + correction) / count;
}
