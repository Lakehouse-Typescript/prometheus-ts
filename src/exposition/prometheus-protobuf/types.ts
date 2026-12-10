import { type Exemplar } from '../../model/exemplar.js';
import { type HistogramSpan } from '../../model/histogram.js';
import { type Label, type MetricNameValidationScheme } from '../../model/labels.js';
import { type MetricMetadata, type MetricType } from '../../model/metadata.js';
import { type Sample } from '../../model/sample.js';

export const maxMetricFamilies = 100_000;

export const maxMetrics = 1_000_000;

export const maxSamples = 1_000_000;

export const maxLabelsPerMetric = 10_000;

export const maxBucketsPerSide = 1_000_000;

export type PrometheusProtoOptions = Readonly<{
  timestamp: number;
  metricNameValidationScheme?: MetricNameValidationScheme;
  honorTimestamps?: boolean;
  scrapeNativeHistograms?: boolean;
  alwaysScrapeClassicHistograms?: boolean;
  parseStartTimestamps?: boolean;
  nativeHistogramBucketLimit?: number;
  nativeHistogramMinBucketFactor?: number;
  maxNativeHistogramSchema?: number;
}>;

export type ParsedPrometheusProto = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
  explicitTimestampSeries: readonly string[];
}>;

export type RawExemplar = Readonly<{
  labels: readonly Label[];
  value: number;
  timestamp?: number;
}>;

export type RawTimestamp = Readonly<{ seconds: bigint; nanos: number }>;

export type RawQuantile = Readonly<{ quantile: number; value: number }>;

export type RawCounter = Readonly<{ value: number; createdTimestamp?: RawTimestamp; exemplars: readonly RawExemplar[] }>;

export type RawSummary = Readonly<{
  count: bigint;
  sum: number;
  quantiles: readonly RawQuantile[];
  createdTimestamp?: RawTimestamp;
}>;

export type RawClassicBucket = Readonly<{
  count: bigint;
  countFloat: number;
  upperBound: number;
  exemplar?: RawExemplar;
}>;

export type RawHistogram = Readonly<{
  count: bigint;
  countFloat: number;
  sum: number;
  buckets: readonly RawClassicBucket[];
  native: boolean;
  schema: number;
  zeroThreshold: number;
  zeroCount: bigint;
  zeroCountFloat: number;
  negativeSpans: readonly HistogramSpan[];
  negativeDeltas: readonly bigint[];
  negativeCounts: readonly number[];
  positiveSpans: readonly HistogramSpan[];
  positiveDeltas: readonly bigint[];
  positiveCounts: readonly number[];
  createdTimestamp?: RawTimestamp;
  exemplars: readonly RawExemplar[];
}>;

export type RawMetric = Readonly<{
  labels: readonly Label[];
  timestamp?: number;
  gauge?: number;
  counter?: RawCounter;
  summary?: RawSummary;
  untyped?: number;
  histogram?: RawHistogram;
}>;

export type RawMetricFamily = Readonly<{
  name: string;
  help: string;
  type: MetricType;
  unit: string;
  metrics: readonly RawMetric[];
}>;

export type HistogramMode = 'native' | 'classic' | 'both';
