import { normalizeLabels, validateMetricName, type Label } from './labels.js';

export type MetricType =
  | 'unknown'
  | 'counter'
  | 'gauge'
  | 'histogram'
  | 'gaugehistogram'
  | 'summary'
  | 'info'
  | 'stateset';

export type MetricMetadata = Readonly<{
  metricFamilyName: string;
  type: MetricType;
  help: string;
  unit: string;
}>;

export type MetricMetadataSource = 'scrape' | 'remote_write' | 'otlp' | 'rule';

export type StoredMetricMetadata = Readonly<{
  metadata: MetricMetadata;
  source: MetricMetadataSource;
}>;

export const METRIC_TYPES: readonly MetricType[] = Object.freeze([
  'unknown', 'counter', 'gauge', 'histogram', 'gaugehistogram', 'summary', 'info', 'stateset',
]);

export function metricTypeFromNumber(value: number): MetricType {
  const type = METRIC_TYPES[value];
  if (!type) {throw new RangeError(`Unsupported metric metadata type ${value}`);}
  return type;
}

export function metricTypeToNumber(value: MetricType): number {
  return METRIC_TYPES.indexOf(value);
}

export function createMetricMetadata(input: MetricMetadata): MetricMetadata {
  validateMetricName(input.metricFamilyName);
  if (!METRIC_TYPES.includes(input.type)) {throw new TypeError(`Unsupported metric metadata type ${input.type}`);}
  if (typeof input.help !== 'string' || typeof input.unit !== 'string') {
    throw new TypeError('Metric metadata help and unit must be strings');
  }
  return Object.freeze({
    metricFamilyName: input.metricFamilyName,
    type: input.type,
    help: input.help,
    unit: input.unit,
  });
}

export function addMetricTypeAndUnitLabels(
  labels: readonly Label[],
  metadata: Pick<MetricMetadata, 'type' | 'unit'> | undefined,
): readonly Label[] {
  if (!metadata || (metadata.type === 'unknown' && metadata.unit === '')) {return labels;}
  const output = labels.filter(({ name }) => name !== '__type__' && name !== '__unit__');
  if (metadata.type !== 'unknown') {output.push(Object.freeze({ name: '__type__', value: metadata.type }));}
  if (metadata.unit !== '') {output.push(Object.freeze({ name: '__unit__', value: metadata.unit }));}
  return normalizeLabels(output);
}

export function createStoredMetricMetadata(input: StoredMetricMetadata): StoredMetricMetadata {
  if (input.source !== 'scrape' && input.source !== 'remote_write' && input.source !== 'otlp' && input.source !== 'rule') {
    throw new TypeError('Unsupported metric metadata source');
  }
  return Object.freeze({ metadata: createMetricMetadata(input.metadata), source: input.source });
}
