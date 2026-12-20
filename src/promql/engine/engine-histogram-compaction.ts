import {
  createPromQLNativeHistogram, createPromQLNativeHistogramAsync,
  nativeHistogramBuckets, type NativeHistogram, type NativeHistogramBucket,
} from '../../model/histogram.js';
import {
  nativeHistogramBucketSidesCooperatively,
} from './engine-histogram-cooperative.js';
import {
  histogramCountAsNumber, yieldPromQLHistogramWork,
} from './engine-statistics.js';
import type { PromQLQueryContext } from './engine-query-cost.js';

type CompactSide = {
  spans: { offset: number; length: number }[];
  counts: number[];
  nextIndex: number | undefined;
};

function compactSide(): CompactSide {
  return { spans: [], counts: [], nextIndex: undefined };
}

function appendBucket(side: CompactSide, bucket: NativeHistogramBucket): void {
  const count = histogramCountAsNumber(bucket.count);
  if (count === 0) {return;}
  const previous = side.spans.at(-1);
  if (previous && bucket.index === side.nextIndex) {previous.length += 1;}
  else {
    side.spans.push({
      offset: side.nextIndex === undefined
        ? bucket.index : bucket.index - side.nextIndex,
      length: 1,
    });
  }
  side.nextIndex = bucket.index + 1;
  side.counts.push(count);
}

function compactInput(
  histogram: NativeHistogram, negative: CompactSide, positive: CompactSide,
) {
  return {
    representation: 'float' as const, schema: histogram.schema,
    count: histogramCountAsNumber(histogram.count), sum: histogram.sum,
    zeroCount: histogramCountAsNumber(histogram.zeroCount),
    zeroThreshold: histogram.zeroThreshold,
    customValues: histogram.customValues,
    counterResetHint: histogram.counterResetHint,
    negativeSpans: negative.spans, negativeCounts: negative.counts,
    positiveSpans: positive.spans, positiveCounts: positive.counts,
  };
}

export function compactNativeHistogram(
  histogram: NativeHistogram,
): NativeHistogram {
  const negative = compactSide();
  const positive = compactSide();
  const buckets = [...nativeHistogramBuckets(histogram)]
    .sort((left, right) => left.index - right.index);
  for (const bucket of buckets) {
    if (bucket.side === 'negative') {appendBucket(negative, bucket);}
    else if (bucket.side !== 'zero') {appendBucket(positive, bucket);}
  }
  return createPromQLNativeHistogram(
    compactInput(histogram, negative, positive),
  );
}

export async function compactNativeHistogramCooperatively(
  histogram: NativeHistogram, context: PromQLQueryContext,
): Promise<NativeHistogram> {
  const buckets = await nativeHistogramBucketSidesCooperatively(
    histogram, context,
  );
  const negative = compactSide();
  const positive = compactSide();
  let processed = 0;
  for (const bucket of buckets.negative) {
    appendBucket(negative, bucket);
    await yieldPromQLHistogramWork(context, ++processed);
  }
  for (const bucket of buckets.positive) {
    appendBucket(positive, bucket);
    await yieldPromQLHistogramWork(context, ++processed);
  }
  return createPromQLNativeHistogramAsync(
    compactInput(histogram, negative, positive), context.checkTimeout,
  );
}
