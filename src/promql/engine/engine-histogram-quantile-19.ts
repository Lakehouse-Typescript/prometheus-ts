import type { PromQLValue, PromQLVector, PromQLVectorSample } from '../ast.js';
import { getLabel, labelsFingerprint, normalizeLabels, replaceLabel, validateLabelName, type Label } from '../../model/index.js';
import { isNativeHistogramSample, type FloatSample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sortCooperatively } from '../../util/sort.js';
import { replacePrometheusRegex } from '../../util/prometheus-regex.js';
import { annotateInvalidQuantile, queryMetricDescription, addQueryAnnotation, type PromQLQueryContext } from './engine-query-cost.js';
import { asScalar, asVector, removeMetricName, parseHistogramBucketBound, asString, vector, type FloatPromQLVector } from './engine-label-matching.js';
import { nativeHistogramQuantile, nativeHistogramQuantileCooperatively } from './engine-histogram-functions.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import { extrapolationFactor } from './engine-histogram-interpolation.js';
import { vectorSampleWithLabels } from './engine-function-helpers.js';
type ClassicHistogramBucketMetadata = Readonly<{
  upperBound: number;
  groupingKey: string;
  labels: readonly Label[];
  metricName?: string;
}>;

type HistogramBucket = { upperBound: number; count: number };
type ClassicHistogramGroup = {
  labels: readonly Label[];
  metricName?: string;
  buckets: HistogramBucket[];
};
type HistogramProgress = { processed: number };

const classicHistogramBucketMetadataCache = new WeakMap<readonly Label[], Map<number, ClassicHistogramBucketMetadata | null>>();

async function collectCooperativeHistogramSamples(
  quantile: number,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  dropTypeAndUnitLabels: boolean,
): Promise<{ groups: Map<string, ClassicHistogramGroup>; nativeResults: FloatSample[]; progress: HistogramProgress }> {
  const groups = new Map<string, ClassicHistogramGroup>();
  const nativeResults: FloatSample[] = [];
  const progress = { processed: 0 };
  for (const sample of samples) {
    if (isNativeHistogramSample(sample)) {
      await appendNativeQuantileSample(quantile, sample, timestamp, context, delayedNameRemoval, dropTypeAndUnitLabels, nativeResults);
    } else {
      addClassicHistogramBucket(groups, sample, delayedNameRemoval, dropTypeAndUnitLabels);
    }
    await cooperativeHistogramCheckpoint(progress, context);
  }
  return { groups, nativeResults, progress };
}

async function appendNativeQuantileSample(
  quantile: number,
  sample: Extract<PromQLVectorSample, { kind: 'histogram' }>,
  timestamp: number,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  dropTypeAndUnitLabels: boolean,
  results: FloatSample[],
): Promise<void> {
  const quantileResult = await nativeHistogramQuantileCooperatively(quantile, sample.histogram, context);
  if (quantileResult.nanObservationEffect !== undefined) {
    const metric = queryMetricDescription(sample.labels);
    addQueryAnnotation(context, 'info', quantileResult.nanObservationEffect === 'skewed'
      ? `PromQL histogram_quantile may be skewed high for ${metric} because NaN observations are treated as positive infinity.`
      : `PromQL histogram_quantile returned NaN for ${metric} because the requested quantile falls above all non-NaN observations.`);
  }
  results.push(withDropMetricNameMarker({
    labels: delayedNameRemoval ? sample.labels : removeMetricName(sample.labels, dropTypeAndUnitLabels),
    timestamp,
    value: quantileResult.value,
  }, delayedNameRemoval || hasDropMetricNameMarker(sample)));
}

function addClassicHistogramBucket(
  groups: Map<string, ClassicHistogramGroup>,
  sample: FloatSample,
  delayedNameRemoval: boolean,
  dropTypeAndUnitLabels: boolean,
): void {
  const metadata = classicHistogramBucketMetadata(sample.labels, delayedNameRemoval, dropTypeAndUnitLabels);
  if (!metadata) {return;}
  const group = groups.get(metadata.groupingKey) ?? {
    labels: metadata.labels,
    buckets: [],
    ...(metadata.metricName === undefined ? {} : { metricName: metadata.metricName }),
  };
  group.buckets.push({ upperBound: metadata.upperBound, count: sample.value });
  groups.set(metadata.groupingKey, group);
}

async function evaluateClassicHistogramGroupCooperatively(
  quantile: number,
  group: ClassicHistogramGroup,
  timestamp: number,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  progress: HistogramProgress,
): Promise<FloatSample> {
  const sortedBuckets = [...group.buckets];
  await sortCooperatively(sortedBuckets, (left, right) => {
    const comparison = left.upperBound - right.upperBound;
    return Number.isNaN(comparison) ? 0 : comparison;
  }, context.checkTimeout);
  const buckets = await mergeHistogramBucketsCooperatively(sortedBuckets, context, progress);
  const value = await classicHistogramQuantileValue(quantile, group, buckets, context, progress);
  return withDropMetricNameMarker({ labels: group.labels, timestamp, value }, delayedNameRemoval);
}

async function mergeHistogramBucketsCooperatively(
  sortedBuckets: readonly HistogramBucket[],
  context: PromQLQueryContext,
  progress: HistogramProgress,
): Promise<HistogramBucket[]> {
  const buckets: HistogramBucket[] = [];
  for (const bucket of sortedBuckets) {
    const previous = buckets.at(-1);
    if (previous?.upperBound === bucket.upperBound) {previous.count += bucket.count;}
    else {buckets.push({ ...bucket });}
    await cooperativeHistogramCheckpoint(progress, context);
  }
  return buckets;
}

async function classicHistogramQuantileValue(
  quantile: number,
  group: ClassicHistogramGroup,
  buckets: HistogramBucket[],
  context: PromQLQueryContext,
  progress: HistogramProgress,
): Promise<number> {
  if (quantile < 0) {return -Infinity;}
  if (quantile > 1) {return Infinity;}
  if (Number.isNaN(quantile) || buckets.length < 2 || buckets.at(-1)?.upperBound !== Infinity) {return Number.NaN;}
  const forcedMonotonicity = await enforceMonotonicBucketCounts(buckets, context, progress);
  if (forcedMonotonicity) {
    const metric = group.metricName === undefined ? 'a classic histogram' : `metric ${JSON.stringify(group.metricName)}`;
    addQueryAnnotation(context, 'info', `PromQL histogram_quantile adjusted non-monotonic bucket counts for ${metric}.`);
  }
  const totalCount = buckets.at(-1)!.count;
  if (totalCount <= 0) {return Number.NaN;}
  const rank = quantile * totalCount;
  const bucketIndex = await findHistogramBucket(buckets, rank, context, progress);
  return bucketIndex < 0 ? Number.NaN : interpolateHistogramQuantile(buckets, bucketIndex, rank);
}

async function enforceMonotonicBucketCounts(
  buckets: HistogramBucket[],
  context: PromQLQueryContext,
  progress: HistogramProgress,
): Promise<boolean> {
  let previousCount = buckets[0]!.count;
  let forcedMonotonicity = false;
  for (let index = 1; index < buckets.length; index += 1) {
    const current = buckets[index]!;
    if (current.count !== previousCount) {
      const difference = Math.abs(previousCount - current.count);
      const tolerance = 1e-12 * Math.max(Math.abs(previousCount), Math.abs(current.count));
      if (difference <= tolerance) {current.count = previousCount;}
      else if (current.count < previousCount) {
        current.count = previousCount;
        forcedMonotonicity = true;
      } else {previousCount = current.count;}
    }
    await cooperativeHistogramCheckpoint(progress, context);
  }
  return forcedMonotonicity;
}

async function findHistogramBucket(
  buckets: readonly HistogramBucket[],
  rank: number,
  context: PromQLQueryContext,
  progress: HistogramProgress,
): Promise<number> {
  for (let index = 0; index < buckets.length; index += 1) {
    if (buckets[index]!.count >= rank) {return index;}
    await cooperativeHistogramCheckpoint(progress, context);
  }
  return -1;
}

function interpolateHistogramQuantile(buckets: readonly HistogramBucket[], bucketIndex: number, rank: number): number {
  const upper = buckets[bucketIndex]!;
  const lower = buckets[bucketIndex - 1]!;
  if (upper.upperBound === Infinity) {return lower.upperBound;}
  if (bucketIndex === 0) {return upper.upperBound > 0 ? upper.upperBound * (rank / upper.count) : upper.upperBound;}
  const countInBucket = upper.count - lower.count;
  return lower.upperBound + (upper.upperBound - lower.upperBound) * ((rank - lower.count) / countInBucket);
}

async function cooperativeHistogramCheckpoint(progress: HistogramProgress, context: PromQLQueryContext): Promise<void> {
  progress.processed += 1;
  if (progress.processed % 1_024 === 0) {
    context.checkTimeout();
    await yieldToEventLoop();
    context.checkTimeout();
  }
}

function classicHistogramBucketMetadata(
  sourceLabels: readonly Label[],
  delayedNameRemoval: boolean,
  dropTypeAndUnitLabels: boolean,
): ClassicHistogramBucketMetadata | undefined {
  const cacheable = Object.isFrozen(sourceLabels) && sourceLabels.every(Object.isFrozen);
  const cacheKey = Number(delayedNameRemoval) | (Number(dropTypeAndUnitLabels) << 1);
  const cached = cacheable ? classicHistogramBucketMetadataCache.get(sourceLabels) : undefined;
  if (cached?.has(cacheKey)) {return cached.get(cacheKey) ?? undefined;}

  const boundText = getLabel(sourceLabels, 'le');
  const upperBound = boundText === undefined ? Number.NaN : parseHistogramBucketBound(boundText);
  if (Number.isNaN(upperBound)) {
    if (cacheable) {
      const entries = cached ?? new Map<number, ClassicHistogramBucketMetadata | null>();
      entries.set(cacheKey, null);
      classicHistogramBucketMetadataCache.set(sourceLabels, entries);
    }
    return undefined;
  }

  const bucketLabels = normalizeLabels(sourceLabels.filter(({ name }) => name !== 'le'));
  const labels = normalizeLabels(delayedNameRemoval
    ? bucketLabels
    : removeMetricName(bucketLabels, dropTypeAndUnitLabels));
  const metricName = getLabel(sourceLabels, '__name__');
  const metadata: ClassicHistogramBucketMetadata = {
    upperBound,
    groupingKey: labelsFingerprint(bucketLabels),
    labels,
    ...(metricName === undefined ? {} : { metricName }),
  };
  if (cacheable) {
    const entries = cached ?? new Map<number, ClassicHistogramBucketMetadata | null>();
    entries.set(cacheKey, metadata);
    classicHistogramBucketMetadataCache.set(sourceLabels, entries);
  }
  return metadata;
}

export class PromQLHistogramQuantileService {


histogramQuantile(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
    delayedNameRemoval = false,
    dropTypeAndUnitLabels = false,
  ): FloatPromQLVector {
    const quantile = asScalar(args[0]!, 'histogram_quantile');
    const input = asVector(args[1]!, 'histogram_quantile');
    if (input.samples.length > 0) {annotateInvalidQuantile(context, quantile);}
    const groups = new Map<string, {
      labels: readonly Label[];
      metricName?: string;
      buckets: { upperBound: number; count: number }[];
    }>();
      const nativeResults: FloatSample[] = [];
    for (const sample of input.samples) {
      if (isNativeHistogramSample(sample)) {
        const quantileResult = nativeHistogramQuantile(quantile, sample.histogram);
        if (quantileResult.nanObservationEffect !== undefined) {
          const metric = queryMetricDescription(sample.labels);
          addQueryAnnotation(
            context,
            'info',
            quantileResult.nanObservationEffect === 'skewed'
              ? `PromQL histogram_quantile may be skewed high for ${metric} because NaN observations are treated as positive infinity.`
              : `PromQL histogram_quantile returned NaN for ${metric} because the requested quantile falls above all non-NaN observations.`,
          );
        }
        nativeResults.push(withDropMetricNameMarker({
          labels: delayedNameRemoval ? sample.labels : removeMetricName(sample.labels, dropTypeAndUnitLabels),
          timestamp,
          value: quantileResult.value,
        }, delayedNameRemoval || hasDropMetricNameMarker(sample)));
        continue;
      }
      const metadata = classicHistogramBucketMetadata(sample.labels, delayedNameRemoval, dropTypeAndUnitLabels);
      if (metadata) {
        const group = groups.get(metadata.groupingKey) ?? {
          labels: metadata.labels,
          buckets: [],
          ...(metadata.metricName === undefined ? {} : { metricName: metadata.metricName }),
        };
        group.buckets.push({ upperBound: metadata.upperBound, count: sample.value });
        groups.set(metadata.groupingKey, group);
      }
    }

    const classicResults = [...groups.values()].map((group) => {
      const sortedBuckets = [...group.buckets].sort((left, right) => left.upperBound - right.upperBound);
      const buckets: { upperBound: number; count: number }[] = [];
      for (const bucket of sortedBuckets) {
        const previous = buckets.at(-1);
        if (previous?.upperBound === bucket.upperBound) {previous.count += bucket.count;}
        else {buckets.push({ ...bucket });}
      }
      let value = Number.NaN;
      if (quantile < 0) {value = -Infinity;}
      else if (quantile > 1) {value = Infinity;}
      else if (!Number.isNaN(quantile) && buckets.length >= 2 && buckets.at(-1)?.upperBound === Infinity) {
        let previousCount = buckets[0]!.count;
        let forcedMonotonicity = false;
        for (let index = 1; index < buckets.length; index += 1) {
          const current = buckets[index]!;
          if (current.count === previousCount) {continue;}
          const difference = Math.abs(previousCount - current.count);
          const tolerance = 1e-12 * Math.max(Math.abs(previousCount), Math.abs(current.count));
          if (difference <= tolerance) {
            current.count = previousCount;
            continue;
          }
          if (current.count < previousCount) {
            current.count = previousCount;
            forcedMonotonicity = true;
            continue;
          }
          previousCount = current.count;
        }
        if (forcedMonotonicity) {
          const metric = group.metricName === undefined
            ? 'a classic histogram'
            : `metric ${JSON.stringify(group.metricName)}`;
          addQueryAnnotation(
            context,
            'info',
            `PromQL histogram_quantile adjusted non-monotonic bucket counts for ${metric}.`,
          );
        }
        const totalCount = buckets.at(-1)!.count;
        if (totalCount > 0) {
          const rank = quantile * totalCount;
          const bucketIndex = buckets.findIndex((bucket) => bucket.count >= rank);
          if (bucketIndex >= 0) {
            const upper = buckets[bucketIndex]!;
            const lower = buckets[bucketIndex - 1]!;
            if (upper.upperBound === Infinity) {value = lower.upperBound;}
            else if (bucketIndex === 0) {
              value = upper.upperBound > 0 ? upper.upperBound * (rank / upper.count) : upper.upperBound;
            } else {
              const countInBucket = upper.count - lower.count;
              value = lower.upperBound + (upper.upperBound - lower.upperBound) * ((rank - lower.count) / countInBucket);
            }
          }
        }
      }
      return withDropMetricNameMarker({ labels: group.labels, timestamp, value }, delayedNameRemoval);
    });
    return { kind: 'vector', samples: [...classicResults, ...nativeResults] } as FloatPromQLVector;
  }

async histogramQuantileCooperatively(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
    delayedNameRemoval = false,
    dropTypeAndUnitLabels = false,
  ): Promise<FloatPromQLVector> {
    const quantile = asScalar(args[0]!, 'histogram_quantile');
    const input = asVector(args[1]!, 'histogram_quantile');
    if (input.samples.length > 0) {annotateInvalidQuantile(context, quantile);}
    const { groups, nativeResults, progress } = await collectCooperativeHistogramSamples(
      quantile,
      input.samples,
      timestamp,
      context,
      delayedNameRemoval,
      dropTypeAndUnitLabels,
    );
    const classicResults: FloatSample[] = [];
    for (const group of groups.values()) {
      classicResults.push(await evaluateClassicHistogramGroupCooperatively(
        quantile,
        group,
        timestamp,
        context,
        delayedNameRemoval,
        progress,
      ));
      await cooperativeHistogramCheckpoint(progress, context);
    }
    context.checkTimeout(true);
    return { kind: 'vector', samples: [...classicResults, ...nativeResults] } as FloatPromQLVector;
  }

extrapolatedValue(
    samples: readonly FloatSample[],
    delta: number,
    rangeStart: number,
    rangeEnd: number,
    isCounter: boolean,
    useStartTimestamps = false,
  ): number {
    const first = samples[0];
    const last = samples.at(-1);
    if (!first || !last) {return Number.NaN;}
    const factor = extrapolationFactor(
      first.timestamp,
      last.timestamp,
      samples.length,
      rangeStart,
      rangeEnd,
      isCounter ? { firstValue: first.value, delta } : undefined,
      isCounter && useStartTimestamps ? first.startTimestamp : undefined,
    );
    return delta * factor;
  }

labelReplace(args: readonly PromQLValue[], timestamp: number, delayedNameRemoval = false): PromQLVector {
    const input = asVector(args[0]!, 'label_replace');
    const destination = asString(args[1]!, 'label_replace');
    validateLabelName(destination);
    const replacement = asString(args[2]!, 'label_replace');
    const source = asString(args[3]!, 'label_replace');
    const pattern = asString(args[4]!, 'label_replace');
    const copiesWholeSource = pattern === '(.*)' && (replacement === '$1' || replacement === '${1}');
    return vector(input.samples.map((sample) => {
      const sourceValue = getLabel(sample.labels, source) ?? '';
      const replaced = copiesWholeSource ? sourceValue : replacePrometheusRegex(sourceValue, pattern, replacement);
      if (replaced === undefined) {return sample;}
      const result = vectorSampleWithLabels(sample, replaceLabel(sample.labels, destination, replaced));
      return withDropMetricNameMarker(
        result,
        destination === '__name__' ? false : delayedNameRemoval && hasDropMetricNameMarker(sample),
      );
    }));
  }

labelJoin(args: readonly PromQLValue[], timestamp: number, delayedNameRemoval = false): PromQLVector {
    const input = asVector(args[0]!, 'label_join');
    const destination = asString(args[1]!, 'label_join');
    validateLabelName(destination);
    const separator = asString(args[2]!, 'label_join');
    const sourceLabels = args.slice(3).map((value) => asString(value, 'label_join'));
    return vector(input.samples.map((sample) => {
      const value = sourceLabels.map((name) => getLabel(sample.labels, name) ?? '').join(separator);
      const result = vectorSampleWithLabels(sample, replaceLabel(sample.labels, destination, value));
      return withDropMetricNameMarker(
        result,
        destination === '__name__' ? false : delayedNameRemoval && hasDropMetricNameMarker(sample),
      );
    }));
  }
}
