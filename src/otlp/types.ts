export type OtlpAttribute = Readonly<{
  key: string;
  value: unknown;
}>;

export type OtlpExemplar = Readonly<{
  attributes: readonly OtlpAttribute[];
  timeUnixNano: bigint;
  value?: number;
  spanId?: string;
  traceId?: string;
}>;

export type OtlpNumberPoint = Readonly<{
  attributes: readonly OtlpAttribute[];
  startTimeUnixNano: bigint;
  timeUnixNano: bigint;
  flags: number;
  exemplars: readonly OtlpExemplar[];
  value?: number;
}>;

export type OtlpHistogramPoint = Readonly<{
  attributes: readonly OtlpAttribute[];
  startTimeUnixNano: bigint;
  timeUnixNano: bigint;
  count: bigint;
  sum?: number;
  bucketCounts: readonly bigint[];
  explicitBounds: readonly number[];
  flags: number;
  exemplars: readonly OtlpExemplar[];
}>;

export type OtlpExponentialHistogramPoint = Readonly<{
  attributes: readonly OtlpAttribute[];
  startTimeUnixNano: bigint;
  timeUnixNano: bigint;
  count: bigint;
  sum: number;
  scale: number;
  zeroCount: bigint;
  positive: Readonly<{ offset: number; bucketCounts: readonly bigint[] }>;
  negative: Readonly<{ offset: number; bucketCounts: readonly bigint[] }>;
  zeroThreshold: number;
  flags: number;
  exemplars: readonly OtlpExemplar[];
}>;

export type OtlpSummaryPoint = Readonly<{
  attributes: readonly OtlpAttribute[];
  startTimeUnixNano: bigint;
  timeUnixNano: bigint;
  count: bigint;
  sum: number;
  quantiles: readonly Readonly<{ quantile: number; value: number }>[];
  flags: number;
}>;

export type OtlpMetricData =
  | Readonly<{ kind: 'gauge'; dataPoints: readonly OtlpNumberPoint[] }>
  | Readonly<{
      kind: 'sum';
      aggregationTemporality: number;
      isMonotonic: boolean;
      dataPoints: readonly OtlpNumberPoint[];
    }>
  | Readonly<{
      kind: 'histogram';
      aggregationTemporality: number;
      dataPoints: readonly OtlpHistogramPoint[];
    }>
  | Readonly<{
      kind: 'exponentialHistogram';
      aggregationTemporality: number;
      dataPoints: readonly OtlpExponentialHistogramPoint[];
    }>
  | Readonly<{ kind: 'summary'; dataPoints: readonly OtlpSummaryPoint[] }>;

export type OtlpMetric = Readonly<{
  name: string;
  description: string;
  unit: string;
  data: OtlpMetricData;
}>;

export type OtlpScope = Readonly<{
  name: string;
  version: string;
  attributes: readonly OtlpAttribute[];
  schemaUrl: string;
}>;

export type OtlpScopeMetrics = Readonly<{
  scope: OtlpScope;
  schemaUrl: string;
  metrics: readonly OtlpMetric[];
}>;

export type OtlpResourceMetrics = Readonly<{
  resourceAttributes: readonly OtlpAttribute[];
  schemaUrl: string;
  scopeMetrics: readonly OtlpScopeMetrics[];
}>;

export type OtlpRequest = Readonly<{
  resourceMetrics: readonly OtlpResourceMetrics[];
}>;

export type OtlpTranslationResult = Readonly<{
  samples: readonly import('../model/sample.js').Sample[];
  exemplars: readonly import('../model/exemplar.js').Exemplar[];
  metadata: readonly import('../model/metadata.js').MetricMetadata[];
  rejectedDataPoints: number;
  warnings: readonly string[];
}>;
