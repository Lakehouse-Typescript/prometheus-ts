import { createExemplar, type Exemplar } from '../../model/exemplar.js';
import { applyNativeHistogramScrapeLimits, CUSTOM_BUCKET_SCHEMA, createNativeHistogramSample } from '../../model/histogram.js';
import { getLabel, labelsFingerprint, normalizeLabels, type Label } from '../../model/labels.js';
import type { MetricMetadata } from '../../model/metadata.js';
import { isNativeHistogramSample, type FloatSample, type Sample } from '../../model/sample.js';
import { type ClassicHistogramComponent, type ClassicHistogramGroup, resolveClassicHistogramCount, type ClassicHistogramConversionOptions } from './classic-histograms-async.js';

export function sampleFamilyLabels(sample: Sample): readonly Label[] {
  return normalizeLabels(sample.labels.filter(({ name }) => name !== '__name__'));
}

export function nativeSeriesKey(familyName: string, labels: readonly Label[], timestamp: number): string {
  return JSON.stringify([familyName, labelsFingerprint(labels), timestamp]);
}

export function parseBucketBound(value: string, familyName: string): number {
  if (value === '+Inf' || value === 'Inf' || value === '+Infinity' || value === 'Infinity') {
    return Number.POSITIVE_INFINITY;
  }
  if (value === '-Inf' || value === '-Infinity') {return Number.NEGATIVE_INFINITY;}
  if (!/^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?$/u.test(value)) {
    throw new TypeError(`Classic histogram ${JSON.stringify(familyName)} has an invalid le bound ${JSON.stringify(value)}`);
  }
  const bound = Number(value);
  return bound;
}

export function requireFiniteNonNegative(value: number, field: string, familyName: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`Classic histogram ${JSON.stringify(familyName)} has an invalid ${field} value`);
  }
}

export function groupKey(
  familyName: string,
  labels: readonly Label[],
  timestamp: number,
): string {
  return JSON.stringify([familyName, labelsFingerprint(labels), timestamp]);
}

export function bucketSpans(indices: readonly number[]): readonly Readonly<{ offset: number; length: number }>[] {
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
  }
  return Object.freeze(spans.map((span) => Object.freeze(span)));
}

export type ClassicHistogramBucketData = Readonly<{
  count: number;
  finiteBuckets: readonly [number, ClassicHistogramComponent][];
  bucketPopulations: readonly number[];
  customValues: readonly number[];
  populatedCounts: readonly number[];
  positiveSpans: readonly Readonly<{ offset: number; length: number }>[];
  integerCounts: boolean;
  sampleLabels: readonly Label[];
}>;

export function prepareClassicHistogramBucketData(
  group: ClassicHistogramGroup,
  sortedBuckets: readonly [number, ClassicHistogramComponent][],
): ClassicHistogramBucketData {
  let previousCumulative = 0;
  for (const [, { sample }] of sortedBuckets) {
    requireFiniteNonNegative(sample.value, 'bucket count', group.familyName);
    if (sample.value < previousCumulative) {
      throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has non-cumulative bucket counts`);
    }
    previousCumulative = sample.value;
  }
  const { count, explicitOverflow } = resolveClassicHistogramCount(group, sortedBuckets);
  const finiteBuckets = sortedBuckets.filter(([bound]) => bound !== Number.POSITIVE_INFINITY);
  const highestFiniteCount = finiteBuckets.at(-1)?.[1].sample.value ?? 0;
  if (highestFiniteCount > (explicitOverflow ?? count)) {
    throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has a bucket count larger than its overflow bucket`);
  }
  const cumulativeCounts = [
    ...finiteBuckets.map(([, component]) => component.sample.value),
    explicitOverflow ?? count,
  ];
  const bucketPopulations: number[] = [];
  let previous = 0;
  for (const cumulativeCount of cumulativeCounts) {
    bucketPopulations.push(cumulativeCount - previous);
    previous = cumulativeCount;
  }
  const customValues = finiteBuckets.map(([bound]) => bound);
  const sampleLabels = normalizeLabels([{ name: '__name__', value: group.familyName }, ...group.labels]);
  const populatedIndices = bucketPopulations.flatMap((population, index) => population > 0 ? [index] : []);
  const positiveSpans = bucketSpans(populatedIndices);
  const populatedCounts = populatedIndices.map((index) => bucketPopulations[index]!);
  const integerCounts = [count, ...populatedCounts].every(Number.isSafeInteger);
  return { count, finiteBuckets, bucketPopulations, customValues, populatedCounts, positiveSpans, integerCounts, sampleLabels };
}

export function makeNHCB(group: ClassicHistogramGroup, options: ClassicHistogramConversionOptions): Sample {
  const sortedBuckets = [...group.buckets].sort(([left], [right]) => left - right);
  const prepared = prepareClassicHistogramBucketData(group, sortedBuckets);
  const base = {
    schema: CUSTOM_BUCKET_SCHEMA,
    sum: group.sum?.sample.value ?? 0,
    zeroThreshold: 0,
    positiveSpans: prepared.positiveSpans,
    negativeSpans: [],
    customValues: prepared.customValues,
    counterResetHint: 'unknown' as const,
  };
  const histogram = prepared.integerCounts
    ? {
      ...base,
      representation: 'integer' as const,
      count: BigInt(prepared.count),
      zeroCount: 0n,
      positiveDeltas: integerBucketDeltas(prepared.populatedCounts),
      negativeDeltas: [],
    }
    : {
      ...base,
      representation: 'float' as const,
      count: prepared.count,
      zeroCount: 0,
      positiveCounts: prepared.populatedCounts,
      negativeCounts: [],
    };
  const limitedHistogram = applyNativeHistogramScrapeLimits(histogram, {
    bucketLimit: options.bucketLimit ?? 0,
    minBucketFactor: options.minBucketFactor ?? 0,
  });
  return createNativeHistogramSample({
    labels: prepared.sampleLabels,
    timestamp: group.timestamp,
    ...(group.startTimestamp === undefined ? {} : { startTimestamp: group.startTimestamp }),
    histogram: limitedHistogram,
  });
}

export function integerBucketDeltas(populations: readonly number[]): bigint[] {
  let previousPopulation = 0n;
  return populations.map((population) => {
    const currentPopulation = BigInt(population);
    const delta = currentPopulation - previousPopulation;
    previousPopulation = currentPopulation;
    return delta;
  });
}

export type ClassicHistogramComponentName = 'bucket' | 'count' | 'sum';

export type ConversionResult = {
  additions: Map<number, Sample>;
  removed: Set<number>;
  convertedSeriesLabels: Map<string, readonly Label[]>;
};

export function classicHistogramComponent(metricName: string): { familyName: string; component: ClassicHistogramComponentName } | undefined {
  if (metricName.endsWith('_bucket')) {return { familyName: metricName.slice(0, -'_bucket'.length), component: 'bucket' };}
  if (metricName.endsWith('_count')) {return { familyName: metricName.slice(0, -'_count'.length), component: 'count' };}
  if (metricName.endsWith('_sum')) {return { familyName: metricName.slice(0, -'_sum'.length), component: 'sum' };}
  return undefined;
}

export function addClassicHistogramComponent(
  groups: Map<string, ClassicHistogramGroup>,
  histogramFamilies: ReadonlySet<string>,
  sample: FloatSample,
  index: number,
): void {
  const metricName = getLabel(sample.labels, '__name__');
  if (!metricName) {return;}
  const parsedComponent = classicHistogramComponent(metricName);
  if (!parsedComponent || !histogramFamilies.has(parsedComponent.familyName)) {return;}
  const { familyName, component } = parsedComponent;
  const rawBucketBound = component === 'bucket' ? getLabel(sample.labels, 'le') : undefined;
  if (component === 'bucket' && rawBucketBound === undefined) {
    throw new TypeError(`Classic histogram ${JSON.stringify(familyName)} has a bucket without an le label`);
  }
  const bucketBound = rawBucketBound === undefined ? undefined : parseBucketBound(rawBucketBound, familyName);
  const labels = normalizeLabels(sample.labels.filter(({ name }) => name !== '__name__' && !(component === 'bucket' && name === 'le')));
  const key = groupKey(familyName, labels, sample.timestamp);
  let group = groups.get(key);
  if (!group) {
    group = {
      familyName,
      labels,
      timestamp: sample.timestamp,
      ...(sample.startTimestamp === undefined ? {} : { startTimestamp: sample.startTimestamp }),
      nativeSeriesKey: nativeSeriesKey(familyName, labels, sample.timestamp),
      buckets: new Map(),
      parts: [],
    };
    groups.set(key, group);
  } else if (group.startTimestamp !== sample.startTimestamp) {
    throw new TypeError(`Classic histogram ${JSON.stringify(familyName)} has inconsistent start timestamps`);
  }
  const part = Object.freeze({ sample, index });
  addClassicHistogramGroupPart(group, component, bucketBound, part);
  group.parts.push(part);
}

export function addClassicHistogramGroupPart(
  group: ClassicHistogramGroup,
  component: ClassicHistogramComponentName,
  bucketBound: number | undefined,
  part: ClassicHistogramComponent,
): void {
  if (component === 'bucket') {
    if (group.buckets.has(bucketBound!)) {
      throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has duplicate bucket bounds`);
    }
    group.buckets.set(bucketBound!, part);
    return;
  }
  if (component === 'count') {
    if (group.count) {throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has duplicate count samples`);}
    group.count = part;
    return;
  }
  if (group.sum) {throw new TypeError(`Classic histogram ${JSON.stringify(group.familyName)} has duplicate sum samples`);}
  group.sum = part;
}

export function collectClassicHistogramGroups(
  samples: readonly Sample[],
  histogramFamilies: ReadonlySet<string>,
): Map<string, ClassicHistogramGroup> {
  const groups = new Map<string, ClassicHistogramGroup>();
  for (const [index, sample] of samples.entries()) {
    if (!isNativeHistogramSample(sample)) {addClassicHistogramComponent(groups, histogramFamilies, sample, index);}
  }
  return groups;
}

export function nativeClassicHistogramSeries(samples: readonly Sample[], histogramFamilies: ReadonlySet<string>): Set<string> {
  const nativeSeries = new Set<string>();
  for (const sample of samples) {
    if (!isNativeHistogramSample(sample)) {continue;}
    const familyName = getLabel(sample.labels, '__name__');
    if (familyName && histogramFamilies.has(familyName)) {
      nativeSeries.add(nativeSeriesKey(familyName, sampleFamilyLabels(sample), sample.timestamp));
    }
  }
  return nativeSeries;
}

export function convertClassicHistogramGroups(
  groups: ReadonlyMap<string, ClassicHistogramGroup>,
  nativeSeries: ReadonlySet<string>,
  explicitTimestampSeries: Set<string>,
  options: ClassicHistogramConversionOptions,
): ConversionResult {
  const additions = new Map<number, Sample>();
  const removed = new Set<number>();
  const convertedSeriesLabels = new Map<string, readonly Label[]>();
  for (const group of groups.values()) {
    if (!nativeSeries.has(group.nativeSeriesKey)) {
      convertClassicHistogramGroup(group, explicitTimestampSeries, additions, removed, convertedSeriesLabels, options);
    }
  }
  return { additions, removed, convertedSeriesLabels };
}

export function convertClassicHistogramGroup(
  group: ClassicHistogramGroup,
  explicitTimestampSeries: Set<string>,
  additions: Map<number, Sample>,
  removed: Set<number>,
  convertedSeriesLabels: Map<string, readonly Label[]>,
  options: ClassicHistogramConversionOptions,
): void {
  const converted = makeNHCB(group, options);
  const groupHasExplicitTimestamp = group.parts.some(({ sample }) => explicitTimestampSeries.has(labelsFingerprint(sample.labels)));
  if (groupHasExplicitTimestamp) {explicitTimestampSeries.add(labelsFingerprint(converted.labels));}
  let firstIndex = Number.POSITIVE_INFINITY;
  for (const { index } of group.parts) {firstIndex = Math.min(firstIndex, index);}
  additions.set(firstIndex, converted);
  if (!options.keepClassicHistograms) {
    for (const { sample, index } of group.parts) {
      removed.add(index);
      explicitTimestampSeries.delete(labelsFingerprint(sample.labels));
    }
  }
  for (const { sample } of group.parts) {
    convertedSeriesLabels.set(labelsFingerprint(sample.labels), converted.labels);
  }
}

export function rebuildConvertedSamples(
  parsedSamples: readonly Sample[],
  additions: ReadonlyMap<number, Sample>,
  removed: ReadonlySet<number>,
): Sample[] {
  const samples: Sample[] = [];
  for (const [index, sample] of parsedSamples.entries()) {
    const addition = additions.get(index);
    if (addition) {samples.push(addition);}
    if (!removed.has(index)) {samples.push(sample);}
  }
  return samples;
}

export function rebuildConvertedExemplars(
  exemplars: readonly Exemplar[],
  convertedSeriesLabels: ReadonlyMap<string, readonly Label[]>,
): Exemplar[] {
  return exemplars.map((exemplar) => {
    const seriesLabels = convertedSeriesLabels.get(labelsFingerprint(exemplar.seriesLabels));
    return seriesLabels === undefined ? exemplar : createExemplar({ ...exemplar, seriesLabels });
  });
}

export function convertClassicHistogramsToNHCB(
  parsed: Readonly<{
    samples: readonly Sample[];
    exemplars: readonly Exemplar[];
    metadata: readonly MetricMetadata[];
    explicitTimestampSeries?: readonly string[];
  }>,
  options: ClassicHistogramConversionOptions,
): Readonly<{ samples: readonly Sample[]; exemplars: readonly Exemplar[]; explicitTimestampSeries: readonly string[] }> {
  const explicitTimestampSeries = new Set(parsed.explicitTimestampSeries ?? []);
  const histogramFamilies = new Set(
    parsed.metadata.filter(({ type }) => type === 'histogram').map(({ metricFamilyName }) => metricFamilyName),
  );
  if (histogramFamilies.size === 0) {
    return Object.freeze({ ...parsed, explicitTimestampSeries: Object.freeze([...explicitTimestampSeries]) });
  }
  const nativeSeries = nativeClassicHistogramSeries(parsed.samples, histogramFamilies);
  const groups = collectClassicHistogramGroups(parsed.samples, histogramFamilies);
  const converted = convertClassicHistogramGroups(groups, nativeSeries, explicitTimestampSeries, options);
  return Object.freeze({
    samples: Object.freeze(rebuildConvertedSamples(parsed.samples, converted.additions, converted.removed)),
    exemplars: Object.freeze(rebuildConvertedExemplars(parsed.exemplars, converted.convertedSeriesLabels)),
    explicitTimestampSeries: Object.freeze([...explicitTimestampSeries]),
  });
}
