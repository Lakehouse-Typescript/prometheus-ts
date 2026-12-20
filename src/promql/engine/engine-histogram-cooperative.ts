import { CUSTOM_BUCKET_SCHEMA, createPromQLNativeHistogramAsync, nativeHistogramBucketsAsync, reduceNativeHistogramBucketIndex, type NativeHistogram, type NativeHistogramBucket, type HistogramSpan } from '../../model/histogram.js';
import { sortCooperatively } from '../../util/sort.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { yieldPromQLHistogramWork, histogramCountAsNumber, createCompensatedMean, incrementCompensatedMean, incrementCompensatedSum, compensatedMeanValue, compensatedSumValue, type CompensatedSum, type CompensatedMean } from './engine-statistics.js';
import {
  customBucketIndex, intersectCustomBoundsCooperatively,
} from './engine-histogram-custom-bounds.js';
import { mergeHistogramResetHints } from './engine-histogram-reset-hints.js';
import {
  isInReconciledZeroBucket, reconcileZeroBucketsCooperatively,
} from './engine-histogram-zero-buckets.js';

export type NativeHistogramBucketSides = {
  negative: NativeHistogramBucket[];
  positive: NativeHistogramBucket[];
};

export async function nativeHistogramBucketSidesCooperatively(
  histogram: NativeHistogram,
  context: PromQLQueryContext,
): Promise<NativeHistogramBucketSides> {
  const buckets = await nativeHistogramBucketsAsync(histogram, context.checkTimeout);
  const negative: NativeHistogramBucket[] = [];
  const positive: NativeHistogramBucket[] = [];
  for (let index = 0; index < buckets.length; index += 1) {
    const bucket = buckets[index]!;
    if (bucket.side === 'negative') {negative.push(bucket);}
    else if (bucket.side === 'positive' || bucket.side === 'custom') {positive.push(bucket);}
    await yieldPromQLHistogramWork(context, index + 1);
  }
  await sortCooperatively(negative, (left, right) => left.index - right.index, context.checkTimeout);
  await sortCooperatively(positive, (left, right) => left.index - right.index, context.checkTimeout);
  return { negative, positive };
}

export async function bucketPopulationMapCooperatively(
  histogram: NativeHistogram,
  side: 'negative' | 'positive' | 'custom',
  schema: number,
  context: PromQLQueryContext,
  customBounds?: readonly number[],
  zeroThreshold = histogram.zeroThreshold,
): Promise<Map<number, number>> {
  const bucketSides = await nativeHistogramBucketSidesCooperatively(histogram, context);
  const buckets = side === 'negative' ? bucketSides.negative : bucketSides.positive;
  const divisor = 2 ** (histogram.schema - schema);
  const populations = new Map<number, number>();
  for (let index = 0; index < buckets.length; index += 1) {
    const bucket = buckets[index]!;
    if (isInReconciledZeroBucket(
      bucket, histogram.zeroThreshold, zeroThreshold,
    )) {
      await yieldPromQLHistogramWork(context, index + 1);
      continue;
    }
    let bucketIndex = bucket.index;
    if (schema !== CUSTOM_BUCKET_SCHEMA) {
      bucketIndex = reduceNativeHistogramBucketIndex(bucketIndex, divisor);
    } else if (customBounds !== undefined) {
      bucketIndex = customBucketIndex(
        histogram.customValues, bucketIndex, customBounds,
      );
    }
    populations.set(bucketIndex, (populations.get(bucketIndex) ?? 0) + histogramCountAsNumber(bucket.count));
    await yieldPromQLHistogramWork(context, index + 1);
  }
  return populations;
}

export async function collectHistogramIndicesCooperatively(
  maps: readonly Map<number, number>[],
  context: PromQLQueryContext,
): Promise<number[]> {
  const unique = new Set<number>();
  let processed = 0;
  for (const map of maps) {
    for (const index of map.keys()) {
      unique.add(index);
      processed += 1;
      await yieldPromQLHistogramWork(context, processed);
    }
  }
  const indices: number[] = [];
  for (const index of unique) {
    indices.push(index);
    processed += 1;
    await yieldPromQLHistogramWork(context, processed);
  }
  await sortCooperatively(indices, (left, right) => left - right, context.checkTimeout);
  return indices;
}

export async function bucketSpansCooperatively(
  indices: readonly number[],
  context: PromQLQueryContext,
): Promise<readonly HistogramSpan[]> {
  const spans: HistogramSpan[] = [];
  let processed = 0;
  let previousEnd = 0;
  for (let index = 0; index < indices.length;) {
    const start = indices[index]!;
    let end = start;
    index += 1;
    while (index < indices.length && indices[index] === end + 1) {
      end = indices[index]!;
      index += 1;
      processed += 1;
      await yieldPromQLHistogramWork(context, processed);
    }
    spans.push({
      offset: spans.length === 0 ? start : start - previousEnd,
      length: end - start + 1,
    });
    previousEnd = end + 1;
    processed += 1;
    await yieldPromQLHistogramWork(context, processed);
  }
  return spans;
}

export async function populationValuesCooperatively(
  indices: readonly number[],
  populations: ReadonlyMap<number, number>,
  context: PromQLQueryContext,
): Promise<number[]> {
  const values: number[] = [];
  for (let index = 0; index < indices.length; index += 1) {
    values.push(populations.get(indices[index]!) ?? 0);
    await yieldPromQLHistogramWork(context, index + 1);
  }
  return values;
}

export async function reconcileNativeHistogramsCooperatively(
  histograms: readonly NativeHistogram[],
  context: PromQLQueryContext,
): Promise<NativeHistogram[] | undefined> {
  const first = histograms[0];
  if (!first) {return undefined;}
  const custom = first.schema === CUSTOM_BUCKET_SCHEMA;
  let schema = first.schema;
  let customBounds = first.customValues;
  let processed = 0;
  let differentZeroBuckets = false;
  for (const histogram of histograms) {
    if ((histogram.schema === CUSTOM_BUCKET_SCHEMA) !== custom) {
      return undefined;
    }
    differentZeroBuckets ||= histogram.zeroThreshold !== first.zeroThreshold;
    if (custom && histogram !== first) {
      customBounds = await intersectCustomBoundsCooperatively(
        customBounds, histogram.customValues, context,
      );
    }
    await yieldPromQLHistogramWork(context, ++processed);
    if (!custom) {schema = Math.min(schema, histogram.schema);}
  }
  const zeroPlan = differentZeroBuckets
    ? await reconcileZeroBucketsCooperatively(histograms, context) : undefined;
  if (differentZeroBuckets && !zeroPlan) {return undefined;}
  const zeroThreshold = zeroPlan?.threshold ?? first.zeroThreshold;

  const bucketMaps: { negative: Map<number, number>; positive: Map<number, number> }[] = [];
  for (const histogram of histograms) {
    bucketMaps.push({
      negative: custom
        ? new Map<number, number>()
        : await bucketPopulationMapCooperatively(
          histogram, 'negative', schema, context, undefined, zeroThreshold,
        ),
      positive: await bucketPopulationMapCooperatively(
        histogram, custom ? 'custom' : 'positive', schema, context,
        custom ? customBounds : undefined,
        zeroThreshold,
      ),
    });
  }
  const negativeMaps: Map<number, number>[] = [];
  const positiveMaps: Map<number, number>[] = [];
  for (let index = 0; index < bucketMaps.length; index += 1) {
    negativeMaps.push(bucketMaps[index]!.negative);
    positiveMaps.push(bucketMaps[index]!.positive);
    await yieldPromQLHistogramWork(context, index + 1);
  }
  const negativeIndices = custom ? [] : await collectHistogramIndicesCooperatively(negativeMaps, context);
  const positiveIndices = await collectHistogramIndicesCooperatively(positiveMaps, context);
  const negativeSpans = custom ? [] : await bucketSpansCooperatively(negativeIndices, context);
  const positiveSpans = await bucketSpansCooperatively(positiveIndices, context);
  const compatible: NativeHistogram[] = [];
  for (let histogramIndex = 0; histogramIndex < histograms.length; histogramIndex += 1) {
    const histogram = histograms[histogramIndex]!;
    const populations = bucketMaps[histogramIndex]!;
    compatible.push(await createPromQLNativeHistogramAsync({
      representation: 'float',
      schema,
      count: histogramCountAsNumber(histogram.count),
      sum: histogram.sum,
      zeroCount: zeroPlan?.counts[histogramIndex]
        ?? histogramCountAsNumber(histogram.zeroCount),
      zeroThreshold,
      negativeSpans,
      positiveSpans,
      customValues: customBounds,
      counterResetHint: histogram.counterResetHint,
      negativeCounts: await populationValuesCooperatively(negativeIndices, populations.negative, context),
      positiveCounts: await populationValuesCooperatively(positiveIndices, populations.positive, context),
    }, context.checkTimeout));
  }
  return compatible;
}

export async function histogramPopulationsBySideCooperatively(
  histogram: NativeHistogram,
  context: PromQLQueryContext,
): Promise<{ negative: number[]; positive: number[] }> {
  const buckets = await nativeHistogramBucketSidesCooperatively(histogram, context);
  const populations = { negative: [] as number[], positive: [] as number[] };
  for (let index = 0; index < buckets.negative.length; index += 1) {
    populations.negative.push(histogramCountAsNumber(buckets.negative[index]!.count));
    await yieldPromQLHistogramWork(context, index + 1);
  }
  for (let index = 0; index < buckets.positive.length; index += 1) {
    populations.positive.push(histogramCountAsNumber(buckets.positive[index]!.count));
    await yieldPromQLHistogramWork(context, buckets.negative.length + index + 1);
  }
  return populations;
}

export async function combineNativeHistogramsCooperatively(
  histograms: readonly NativeHistogram[],
  average: boolean,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
  const compatible = await reconcileNativeHistogramsCooperatively(histograms, context);
  const first = compatible?.[0];
  if (!first || compatible.length !== histograms.length) {return undefined;}

  const custom = first.schema === CUSTOM_BUCKET_SCHEMA;
  const firstPopulations = await histogramPopulationsBySideCooperatively(first, context);
  const createAccumulator = (value: number): CompensatedSum | CompensatedMean => average
    ? createCompensatedMean(value)
    : { value: 0, correction: 0 };
  const negativeCounts: (CompensatedSum | CompensatedMean)[] = [];
  const positiveCounts: (CompensatedSum | CompensatedMean)[] = [];
  let processed = 0;
  if (!custom) {
    for (const population of firstPopulations.negative) {
      negativeCounts.push(createAccumulator(population));
      processed += 1;
      await yieldPromQLHistogramWork(context, processed);
    }
  }
  for (const population of firstPopulations.positive) {
    positiveCounts.push(createAccumulator(population));
    processed += 1;
    await yieldPromQLHistogramWork(context, processed);
  }

  const count = createAccumulator(histogramCountAsNumber(first.count));
  const sum = createAccumulator(first.sum);
  const zeroCount = createAccumulator(histogramCountAsNumber(first.zeroCount));
  const accumulate = (accumulator: CompensatedSum | CompensatedMean, value: number, sampleCount: number): void => {
    if ('incrementalMean' in accumulator) {incrementCompensatedMean(accumulator, value, sampleCount);}
    else {incrementCompensatedSum(accumulator, value);}
  };
  const resolve = (accumulator: CompensatedSum | CompensatedMean): number => 'incrementalMean' in accumulator
    ? compensatedMeanValue(accumulator, compatible.length)
    : compensatedSumValue(accumulator);

  for (let histogramIndex = average ? 1 : 0; histogramIndex < compatible.length; histogramIndex += 1) {
    const histogram = compatible[histogramIndex]!;
    const populations = histogramIndex === 0
      ? firstPopulations
      : await histogramPopulationsBySideCooperatively(histogram, context);
    const sampleCount = histogramIndex + 1;
    accumulate(count, histogramCountAsNumber(histogram.count), sampleCount);
    accumulate(sum, histogram.sum, sampleCount);
    accumulate(zeroCount, histogramCountAsNumber(histogram.zeroCount), sampleCount);
    if (!custom) {
      for (let index = 0; index < populations.negative.length; index += 1) {
        accumulate(negativeCounts[index]!, populations.negative[index]!, sampleCount);
        processed += 1;
        await yieldPromQLHistogramWork(context, processed);
      }
    }
    for (let index = 0; index < populations.positive.length; index += 1) {
      accumulate(positiveCounts[index]!, populations.positive[index]!, sampleCount);
      processed += 1;
      await yieldPromQLHistogramWork(context, processed);
    }
    await yieldPromQLHistogramWork(context, histogramIndex + 1);
  }

  let counterResetHint = first.counterResetHint;
  for (let index = 0; index < compatible.length; index += 1) {
    counterResetHint = mergeHistogramResetHints(
      counterResetHint, compatible[index]!.counterResetHint,
    );
    await yieldPromQLHistogramWork(context, index + 1);
  }
  const negativeValues: number[] = [];
  const positiveValues: number[] = [];
  for (let index = 0; index < negativeCounts.length; index += 1) {
    negativeValues.push(resolve(negativeCounts[index]!));
    await yieldPromQLHistogramWork(context, index + 1);
  }
  for (let index = 0; index < positiveCounts.length; index += 1) {
    positiveValues.push(resolve(positiveCounts[index]!));
    await yieldPromQLHistogramWork(context, negativeCounts.length + index + 1);
  }
  return createPromQLNativeHistogramAsync({
    representation: 'float',
    schema: first.schema,
    count: resolve(count),
    sum: resolve(sum),
    zeroCount: resolve(zeroCount),
    zeroThreshold: first.zeroThreshold,
    negativeSpans: first.negativeSpans,
    positiveSpans: first.positiveSpans,
    customValues: first.customValues,
    counterResetHint,
    negativeCounts: negativeValues,
    positiveCounts: positiveValues,
  }, context.checkTimeout);
}
