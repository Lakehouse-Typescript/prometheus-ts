import type { Exemplar } from '../model/exemplar.js';
import type { NativeHistogramInput } from '../model/histogram.js';
import type { Label, MetricNameValidationScheme } from '../model/labels.js';
import type { MetricMetadata, MetricType } from '../model/metadata.js';
import type { Sample } from '../model/sample.js';

export type OpenMetrics2Options = Readonly<{
  timestamp: number;
  honorTimestamps?: boolean;
  requireSampleTimestamps?: boolean;
  metricNameValidationScheme?: MetricNameValidationScheme;
  parseStartTimestamps?: boolean;
  scrapeNativeHistograms?: boolean;
  alwaysScrapeClassicHistograms?: boolean;
  nativeHistogramBucketLimit?: number;
  nativeHistogramMinBucketFactor?: number;
}>;

export type ParsedOpenMetrics2 = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
  explicitTimestampSeries: readonly string[];
}>;

export type ParsedLabelSet = Readonly<{
  labels: readonly Label[];
  metricName?: string;
  next: number;
}>;

export type ParsedLine = Readonly<{
  metricName: string;
  labels: readonly Label[];
  value: string;
  next: number;
}>;

export type ExemplarLine = Readonly<{
  labels: readonly Label[];
  value: number;
  timestamp: number;
}>;

export type ClassicBucket = Readonly<{
  bound: number;
  boundText: string;
  count: number;
}>;

export type NativeHistogramFields = Readonly<{
  input: NativeHistogramInput;
}>;

export type FamilyMetadata = {
  type?: MetricType;
  help?: string;
  unit?: string;
};

export type OpenMetrics2ParserState = {
  options: OpenMetrics2Options;
  validationScheme: MetricNameValidationScheme;
  timestamp: number;
  honorTimestamps: boolean;
  samples: Sample[];
  exemplars: Exemplar[];
  explicitTimestampSeries: Set<string>;
  familyMetadata: Map<string, FamilyMetadata>;
  metadataDeclaredFamilies: Set<string>;
  seenFamilies: Set<string>;
  activeFamily: string | undefined;
  activeFamilyHasSamples: boolean;
  endMarkerSeen: boolean;
  trailingBlankAfterEndMarkerLine: number | undefined;
  lineNumber: number;
};

export type OpenMetrics2SampleTime = Readonly<{
  timestamp: number;
  startTimestamp: number | undefined;
  explicitTimestamp: boolean;
}>;

export type OpenMetrics2HistogramParts = Readonly<{
  fields: ReadonlyMap<string, string>;
  count: number;
  sum: number;
  native: boolean;
  buckets: readonly ClassicBucket[];
}>;

export const realNumberPattern = /^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$/u;

export const integerPattern = /^\+?\d+$/u;

export const metricNamePattern = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/u;

export const labelNamePattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;

export const compositeFieldOrder = Object.freeze([
  'count', 'gcount', 'sum', 'gsum', 'schema', 'zero_threshold', 'zero_count',
  'negative_spans', 'negative_buckets', 'positive_spans', 'positive_buckets', 'bucket', 'quantile',
]);

export const maxUint64 = (1n << 64n) - 1n;

export const minInt64 = -(1n << 63n);

export const maxInt64 = (1n << 63n) - 1n;
