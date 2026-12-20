import {
  nativeHistogramBuckets, nativeHistogramBucketsAsync,
  type NativeHistogram, type NativeHistogramBucket,
} from '../../model/histogram.js';
import type { PromQLQueryContext } from './engine-query-cost.js';
import {
  compensatedSumValue, histogramCountAsNumber, incrementCompensatedSum,
  yieldPromQLHistogramWork,
} from './engine-statistics.js';

type ZeroBucketPlan = Readonly<{
  threshold: number; counts: readonly number[];
}>;

function absoluteBounds(
  bucket: NativeHistogramBucket,
): readonly [number, number] {
  return bucket.side === 'negative'
    ? [-bucket.upper, -bucket.lower] : [bucket.lower, bucket.upper];
}

export function isInReconciledZeroBucket(
  bucket: NativeHistogramBucket, original: number, threshold: number,
): boolean {
  if (threshold <= original
    || bucket.side === 'zero' || bucket.side === 'custom') {
    return false;
  }
  const [lower] = absoluteBounds(bucket);
  return Math.max(lower, original) < threshold;
}

function* zeroBucketPlanSteps(
  histograms: readonly NativeHistogram[],
  buckets: readonly (readonly NativeHistogramBucket[])[],
): Generator<void, ZeroBucketPlan | undefined> {
  let threshold = 0;
  let work = 0;
  for (const histogram of histograms) {
    threshold = Math.max(threshold, histogram.zeroThreshold);
    if (++work % 1_024 === 0) {yield;}
  }
  let previous: number;
  do {
    previous = threshold;
    for (let index = 0; index < histograms.length; index += 1) {
      const original = histograms[index]!.zeroThreshold;
      if (original >= threshold) {continue;}
      for (const bucket of buckets[index]!) {
        if (++work % 1_024 === 0) {yield;}
        if (!isInReconciledZeroBucket(bucket, original, threshold)
          || histogramCountAsNumber(bucket.count) === 0) {continue;}
        const [, upper] = absoluteBounds(bucket);
        if (upper > threshold) {threshold = upper;}
      }
    }
    if (!Number.isFinite(threshold)) {return undefined;}
  } while (threshold !== previous);

  const counts: number[] = [];
  for (let index = 0; index < histograms.length; index += 1) {
    const histogram = histograms[index]!;
    const sum = {
      value: histogramCountAsNumber(histogram.zeroCount), correction: 0,
    };
    for (const bucket of buckets[index]!) {
      if (++work % 1_024 === 0) {yield;}
      if (isInReconciledZeroBucket(
        bucket, histogram.zeroThreshold, threshold,
      )) {
        incrementCompensatedSum(sum, histogramCountAsNumber(bucket.count));
      }
    }
    counts.push(compensatedSumValue(sum));
  }
  return { threshold, counts };
}

export function reconcileZeroBuckets(
  histograms: readonly NativeHistogram[],
): ZeroBucketPlan | undefined {
  const steps = zeroBucketPlanSteps(
    histograms, histograms.map(nativeHistogramBuckets),
  );
  let step = steps.next();
  while (!step.done) {step = steps.next();}
  return step.value;
}

export async function reconcileZeroBucketsCooperatively(
  histograms: readonly NativeHistogram[], context: PromQLQueryContext,
): Promise<ZeroBucketPlan | undefined> {
  const buckets: (readonly NativeHistogramBucket[])[] = [];
  for (const histogram of histograms) {
    buckets.push(await nativeHistogramBucketsAsync(
      histogram, context.checkTimeout,
    ));
  }
  const steps = zeroBucketPlanSteps(histograms, buckets);
  let step = steps.next();
  let work = 0;
  while (!step.done) {
    await yieldPromQLHistogramWork(context, ++work * 1_024);
    step = steps.next();
  }
  return step.value;
}
