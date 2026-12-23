import { createExemplar, type Exemplar } from '../../model/exemplar.js';
import { applyNativeHistogramScrapeLimits, createNativeHistogramSample, formatOpenMetricsFloat, type NativeHistogramInput } from '../../model/histogram.js';
import { normalizeLabels, type Label } from '../../model/labels.js';
import { type MetricType } from '../../model/metadata.js';
import { createSample, type Sample } from '../../model/sample.js';
import { type RawMetric, type RawTimestamp, maxSamples, type RawExemplar, type RawHistogram, type PrometheusProtoOptions, type HistogramMode, type RawClassicBucket, type RawMetricFamily } from './types.js';
import { timestampMilliseconds } from './primitives.js';

export function metricLabels(name: string, labels: readonly Label[], additional: readonly Label[] = []): readonly Label[] {
  return normalizeLabels([{ name: '__name__', value: name }, ...labels, ...additional]);
}

export function metricTimestamp(metric: RawMetric, fallback: number, honorTimestamps: boolean): number {
  return honorTimestamps ? metric.timestamp ?? fallback : fallback;
}

export function metricStartTimestamp(value: RawTimestamp | undefined): number | undefined {
  return value === undefined ? undefined : timestampMilliseconds(value, 'Prometheus protobuf created timestamp');
}

export function addSample(samples: Sample[], sample: Sample): void {
  samples.push(sample);
  if (samples.length > maxSamples) {throw new RangeError('Prometheus protobuf scrape exceeds the sample limit');}
}

export function addExemplar(
  exemplars: Exemplar[],
  raw: RawExemplar,
  seriesLabels: readonly Label[],
  fallbackTimestamp: number,
): void {
  exemplars.push(createExemplar({
    seriesLabels,
    labels: raw.labels,
    value: raw.value,
    timestamp: raw.timestamp ?? fallbackTimestamp,
  }));
  if (exemplars.length > maxSamples) {throw new RangeError('Prometheus protobuf scrape exceeds the exemplar limit');}
}

export function histogramInput(histogram: RawHistogram, familyType: MetricType): NativeHistogramInput {
  const floating = histogram.countFloat > 0 || histogram.zeroCountFloat > 0
    || histogram.negativeCounts.length > 0 || histogram.positiveCounts.length > 0;
  if (floating && (histogram.negativeDeltas.length > 0 || histogram.positiveDeltas.length > 0)) {
    throw new TypeError('Prometheus protobuf histogram mixes integer and floating point bucket counts');
  }
  const common = {
    schema: histogram.schema,
    sum: histogram.sum,
    zeroThreshold: histogram.zeroThreshold,
    negativeSpans: histogram.negativeSpans,
    positiveSpans: histogram.positiveSpans,
    counterResetHint: familyType === 'gaugehistogram' ? 'gauge' as const : 'unknown' as const,
  };
  return floating
    ? {
      representation: 'float',
      ...common,
      count: histogram.countFloat > 0 ? histogram.countFloat : Number(histogram.count),
      zeroCount: histogram.zeroCountFloat > 0 ? histogram.zeroCountFloat : Number(histogram.zeroCount),
      negativeCounts: histogram.negativeCounts,
      positiveCounts: histogram.positiveCounts,
      customValues: [],
    }
    : {
      representation: 'integer',
      ...common,
      count: histogram.count,
      zeroCount: histogram.zeroCount,
      negativeDeltas: histogram.negativeDeltas,
      positiveDeltas: histogram.positiveDeltas,
      customValues: [],
    };
}

// Matches Prometheus: spans, a positive zero threshold or zero-bucket
// observations mark a native histogram; other fields alone do not.
function isNativeHistogram(histogram: RawHistogram): boolean {
  return histogram.positiveSpans.length > 0
    || histogram.negativeSpans.length > 0
    || histogram.zeroThreshold > 0
    || histogram.zeroCount > 0n
    || histogram.zeroCountFloat > 0;
}

export function histogramMode(histogram: RawHistogram, options: PrometheusProtoOptions): HistogramMode {
  if (!isNativeHistogram(histogram)) {return 'classic';}
  if (options.scrapeNativeHistograms) {
    const hasClassicBuckets = histogram.buckets.some((bucket) => bucket.upperBound !== Infinity);
    if (!hasClassicBuckets) {return 'native';}
    return options.alwaysScrapeClassicHistograms ? 'both' : 'native';
  }
  return 'classic';
}

export function addClassicHistogram(
  samples: Sample[],
  exemplars: Exemplar[],
  name: string,
  labels: readonly Label[],
  histogram: RawHistogram,
  timestamp: number,
  startTimestamp: number | undefined,
): void {
  const count = histogram.countFloat > 0 ? histogram.countFloat : Number(histogram.count);
  const buckets: readonly RawClassicBucket[] = histogram.buckets.some(({ upperBound }) => upperBound === Infinity)
    ? histogram.buckets
    : [
      ...histogram.buckets,
      Object.freeze({
        count: histogram.count,
        countFloat: histogram.countFloat,
        upperBound: Infinity,
      }),
    ];
  for (const bucket of buckets) {
    const bucketLabels = metricLabels(`${name}_bucket`, labels, [{ name: 'le', value: formatOpenMetricsFloat(bucket.upperBound) }]);
    addSample(samples, createSample({
      labels: bucketLabels,
      timestamp,
      ...(startTimestamp === undefined ? {} : { startTimestamp }),
      value: bucket.countFloat > 0 ? bucket.countFloat : Number(bucket.count),
    }));
    if (bucket.exemplar) {addExemplar(exemplars, bucket.exemplar, bucketLabels, timestamp);}
  }
  addSample(samples, createSample({
    labels: metricLabels(`${name}_sum`, labels),
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value: histogram.sum,
  }));
  addSample(samples, createSample({
    labels: metricLabels(`${name}_count`, labels),
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value: count,
  }));
}

export function decodeCounterMetric(
  samples: Sample[],
  exemplars: Exemplar[],
  family: RawMetricFamily,
  metric: RawMetric,
  timestamp: number,
  options: PrometheusProtoOptions,
): void {
  if (!metric.counter) {throw new TypeError(`Prometheus protobuf counter family ${JSON.stringify(family.name)} has no counter value`);}
  const labels = metricLabels(family.name, metric.labels);
  const startTimestamp = options.parseStartTimestamps
    ? metricStartTimestamp(metric.counter.createdTimestamp)
    : undefined;
  addSample(samples, createSample({
    labels,
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value: metric.counter.value,
  }));
  for (const exemplar of metric.counter.exemplars) {addExemplar(exemplars, exemplar, labels, timestamp);}
}

export function decodeGaugeMetric(
  samples: Sample[],
  family: RawMetricFamily,
  metric: RawMetric,
  timestamp: number,
): void {
  const value = family.type === 'gauge' ? metric.gauge : metric.untyped;
  if (value === undefined) {throw new TypeError(`Prometheus protobuf ${family.type} family ${JSON.stringify(family.name)} has no value`);}
  addSample(samples, createSample({ labels: metricLabels(family.name, metric.labels), timestamp, value }));
}

export function decodeSummaryMetric(
  samples: Sample[],
  family: RawMetricFamily,
  metric: RawMetric,
  timestamp: number,
  options: PrometheusProtoOptions,
): void {
  if (!metric.summary) {throw new TypeError(`Prometheus protobuf summary family ${JSON.stringify(family.name)} has no summary value`);}
  const startTimestamp = options.parseStartTimestamps
    ? metricStartTimestamp(metric.summary.createdTimestamp)
    : undefined;
  for (const quantile of metric.summary.quantiles) {
    addSample(samples, createSample({
      labels: metricLabels(family.name, metric.labels, [{ name: 'quantile', value: formatOpenMetricsFloat(quantile.quantile) }]),
      timestamp,
      ...(startTimestamp === undefined ? {} : { startTimestamp }),
      value: quantile.value,
    }));
  }
  addSample(samples, createSample({
    labels: metricLabels(`${family.name}_sum`, metric.labels),
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value: metric.summary.sum,
  }));
  addSample(samples, createSample({
    labels: metricLabels(`${family.name}_count`, metric.labels),
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    value: Number(metric.summary.count),
  }));
}

export function decodeHistogramMetric(
  samples: Sample[],
  exemplars: Exemplar[],
  family: RawMetricFamily,
  metric: RawMetric,
  timestamp: number,
  options: PrometheusProtoOptions,
): void {
  if (!metric.histogram) {throw new TypeError(`Prometheus protobuf histogram family ${JSON.stringify(family.name)} has no histogram value`);}
  const histogram = metric.histogram;
  const startTimestamp = options.parseStartTimestamps
    ? metricStartTimestamp(histogram.createdTimestamp)
    : undefined;
  const mode = histogramMode(histogram, options);
  if (mode === 'native' || mode === 'both') {
    const labels = metricLabels(family.name, metric.labels);
    const nativeHistogram = applyNativeHistogramScrapeLimits(histogramInput(histogram, family.type), {
      bucketLimit: options.nativeHistogramBucketLimit ?? 0,
      minBucketFactor: options.nativeHistogramMinBucketFactor ?? 0,
      ...(options.maxNativeHistogramSchema === undefined ? {} : { maxSchema: options.maxNativeHistogramSchema }),
    });
    addSample(samples, createNativeHistogramSample({
      labels,
      timestamp,
      ...(startTimestamp === undefined ? {} : { startTimestamp }),
      histogram: nativeHistogram,
    }));
    for (const exemplar of histogram.exemplars) {addExemplar(exemplars, exemplar, labels, timestamp);}
  }
  if (mode === 'classic' || mode === 'both') {
    addClassicHistogram(samples, exemplars, family.name, metric.labels, histogram, timestamp, startTimestamp);
  }
}

export function decodeMetric(
  samples: Sample[],
  exemplars: Exemplar[],
  family: RawMetricFamily,
  metric: RawMetric,
  options: PrometheusProtoOptions,
): void {
  const timestamp = metricTimestamp(metric, options.timestamp, options.honorTimestamps ?? true);
  if (family.type === 'counter') {decodeCounterMetric(samples, exemplars, family, metric, timestamp, options); return;}
  if (family.type === 'gauge' || family.type === 'unknown') {decodeGaugeMetric(samples, family, metric, timestamp); return;}
  if (family.type === 'summary') {decodeSummaryMetric(samples, family, metric, timestamp, options); return;}
  decodeHistogramMetric(samples, exemplars, family, metric, timestamp, options);
}

export { formatPrometheusFloat } from '../../model/sample.js';
