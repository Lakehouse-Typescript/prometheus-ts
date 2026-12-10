import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { createNativeHistogramSampleAsync, CUSTOM_BUCKET_SCHEMA, NativeHistogramBucketLimitError, type NativeHistogram } from '../../model/histogram.js';
import { normalizeLabels, type Label } from '../../model/labels.js';
import { isNativeHistogramSample, type FloatSample, type Sample } from '../../model/sample.js';
import { sortCooperatively } from '../../util/sort.js';
import { requireFiniteNonNegative } from './classic-histograms-conversion.js';

export type ClassicHistogramConversionOptions = Readonly<{
  keepClassicHistograms: boolean;
  bucketLimit?: number;
  minBucketFactor?: number;
}>;

export type ClassicHistogramComponent = Readonly<{
  sample: FloatSample;
  index: number;
}>;

export type ClassicHistogramGroup = {
  familyName: string;
  labels: readonly Label[];
  timestamp: number;
  startTimestamp?: number;
  nativeSeriesKey: string;
  buckets: Map<number, ClassicHistogramComponent>;
  count?: ClassicHistogramComponent;
  sum?: ClassicHistogramComponent;
  parts: ClassicHistogramComponent[];
};

export type CooperativeCheckpoint = () => Promise<void> | undefined;

export function createCooperativeCheckpoint(signal?: AbortSignal): CooperativeCheckpoint {
  let work = 0;
  const checkSignal = (): void => {
    if (signal?.aborted) {throw signal.reason ?? new DOMException('Classic histogram conversion was cancelled', 'AbortError');}
  };
  return () => {
    work += 1;
    if (work % 1_024 !== 0 && !signal?.aborted) {return undefined;}
    checkSignal();
    return yieldToEventLoop().then(checkSignal);
  };
}

export function checkCooperativeSignal(signal?: AbortSignal): void {
  if (signal?.aborted) {throw signal.reason ?? new DOMException('Classic histogram conversion was cancelled', 'AbortError');}
}

export async function bucketSpansCooperatively(
  indices: readonly number[],
  checkpoint: CooperativeCheckpoint,
): Promise<readonly Readonly<{ offset: number; length: number }>[]> {
  const spans: { offset: number; length: number }[] = [];
  let previousEnd = 0;
  for (const index of indices) {
    const last = spans.at(-1);
    if (last && index === previousEnd) {
      last.length += 1;
    } else {
      spans.push({ offset: spans.length === 0 ? index : index - previousEnd, length: 1 });
    }
    previousEnd = index + 1;
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  const result: Readonly<{ offset: number; length: number }>[] = [];
  for (const span of spans) {
    result.push(Object.freeze(span));
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  return Object.freeze(result);
}

export type PreparedClassicHistogramBuckets = Readonly<{
  count: number;
  explicitOverflow: number | undefined;
  finiteBuckets: readonly [number, ClassicHistogramComponent][];
  bucketPopulations: readonly number[];
  customValues: readonly number[];
  positiveSpans: readonly Readonly<{ offset: number; length: number }>[];
  populatedCounts: readonly number[];
  integerCounts: boolean;
  sampleLabels: readonly Label[];
}>;

export async function sortedClassicBucketsAsync(
  group: ClassicHistogramGroup,
  checkpoint: CooperativeCheckpoint,
  signal?: AbortSignal,
): Promise<[number, ClassicHistogramComponent][]> {
  const sortedBuckets: [number, ClassicHistogramComponent][] = [];
  for (const entry of group.buckets) {
    sortedBuckets.push(entry);
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  await sortCooperatively(sortedBuckets, ([left], [right]) => left - right, () => checkCooperativeSignal(signal));
  return sortedBuckets;
}

export async function validateSortedClassicBucketsAsync(
  group: ClassicHistogramGroup,
  sortedBuckets: readonly [number, ClassicHistogramComponent][],
  checkpoint: CooperativeCheckpoint,
): Promise<void> {
  let previousCumulative = 0;
  for (const [, { sample }] of sortedBuckets) {
    requireFiniteNonNegative(sample.value, 'bucket count', group.familyName);
    if (sample.value < previousCumulative) {
      throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has non-cumulative bucket counts`);
    }
    previousCumulative = sample.value;
    const pending = checkpoint();
    if (pending) {await pending;}
  }
}

export function resolveClassicHistogramCount(
  group: ClassicHistogramGroup,
  sortedBuckets: readonly [number, ClassicHistogramComponent][],
): { count: number; explicitOverflow: number | undefined } {
  const explicitOverflow = group.buckets.get(Number.POSITIVE_INFINITY)?.sample.value;
  const suppliedCount = group.count?.sample.value;
  if (suppliedCount !== undefined) {requireFiniteNonNegative(suppliedCount, 'count', group.familyName);}
  if (explicitOverflow !== undefined && suppliedCount !== undefined && explicitOverflow > suppliedCount) {
    throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has an overflow bucket larger than its count`);
  }
  const count = suppliedCount ?? explicitOverflow ?? sortedBuckets.at(-1)?.[1].sample.value;
  if (count === undefined) {
    throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has no count or bucket data`);
  }
  requireFiniteNonNegative(count, 'count', group.familyName);
  return { count, explicitOverflow };
}

export async function collectFiniteClassicBucketsAsync(
  group: ClassicHistogramGroup,
  sortedBuckets: readonly [number, ClassicHistogramComponent][],
  explicitOverflow: number | undefined,
  count: number,
  checkpoint: CooperativeCheckpoint,
): Promise<[number, ClassicHistogramComponent][]> {
  const finiteBuckets: [number, ClassicHistogramComponent][] = [];
  for (const entry of sortedBuckets) {
    if (entry[0] !== Number.POSITIVE_INFINITY) {finiteBuckets.push(entry);}
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  const highestFiniteCount = finiteBuckets.at(-1)?.[1].sample.value ?? 0;
  if (highestFiniteCount > (explicitOverflow ?? count)) {
    throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has a bucket count larger than its overflow bucket`);
  }
  return finiteBuckets;
}

export async function collectCumulativeCountsAsync(
  finiteBuckets: readonly [number, ClassicHistogramComponent][],
  explicitOverflow: number | undefined,
  count: number,
  checkpoint: CooperativeCheckpoint,
): Promise<number[]> {
  const cumulativeCounts: number[] = [];
  for (const [, component] of finiteBuckets) {
    cumulativeCounts.push(component.sample.value);
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  cumulativeCounts.push(explicitOverflow ?? count);
  return cumulativeCounts;
}

export async function bucketPopulationsAsync(
  cumulativeCounts: readonly number[],
  checkpoint: CooperativeCheckpoint,
): Promise<number[]> {
  const populations: number[] = [];
  let previous = 0;
  for (const cumulativeCount of cumulativeCounts) {
    populations.push(cumulativeCount - previous);
    previous = cumulativeCount;
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  return populations;
}

export async function prepareClassicHistogramBucketsAsync(
  group: ClassicHistogramGroup,
  checkpoint: CooperativeCheckpoint,
  signal?: AbortSignal,
): Promise<PreparedClassicHistogramBuckets> {
  const sortedBuckets = await sortedClassicBucketsAsync(group, checkpoint, signal);
  await validateSortedClassicBucketsAsync(group, sortedBuckets, checkpoint);
  const { count, explicitOverflow } = resolveClassicHistogramCount(group, sortedBuckets);
  const finiteBuckets = await collectFiniteClassicBucketsAsync(group, sortedBuckets, explicitOverflow, count, checkpoint);
  const cumulativeCounts = await collectCumulativeCountsAsync(finiteBuckets, explicitOverflow, count, checkpoint);
  const bucketPopulations = await bucketPopulationsAsync(cumulativeCounts, checkpoint);
  const customValues: number[] = [];
  for (const [bound] of finiteBuckets) {
    customValues.push(bound);
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  const populatedIndices: number[] = [];
  for (let index = 0; index < bucketPopulations.length; index += 1) {
    if (bucketPopulations[index]! > 0) {populatedIndices.push(index);}
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  const positiveSpans = await bucketSpansCooperatively(populatedIndices, checkpoint);
  const populatedCounts: number[] = [];
  for (const index of populatedIndices) {
    populatedCounts.push(bucketPopulations[index]!);
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  let integerCounts = Number.isSafeInteger(count);
  for (const population of populatedCounts) {
    if (!Number.isSafeInteger(population)) {integerCounts = false;}
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  return {
    count,
    explicitOverflow,
    finiteBuckets,
    bucketPopulations,
    customValues,
    positiveSpans,
    populatedCounts,
    integerCounts,
    sampleLabels: normalizeLabels([{ name: '__name__', value: group.familyName }, ...group.labels]),
  };
}

export async function createClassicHistogramAsync(
  group: ClassicHistogramGroup,
  prepared: PreparedClassicHistogramBuckets,
  checkpoint: CooperativeCheckpoint,
): Promise<NativeHistogram> {
  const base = {
    schema: CUSTOM_BUCKET_SCHEMA,
    sum: group.sum?.sample.value ?? 0,
    zeroThreshold: 0,
    positiveSpans: prepared.positiveSpans,
    negativeSpans: [],
    customValues: prepared.customValues,
    counterResetHint: 'unknown' as const,
  };
  if (!prepared.integerCounts) {
    return {
      ...base,
      representation: 'float',
      count: prepared.count,
      zeroCount: 0,
      positiveCounts: prepared.populatedCounts,
      negativeCounts: [],
    };
  }
  const positiveDeltas: bigint[] = [];
  let previousPopulation = 0n;
  for (const population of prepared.populatedCounts) {
    const currentPopulation = BigInt(population);
    positiveDeltas.push(currentPopulation - previousPopulation);
    previousPopulation = currentPopulation;
    const pending = checkpoint();
    if (pending) {await pending;}
  }
  return {
    ...base,
    representation: 'integer',
    count: BigInt(prepared.count),
    zeroCount: 0n,
    positiveDeltas,
    negativeDeltas: [],
  };
}

export async function applyAsyncHistogramLimits(
  sample: Sample,
  options: ClassicHistogramConversionOptions,
  checkpoint: CooperativeCheckpoint,
): Promise<void> {
  const bucketLimit = options.bucketLimit ?? 0;
  const minBucketFactor = options.minBucketFactor ?? 0;
  if (!Number.isSafeInteger(bucketLimit) || bucketLimit < 0) {
    throw new RangeError('Histogram bucket limit must be a non-negative safe integer');
  }
  if (!Number.isFinite(minBucketFactor) || minBucketFactor < 0) {
    throw new RangeError('Minimum histogram bucket factor must be finite and non-negative');
  }
  if (bucketLimit === 0 || !isNativeHistogramSample(sample)) {return;}
  let bucketCount = 0;
  for (const spans of [sample.histogram.negativeSpans, sample.histogram.positiveSpans]) {
    for (const span of spans) {
      bucketCount += span.length;
      const pending = checkpoint();
      if (pending) {await pending;}
      if (bucketCount > bucketLimit) {throw new NativeHistogramBucketLimitError();}
    }
  }
}

export async function makeNHCBAsync(
  group: ClassicHistogramGroup,
  options: ClassicHistogramConversionOptions,
  checkpoint: CooperativeCheckpoint,
  signal?: AbortSignal,
): Promise<Sample> {
  const prepared = await prepareClassicHistogramBucketsAsync(group, checkpoint, signal);
  const histogram = await createClassicHistogramAsync(group, prepared, checkpoint);
  const sample = await createNativeHistogramSampleAsync({
    labels: prepared.sampleLabels,
    timestamp: group.timestamp,
    ...(group.startTimestamp === undefined ? {} : { startTimestamp: group.startTimestamp }),
    histogram,
  }, () => checkCooperativeSignal(signal));
  await applyAsyncHistogramLimits(sample, options, checkpoint);
  return sample;
}
