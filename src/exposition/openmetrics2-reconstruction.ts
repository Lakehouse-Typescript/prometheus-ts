import { CUSTOM_BUCKET_SCHEMA, nativeHistogramBuckets, type HistogramSpan } from '../model/histogram.js';
import { labelsFingerprint, normalizeLabels, type Label } from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import type { MetricMetadata, MetricType } from '../model/metadata.js';
import { formatPrometheusFloat, isNativeHistogramSample, type Sample } from '../model/sample.js';

export type OutputPoint = Readonly<{
  name: string;
  sample: Sample;
  labels: readonly Label[];
  type: MetricType;
  metadata: MetricMetadata | undefined;
  valueOverride?: string;
  exemplars: readonly Exemplar[];
}>;

function sampleMetricName(sample: Sample): string | undefined {
  return sample.labels.find(({ name }) => name === '__name__')?.value;
}

function countText(value: bigint | number): string {
  return typeof value === 'bigint' ? value.toString() : formatPrometheusFloat(value);
}
function absoluteBucketCounts(spans: readonly HistogramSpan[], deltas: readonly bigint[]): readonly bigint[];
function absoluteBucketCounts(spans: readonly HistogramSpan[], deltas: readonly number[]): readonly number[];
function absoluteBucketCounts(spans: readonly HistogramSpan[], deltas: readonly (bigint | number)[]): readonly (bigint | number)[] {
  const result: (bigint | number)[] = [];
  let previousEnd = 0;
  let valueIndex = 0;
  let count: bigint | number = typeof deltas[0] === 'bigint' ? 0n : 0;
  for (let spanIndex = 0; spanIndex < spans.length; spanIndex += 1) {
    const span = spans[spanIndex];
    if (!span) {continue;}
    const start = spanIndex === 0 ? span.offset : previousEnd + span.offset;
    for (let index = 0; index < span.length; index += 1) {
      const delta = deltas[valueIndex] ?? (typeof count === 'bigint' ? 0n : 0);
      count = typeof count === 'bigint' ? count + BigInt(delta) : count + Number(delta);
      result.push(count);
      valueIndex += 1;
    }
    previousEnd = start + span.length;
  }
  return Object.freeze(result);
}
function customBucketFields(
  sample: Extract<Sample, { kind: 'histogram' }>,
  gauge: boolean,
  classicBucketField?: string,
): string {
  const histogram = sample.histogram;
  if (classicBucketField !== undefined) {
    const countKey = gauge ? 'gcount' : 'count';
    const sumKey = gauge ? 'gsum' : 'sum';
    return `{${countKey}:${countText(histogram.count)},${sumKey}:${formatPrometheusFloat(histogram.sum)},${classicBucketField}}`;
  }
  const buckets = nativeHistogramBuckets(histogram).filter(({ side }) => side === 'custom');
  const countByIndex = new Map(buckets.map((bucket) => [bucket.index, bucket.count]));
  let cumulative: bigint | number = typeof histogram.count === 'bigint' ? 0n : 0;
  const values = histogram.customValues.map((bound, index) => {
    const bucketCount = countByIndex.get(index) ?? (typeof cumulative === 'bigint' ? 0n : 0);
    cumulative = typeof cumulative === 'bigint' ? cumulative + BigInt(bucketCount) : cumulative + Number(bucketCount);
    return `${formatPrometheusFloat(bound)}:${countText(cumulative)}`;
  });
  const countKey = gauge ? 'gcount' : 'count';
  const sumKey = gauge ? 'gsum' : 'sum';
  values.push(`+Inf:${countText(histogram.count)}`);
  return `{${countKey}:${countText(histogram.count)},${sumKey}:${formatPrometheusFloat(histogram.sum)},bucket:[${values.join(',')}]}`;
}
export function nativeHistogramFields(
  sample: Extract<Sample, { kind: 'histogram' }>,
  gauge: boolean,
  classicBucketField?: string,
): string {
  const histogram = sample.histogram;
  if (histogram.schema === CUSTOM_BUCKET_SCHEMA) {return customBucketFields(sample, gauge, classicBucketField);}
  const countKey = gauge ? 'gcount' : 'count';
  const sumKey = gauge ? 'gsum' : 'sum';
  const fields = [
    `${countKey}:${countText(histogram.count)}`,
    `${sumKey}:${formatPrometheusFloat(histogram.sum)}`,
    `schema:${histogram.schema}`,
    `zero_threshold:${formatPrometheusFloat(histogram.zeroThreshold)}`,
    `zero_count:${countText(histogram.zeroCount)}`,
  ];
  const negativeCounts = histogram.representation === 'integer'
    ? absoluteBucketCounts(histogram.negativeSpans, histogram.negativeDeltas)
    : absoluteBucketCounts(histogram.negativeSpans, histogram.negativeCounts);
  const positiveCounts = histogram.representation === 'integer'
    ? absoluteBucketCounts(histogram.positiveSpans, histogram.positiveDeltas)
    : absoluteBucketCounts(histogram.positiveSpans, histogram.positiveCounts);
  if (negativeCounts.length > 0) {
    fields.push(`negative_spans:[${histogram.negativeSpans.map(({ offset, length }) => `${offset}:${length}`).join(',')}]`);
    fields.push(`negative_buckets:[${negativeCounts.map(countText).join(',')}]`);
  }
  if (positiveCounts.length > 0) {
    fields.push(`positive_spans:[${histogram.positiveSpans.map(({ offset, length }) => `${offset}:${length}`).join(',')}]`);
    fields.push(`positive_buckets:[${positiveCounts.map(countText).join(',')}]`);
  }
  if (classicBucketField !== undefined) {fields.push(classicBucketField);}
  return `{${fields.join(',')}}`;
}
function samplesByMetricName(samples: readonly Sample[]): ReadonlyMap<string, readonly Sample[]> {
  const grouped = new Map<string, Sample[]>();
  for (const sample of samples) {
    const name = sampleMetricName(sample);
    if (!name) {continue;}
    const entries = grouped.get(name) ?? [];
    entries.push(sample);
    grouped.set(name, entries);
  }
  return grouped;
}
function familyLabels(sample: Sample, familyName: string, excludedLabels: ReadonlySet<string>): readonly Label[] {
  return normalizeLabels([
    { name: '__name__', value: familyName },
    ...sample.labels.filter(({ name }) => name !== '__name__' && !excludedLabels.has(name)),
  ]);
}
function componentKey(sample: Sample, labels: readonly Label[]): string {
  return JSON.stringify([sample.timestamp, labelsFingerprint(labels)]);
}
function compositionMetadata(
  familyName: string,
  entries: readonly MetricMetadata[],
): MetricMetadata | undefined {
  const types = new Set(entries.map(({ type }) => type));
  if (types.size !== 1) {return undefined;}
  const type = entries[0]!.type;
  const helps = new Set(entries.map(({ help }) => help));
  const units = new Set(entries.map(({ unit }) => unit));
  return Object.freeze({
    metricFamilyName: familyName,
    type,
    help: helps.size === 1 ? entries[0]!.help : '',
    unit: units.size === 1 ? entries[0]!.unit : '',
  });
}
function assignedExemplars(sources: readonly Sample[], exemplars: ReadonlyMap<Sample, readonly Exemplar[]>): readonly Exemplar[] {
  const unique = new Map<string, Exemplar>();
  for (const source of sources) {
    for (const exemplar of exemplars.get(source) ?? []) {
      const key = JSON.stringify([
        labelsFingerprint(exemplar.seriesLabels),
        labelsFingerprint(exemplar.labels),
        exemplar.timestamp,
        formatPrometheusFloat(exemplar.value),
      ]);
      unique.set(key, exemplar);
    }
  }
  return Object.freeze([...unique.values()]);
}
type SummaryGroup = {
  labels: readonly Label[];
  count?: Sample;
  sum?: Sample;
  quantiles: Sample[];
};

function summaryComponent(
  sample: Sample,
  familyName: string,
): Readonly<{ role: 'count' | 'sum' | 'quantile'; labels: readonly Label[] }> | undefined {
  const name = sampleMetricName(sample);
  if (name === `${familyName}_count`) {
    return { role: 'count', labels: familyLabels(sample, familyName, new Set()) };
  }
  if (name === `${familyName}_sum`) {
    return { role: 'sum', labels: familyLabels(sample, familyName, new Set()) };
  }
  if (name === familyName && sample.labels.some(({ name: label }) => label === 'quantile')) {
    return { role: 'quantile', labels: familyLabels(sample, familyName, new Set(['quantile'])) };
  }
  return undefined;
}

function summaryGroups(
  familyName: string,
  samplesByName: ReadonlyMap<string, readonly Sample[]>,
): ReadonlyMap<string, SummaryGroup> {
  const groups = new Map<string, SummaryGroup>();
  const candidates = [
    ...(samplesByName.get(`${familyName}_count`) ?? []),
    ...(samplesByName.get(`${familyName}_sum`) ?? []),
    ...(samplesByName.get(familyName) ?? []),
  ];
  for (const sample of candidates) {
    const component = summaryComponent(sample, familyName);
    if (!component) {continue;}
    const key = componentKey(sample, component.labels);
    const group = groups.get(key) ?? { labels: component.labels, quantiles: [] };
    if (component.role === 'count') {group.count = sample;}
    else if (component.role === 'sum') {group.sum = sample;}
    else {group.quantiles.push(sample);}
    groups.set(key, group);
  }
  return groups;
}

type SummaryQuantile = Readonly<{ sample: Sample; quantile: number }>;

function sortedSummaryQuantiles(group: SummaryGroup): readonly SummaryQuantile[] | undefined {
  const quantiles = group.quantiles.map((sample) => {
    const label = sample.labels.find(({ name }) => name === 'quantile');
    return { sample, quantile: Number(label?.value) };
  }).sort((left, right) => left.quantile - right.quantile);
  const invalid = quantiles.some(({ quantile }, index) => (
    !Number.isFinite(quantile) || quantile < 0 || quantile > 1
      || (index > 0 && quantile <= quantiles[index - 1]!.quantile)
  ));
  return invalid ? undefined : quantiles;
}

function reconstructSummaryGroup(
  familyName: string,
  metadata: MetricMetadata,
  group: SummaryGroup,
  exemplars: ReadonlyMap<Sample, readonly Exemplar[]>,
): readonly [OutputPoint, readonly Sample[]] | undefined {
  const count = group.count;
  const sum = group.sum;
  if (!count || !sum || isNativeHistogramSample(count) || isNativeHistogramSample(sum)
    || !Number.isFinite(count.value) || count.value < 0 || !Number.isInteger(count.value) || Number.isNaN(sum.value)) {
    return undefined;
  }
  const quantiles = sortedSummaryQuantiles(group);
  if (!quantiles) {return undefined;}
  const quantileValues = quantiles.map(({ quantile, sample }) =>
    `${formatPrometheusFloat(quantile)}:${formatPrometheusFloat(isNativeHistogramSample(sample) ? Number.NaN : sample.value)}`).join(',');
  const sourceSamples = [count, sum, ...quantiles.map(({ sample }) => sample)];
  const point = Object.freeze({
    name: familyName,
    sample: count,
    labels: group.labels,
    type: 'summary' as const,
    metadata,
    valueOverride: `{count:${formatPrometheusFloat(count.value)},sum:${formatPrometheusFloat(sum.value)},quantile:[${quantileValues}]}`,
    exemplars: assignedExemplars(sourceSamples, exemplars),
  });
  return [point, sourceSamples];
}

export function reconstructSummaries(
  samples: readonly Sample[],
  metadataByName: ReadonlyMap<string, readonly MetricMetadata[]>,
  exemplars: ReadonlyMap<Sample, readonly Exemplar[]>,
): Readonly<{ points: readonly OutputPoint[]; consumed: ReadonlySet<Sample> }> {
  const points: OutputPoint[] = [];
  const consumed = new Set<Sample>();
  const samplesByName = samplesByMetricName(samples);
  for (const [familyName, familyMetadata] of metadataByName) {
    const metadata = compositionMetadata(familyName, familyMetadata);
    if (metadata?.type !== 'summary'
      || metadataByName.has(`${familyName}_count`)
      || metadataByName.has(`${familyName}_sum`)) {continue;}
    for (const group of summaryGroups(familyName, samplesByName).values()) {
      const reconstructed = reconstructSummaryGroup(familyName, metadata, group, exemplars);
      if (!reconstructed) {continue;}
      const [point, sourceSamples] = reconstructed;
      sourceSamples.forEach((sample) => consumed.add(sample));
      points.push(point);
    }
  }
  return Object.freeze({ points: Object.freeze(points), consumed });
}
function parsePrometheusNumber(value: string): number {
  const normalized = value.toLowerCase();
  if (normalized === 'nan' || normalized === '+nan' || normalized === '-nan') {return Number.NaN;}
  if (normalized === 'inf' || normalized === '+inf' || normalized === 'infinity' || normalized === '+infinity') {return Infinity;}
  if (normalized === '-inf' || normalized === '-infinity') {return Number.NEGATIVE_INFINITY;}
  if (!/^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$/u.test(value)) {return Number.NaN;}
  return Number(value);
}
function classicBucketField(
  samples: readonly Sample[],
  expectedCount: number,
  gauge: boolean,
): string | undefined {
  const buckets: { bound: number; count: number }[] = [];
  for (const sample of samples) {
    if (isNativeHistogramSample(sample)) {return undefined;}
    const boundLabel = sample.labels.find(({ name }) => name === 'le');
    if (!boundLabel || !Number.isFinite(sample.value) || sample.value < 0 || (!gauge && !Number.isInteger(sample.value))) {return undefined;}
    const bound = parsePrometheusNumber(boundLabel.value);
    if (Number.isNaN(bound)) {return undefined;}
    buckets.push({ bound, count: sample.value });
  }
  buckets.sort((left, right) => left.bound - right.bound);
  let previousBound = Number.NEGATIVE_INFINITY;
  let previousCount = 0;
  let hasPositiveInfinity = false;
  const values: string[] = [];
  for (const [index, bucket] of buckets.entries()) {
    if (index > 0 && bucket.bound <= previousBound || bucket.count < previousCount) {return undefined;}
    if (bucket.bound === Infinity) {
      hasPositiveInfinity = true;
      if (index !== buckets.length - 1 || bucket.count !== expectedCount) {return undefined;}
    }
    let bound: string;
    if (bucket.bound === Infinity) {
      bound = '+Inf';
    } else if (bucket.bound === Number.NEGATIVE_INFINITY) {
      bound = '-Inf';
    } else {
      bound = formatPrometheusFloat(bucket.bound);
    }
    values.push(`${bound}:${formatPrometheusFloat(bucket.count)}`);
    previousBound = bucket.bound;
    previousCount = bucket.count;
  }
  if (!hasPositiveInfinity) {return undefined;}
  return `bucket:[${values.join(',')}]`;
}
function nativeCountMatches(sample: Extract<Sample, { kind: 'histogram' }>, count: number, sum: number): boolean {
  const histogramCount = sample.histogram.count;
  const countMatches = typeof histogramCount === 'bigint'
    ? Number.isSafeInteger(count) && BigInt(count) === histogramCount
    : Object.is(count, histogramCount);
  return countMatches && Object.is(sum, sample.histogram.sum);
}
type HistogramGroup = {
  labels: readonly Label[];
  count?: Sample;
  sum?: Sample;
  buckets: Sample[];
  native?: Extract<Sample, { kind: 'histogram' }>;
};

type HistogramComponent = 'count' | 'sum' | 'bucket' | 'native';

function histogramComponent(
  sample: Sample,
  familyName: string,
  countName: string,
  sumName: string,
): HistogramComponent | undefined {
  const name = sampleMetricName(sample);
  if (name === countName) {return 'count';}
  if (name === sumName) {return 'sum';}
  if (name === `${familyName}_bucket` && sample.labels.some(({ name: label }) => label === 'le')) {return 'bucket';}
  if (name === familyName && isNativeHistogramSample(sample)) {return 'native';}
  return undefined;
}

function histogramGroups(
  familyName: string,
  countName: string,
  sumName: string,
  samplesByName: ReadonlyMap<string, readonly Sample[]>,
): ReadonlyMap<string, HistogramGroup> {
  const groups = new Map<string, HistogramGroup>();
  const candidates = [
    ...(samplesByName.get(countName) ?? []),
    ...(samplesByName.get(sumName) ?? []),
    ...(samplesByName.get(`${familyName}_bucket`) ?? []),
    ...(samplesByName.get(familyName) ?? []),
  ];
  for (const sample of candidates) {
    const role = histogramComponent(sample, familyName, countName, sumName);
    if (!role) {continue;}
    const excluded = role === 'bucket' ? new Set(['le']) : new Set<string>();
    const labels = familyLabels(sample, familyName, excluded);
    const key = componentKey(sample, labels);
    const group = groups.get(key) ?? { labels, buckets: [] };
    if (role === 'count') {group.count = sample;}
    else if (role === 'sum') {group.sum = sample;}
    else if (role === 'bucket') {group.buckets.push(sample);}
    else {group.native = sample as Extract<Sample, { kind: 'histogram' }>;}
    groups.set(key, group);
  }
  return groups;
}

function reconstructHistogramGroup(
  familyName: string,
  metadata: MetricMetadata,
  gauge: boolean,
  group: HistogramGroup,
  exemplars: ReadonlyMap<Sample, readonly Exemplar[]>,
): readonly [OutputPoint, readonly Sample[]] | undefined {
  const countSample = group.count;
  const sumSample = group.sum;
  if (!countSample || !sumSample || isNativeHistogramSample(countSample) || isNativeHistogramSample(sumSample)) {
    return undefined;
  }
  const bucketField = classicBucketField(group.buckets, countSample.value, gauge);
  if (!bucketField) {return undefined;}
  const native = group.native;
  if (native && !nativeCountMatches(native, countSample.value, sumSample.value)) {return undefined;}
  const countKey = gauge ? 'gcount' : 'count';
  const sumKey = gauge ? 'gsum' : 'sum';
  const valueOverride = native
    ? nativeHistogramFields(native, gauge, bucketField)
    : `{${countKey}:${formatPrometheusFloat(countSample.value)},${sumKey}:${formatPrometheusFloat(sumSample.value)},${bucketField}}`;
  const sources = [countSample, sumSample, ...group.buckets, ...(native ? [native] : [])];
  const point = Object.freeze({
    name: familyName,
    sample: native ?? countSample,
    labels: native?.labels ?? group.labels,
    type: metadata.type,
    metadata,
    valueOverride,
    exemplars: assignedExemplars(sources, exemplars),
  });
  return [point, sources];
}

export function reconstructHistograms(
  samples: readonly Sample[],
  metadataByName: ReadonlyMap<string, readonly MetricMetadata[]>,
  exemplars: ReadonlyMap<Sample, readonly Exemplar[]>,
  alreadyConsumed: ReadonlySet<Sample>,
): Readonly<{ points: readonly OutputPoint[]; consumed: ReadonlySet<Sample> }> {
  const points: OutputPoint[] = [];
  const consumed = new Set(alreadyConsumed);
  const samplesByName = samplesByMetricName(samples);
  for (const [familyName, familyMetadata] of metadataByName) {
    const metadata = compositionMetadata(familyName, familyMetadata);
    if (!metadata || (metadata.type !== 'histogram' && metadata.type !== 'gaugehistogram')) {continue;}
    const gauge = metadata.type === 'gaugehistogram';
    const countName = `${familyName}${gauge ? '_gcount' : '_count'}`;
    const sumName = `${familyName}${gauge ? '_gsum' : '_sum'}`;
    if (metadataByName.has(countName) || metadataByName.has(sumName) || metadataByName.has(`${familyName}_bucket`)) {continue;}
    const groups = histogramGroups(familyName, countName, sumName, samplesByName);
    for (const group of groups.values()) {
      const reconstructed = reconstructHistogramGroup(familyName, metadata, gauge, group, exemplars);
      if (!reconstructed) {continue;}
      const [point, sources] = reconstructed;
      sources.forEach((sample) => consumed.add(sample));
      points.push(point);
    }
  }
  return Object.freeze({ points: Object.freeze(points), consumed });
}

