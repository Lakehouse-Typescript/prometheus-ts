import type { PromQLVectorSample } from '../ast.js';
import {
  getLabel,
  labelsFingerprint,
  normalizeLabels,
  type Label,
} from '../../model/index.js';
import {
  isNativeHistogramSample,
  type FloatSample,
} from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sortCooperatively } from '../../util/sort.js';
import {
  type PromQLQueryContext,
} from './engine-query-cost.js';
import {
  annotateClassicHistogramInfo, annotateNativeHistogramInfo,
} from './engine-histogram-call-input.js';
import {
  removeMetricName,
  parseHistogramBucketBound,
} from './engine-label-matching.js';
import {
  nativeHistogramQuantileCooperatively,
} from './engine-histogram-functions.js';
import {
  withDropMetricNameMarker,
  hasDropMetricNameMarker,
} from './engine-query-context.js';

type ClassicHistogramBucketMetadata = Readonly<{
  upperBound: number;
  groupingKey: string;
  labels: readonly Label[];
  metricName?: string;
}>;

type HistogramBucket = { upperBound: number; count: number };
export type ClassicHistogramGroup = {
  labels: readonly Label[];
  metricName?: string;
  buckets: HistogramBucket[];
};
type HistogramProgress = { processed: number };

function needsCheckpoint(progress: HistogramProgress, work = 1): boolean {
  progress.processed += work;
  if (progress.processed < 1_024) {return false;}
  progress.processed = 0;
  return true;
}

function compareBucketBounds(a: HistogramBucket, b: HistogramBucket): number {
  return a.upperBound - b.upperBound || 0;
}

// Match Prometheus almost.Equal, including subnormals and overflowing sums.
function closeBucketCounts(a: number, b: number): boolean {
  if (a === b) {return true;}
  const minNormal = 2 ** -1022;
  const sum = Math.abs(a) + Math.abs(b);
  const difference = Math.abs(a - b);
  if (a === 0 || b === 0 || sum < minNormal) {
    return difference < 1e-12 * minNormal;
  }
  return difference / Math.min(sum, Number.MAX_VALUE) < 1e-12;
}

function* classicHistogramValueSteps(
  quantile: number,
  group: ClassicHistogramGroup,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  position: string,
  progress: HistogramProgress,
): Generator<void, number> {
  if (quantile < 0) {return -Infinity;}
  if (quantile > 1) {return Infinity;}
  const buckets = group.buckets;
  if (Number.isNaN(quantile) || buckets.at(-1)?.upperBound !== Infinity) {
    return Number.NaN;
  }

  // The group owns its bucket objects. Coalesce equal bounds in place.
  let count = 1;
  for (let index = 1; index < buckets.length; index += 1) {
    const bucket = buckets[index]!;
    const previous = buckets[count - 1]!;
    if (previous.upperBound === bucket.upperBound) {
      previous.count += bucket.count;
    } else {
      buckets[count++] = bucket;
    }
    if (needsCheckpoint(progress)) {yield;}
  }
  buckets.length = count;
  if (count < 2) {return Number.NaN;}

  let forced = false;
  for (let index = 1; index < count; index += 1) {
    const previous = buckets[index - 1]!.count;
    const bucket = buckets[index]!;
    if (closeBucketCounts(previous, bucket.count)) {
      bucket.count = previous;
    } else if (bucket.count < previous) {
      bucket.count = previous;
      forced = true;
    }
    if (needsCheckpoint(progress)) {yield;}
  }
  if (forced) {
    annotateClassicHistogramInfo(context,
      delayedNameRemoval ? group.metricName : undefined, position);
  }
  const total = buckets[count - 1]!.count;
  if (!(total > 0)) {return Number.NaN;}
  const rank = quantile * total;
  for (let index = 0; index < count; index += 1) {
    if (buckets[index]!.count >= rank) {
      return interpolateHistogramQuantile(buckets, index, rank);
    }
    if (needsCheckpoint(progress)) {yield;}
  }
  return Number.NaN;
}

export function evaluateClassicHistogramGroups(
  quantile: number,
  groups: Iterable<ClassicHistogramGroup>,
  timestamp: number,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  position: string,
): FloatSample[] {
  const progress = { processed: 0 };
  return Array.from(groups, (group) => {
    group.buckets.sort(compareBucketBounds);
    const steps = classicHistogramValueSteps(
      quantile, group, context, delayedNameRemoval, position, progress,
    );
    let step = steps.next();
    while (!step.done) {
      context.checkTimeout();
      step = steps.next();
    }
    return withDropMetricNameMarker(
      { labels: group.labels, timestamp, value: step.value },
      delayedNameRemoval,
    );
  });
}

const classicHistogramBucketMetadataCache = new WeakMap<
  readonly Label[],
  Map<number, ClassicHistogramBucketMetadata | null>
>();

export async function collectCooperativeHistogramSamples(
  quantile: number,
  samples: readonly PromQLVectorSample[],
  timestamp: number,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  position: string,
): Promise<{
  groups: Map<string, ClassicHistogramGroup>;
  nativeResults: FloatSample[];
  progress: HistogramProgress;
}> {
  const groups = new Map<string, ClassicHistogramGroup>();
  const nativeResults: FloatSample[] = [];
  const progress = { processed: 0 };
  for (const sample of samples) {
    if (isNativeHistogramSample(sample)) {
      await appendNativeQuantileSample(
        quantile,
        sample,
        timestamp,
        context,
        delayedNameRemoval,
        nativeResults,
        position,
      );
    } else {
      addClassicHistogramBucket(
        groups,
        sample,
        delayedNameRemoval,
      );
    }
    if (needsCheckpoint(progress)) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
  return { groups, nativeResults, progress };
}

async function appendNativeQuantileSample(
  quantile: number,
  sample: Extract<PromQLVectorSample, { kind: 'histogram' }>,
  timestamp: number,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  results: FloatSample[],
  position: string,
): Promise<void> {
  const quantileResult = await nativeHistogramQuantileCooperatively(
    quantile,
    sample.histogram,
    context,
  );
  if (quantileResult.nanObservationEffect !== undefined) {
    annotateNativeHistogramInfo(context, sample.labels, position,
      quantileResult.nanObservationEffect);
  }
  results.push(
    withDropMetricNameMarker(
      {
        labels: delayedNameRemoval
          ? sample.labels
          : removeMetricName(sample.labels),
        timestamp,
        value: quantileResult.value,
      },
      delayedNameRemoval || hasDropMetricNameMarker(sample),
    ),
  );
}

export function addClassicHistogramBucket(
  groups: Map<string, ClassicHistogramGroup>,
  sample: FloatSample,
  delayedNameRemoval: boolean,
): void {
  const metadata = classicHistogramBucketMetadata(
    sample.labels,
    delayedNameRemoval,
  );
  if (!metadata) {
    return;
  }
  let group = groups.get(metadata.groupingKey);
  if (!group) {
    group = {
      labels: metadata.labels,
      buckets: [],
      ...(metadata.metricName === undefined
        ? {}
        : { metricName: metadata.metricName }),
    };
    groups.set(metadata.groupingKey, group);
  }
  group.buckets.push({ upperBound: metadata.upperBound, count: sample.value });
}

export async function evaluateClassicHistogramGroupsCooperatively(
  quantile: number,
  groups: Iterable<ClassicHistogramGroup>,
  timestamp: number,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  progress: HistogramProgress,
  position: string,
): Promise<FloatSample[]> {
  const results: FloatSample[] = [];
  for (const group of groups) {
    // Even incomplete groups can spend time sorting before returning NaN.
    if (needsCheckpoint(progress, group.buckets.length)) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
    if (group.buckets.length <= 1_024) {
      group.buckets.sort(compareBucketBounds);
    } else {
      await sortCooperatively(
        group.buckets, compareBucketBounds, context.checkTimeout,
      );
    }
    const steps = classicHistogramValueSteps(
      quantile, group, context, delayedNameRemoval, position, progress,
    );
    let step = steps.next();
    while (!step.done) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
      step = steps.next();
    }
    results.push(withDropMetricNameMarker(
      { labels: group.labels, timestamp, value: step.value },
      delayedNameRemoval,
    ));
  }
  return results;
}

function interpolateHistogramQuantile(
  buckets: readonly HistogramBucket[],
  bucketIndex: number,
  rank: number,
): number {
  const upper = buckets[bucketIndex]!;
  const lower = buckets[bucketIndex - 1]!;
  if (upper.upperBound === Infinity) {
    return lower.upperBound;
  }
  if (bucketIndex === 0) {
    return upper.upperBound > 0
      ? upper.upperBound * (rank / upper.count)
      : upper.upperBound;
  }
  const countInBucket = upper.count - lower.count;
  return (
    lower.upperBound +
    (upper.upperBound - lower.upperBound) *
      ((rank - lower.count) / countInBucket)
  );
}

function classicHistogramBucketMetadata(
  sourceLabels: readonly Label[],
  delayedNameRemoval: boolean,
): ClassicHistogramBucketMetadata | undefined {
  const cacheKey = Number(delayedNameRemoval);
  const cached = classicHistogramBucketMetadataCache.get(sourceLabels);
  const metadataForMode = cached?.get(cacheKey);
  if (metadataForMode !== undefined) {return metadataForMode ?? undefined;}
  const cacheable = cached !== undefined ||
    (Object.isFrozen(sourceLabels) && sourceLabels.every(Object.isFrozen));

  const boundText = getLabel(sourceLabels, 'le');
  const upperBound =
    boundText === undefined ? Number.NaN : parseHistogramBucketBound(boundText);
  if (Number.isNaN(upperBound)) {
    if (cacheable) {
      const entries =
        cached ?? new Map<number, ClassicHistogramBucketMetadata | null>();
      entries.set(cacheKey, null);
      classicHistogramBucketMetadataCache.set(sourceLabels, entries);
    }
    return undefined;
  }

  const bucketLabels = normalizeLabels(
    sourceLabels.filter(({ name }) => name !== 'le'),
  );
  const labels = normalizeLabels(
    delayedNameRemoval
      ? bucketLabels
      : removeMetricName(bucketLabels),
  );
  const metricName = getLabel(sourceLabels, '__name__');
  const metadata: ClassicHistogramBucketMetadata = {
    upperBound,
    groupingKey: labelsFingerprint(bucketLabels),
    labels,
    ...(metricName === undefined ? {} : { metricName }),
  };
  if (cacheable) {
    const entries =
      cached ?? new Map<number, ClassicHistogramBucketMetadata | null>();
    entries.set(cacheKey, metadata);
    classicHistogramBucketMetadataCache.set(sourceLabels, entries);
  }
  return metadata;
}
