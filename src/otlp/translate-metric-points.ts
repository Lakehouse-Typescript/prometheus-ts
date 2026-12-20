import { createExemplar, type Exemplar } from '../model/exemplar.js';
import { labelsFingerprint, type Label } from '../model/labels.js';
import { addMetricTypeAndUnitLabels, type MetricMetadata } from '../model/metadata.js';
import { createSample, createStoredSample, formatPrometheusFloat, type Sample } from '../model/sample.js';
import type { OtlpConfig } from '../config/index.js';
import {
  appendExemplars,
  isStale,
  makeFloatSample,
  pointLabels,
  startTimestampMilliseconds,
  timestampMilliseconds,
  toNumber,
  type OtlpResourceLabels,
} from './translate-common.js';
import { nativeHistogramSample, translateHistogramPoint } from './translate-histogram.js';
import type {
  OtlpExponentialHistogramPoint,
  OtlpHistogramPoint,
  OtlpMetric,
  OtlpNumberPoint,
  OtlpSummaryPoint,
} from './types.js';

export type OtlpMetricNames = Readonly<{ familyName: string; metricName: string }>;

type OtlpPoint = OtlpNumberPoint | OtlpHistogramPoint | OtlpExponentialHistogramPoint | OtlpSummaryPoint;
type PointTranslator = (samples: Sample[], exemplars: Exemplar[]) => void;

export type OtlpMetricPointContext = Readonly<{
  resourceLabels: OtlpResourceLabels;
  scopeLabels: ReadonlyMap<string, string>;
  config: OtlpConfig;
  getPointRejection?: ((point: object) => string | undefined) | undefined;
  enableNativeDeltaIngestion: boolean;
  enableTypeAndUnitLabels: boolean;
  samples: Sample[];
  exemplars: Exemplar[];
  rejectedMessages: string[];
}>;

function recordPointError(errors: string[], error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (!errors.includes(message) && errors.length < 5) {errors.push(message);}
}

function applyTypeLabels(
  samples: Sample[],
  exemplars: Exemplar[],
  metadata: MetricMetadata,
): void {
  const labelsBySource = new Map<string, readonly Label[]>();
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    const labels = addMetricTypeAndUnitLabels(sample.labels, metadata);
    if (labels !== sample.labels) {labelsBySource.set(labelsFingerprint(sample.labels), labels);}
    if (labels !== sample.labels) {
      samples[index] = createStoredSample({ ...sample, labels });
    }
  }
  for (let index = 0; index < exemplars.length; index += 1) {
    const exemplar = exemplars[index]!;
    const seriesLabels = labelsBySource.get(labelsFingerprint(exemplar.seriesLabels));
    if (seriesLabels) {exemplars[index] = createExemplar({ ...exemplar, seriesLabels });}
  }
}

function processPoint(
  point: OtlpPoint,
  translate: PointTranslator,
  interval: boolean,
  context: OtlpMetricPointContext,
  metadata: MetricMetadata,
): boolean {
  const pointSamples: Sample[] = [];
  const pointExemplars: Exemplar[] = [];
  try {
    const rejection = context.getPointRejection?.(point);
    if (rejection) {throw new TypeError(rejection);}
    if (point.timeUnixNano === 0n) {throw new RangeError('OTLP datapoint timeUnixNano must be set');}
    if (interval && !isStale(point.flags) && point.startTimeUnixNano !== 0n && point.startTimeUnixNano > point.timeUnixNano) {
      throw new RangeError('OTLP datapoint startTimeUnixNano must not be later than timeUnixNano');
    }
    translate(pointSamples, pointExemplars);
    if (context.enableTypeAndUnitLabels) {applyTypeLabels(pointSamples, pointExemplars, metadata);}
    for (const sample of pointSamples) {context.samples.push(sample);}
    for (const exemplar of pointExemplars) {context.exemplars.push(exemplar);}
    return true;
  } catch (error) {
    recordPointError(context.rejectedMessages, error);
    return false;
  }
}

function forEachPoint<T>(points: readonly T[], callback: (point: T) => void): void {
  for (const point of points) {callback(point);}
}

function rejectDeltaTemporality(
  kind: 'sum' | 'histogram' | 'exponentialHistogram',
): TypeError {
  let dataType = 'exponential histograms';
  if (kind === 'sum') {dataType = 'sums';}
  else if (kind === 'histogram') {dataType = 'histograms';}
  return new TypeError(`Delta OTLP ${dataType} require --enable-feature=otlp-native-delta-ingestion or --enable-feature=otlp-deltatocumulative`);
}

export function processMetricPoints(
  metric: OtlpMetric,
  names: OtlpMetricNames,
  metadata: MetricMetadata,
  context: OtlpMetricPointContext,
): number {
  const { data } = metric;
  const isNativeDelta = context.enableNativeDeltaIngestion
    && (data.kind === 'sum' || data.kind === 'histogram' || data.kind === 'exponentialHistogram')
    && data.aggregationTemporality === 1;
  let rejectedDataPoints = 0;
  const process = (point: OtlpPoint, translate: PointTranslator, interval = true): void => {
    if (!processPoint(point, translate, interval, context, metadata)) {rejectedDataPoints += 1;}
  };

  switch (data.kind) {
    case 'gauge':
      forEachPoint(data.dataPoints, (point) => process(point, (samples, exemplars) => {
        translateNumberPoint(samples, exemplars, names, point, context, false);
      }, false));
      break;
    case 'sum':
      forEachPoint(data.dataPoints, (point) => process(point, (samples, exemplars) => {
        validateMetricTemporality(data.kind, data.aggregationTemporality, isNativeDelta, context.enableNativeDeltaIngestion);
        translateNumberPoint(samples, exemplars, names, point, context);
      }));
      break;
    case 'histogram':
      forEachPoint(data.dataPoints, (point) => process(point, (samples, exemplars) => {
        validateMetricTemporality(data.kind, data.aggregationTemporality, isNativeDelta, context.enableNativeDeltaIngestion);
        translateHistogramPoint(samples, exemplars, names, point, context.resourceLabels, context.scopeLabels, context.config);
      }));
      break;
    case 'exponentialHistogram':
      forEachPoint(data.dataPoints, (point) => process(point, (samples, exemplars) => {
        validateMetricTemporality(data.kind, data.aggregationTemporality, isNativeDelta, context.enableNativeDeltaIngestion);
        const labels = pointLabels(names.familyName, context.resourceLabels, context.scopeLabels, point.attributes, context.config);
        samples.push(nativeHistogramSample(labels, point, 'OTLP ExponentialHistogramDataPoint'));
        if (!isStale(point.flags)) {appendExemplars(exemplars, point.exemplars, labels);}
      }));
      break;
    case 'summary':
      forEachPoint(data.dataPoints, (point) => process(point, (samples) => {
        translateSummaryPoint(samples, names, point, context);
      }));
      break;
  }
  return rejectedDataPoints;
}

function validateMetricTemporality(
  kind: 'sum' | 'histogram' | 'exponentialHistogram',
  aggregationTemporality: number,
  isNativeDelta: boolean,
  enableNativeDeltaIngestion: boolean,
): void {
  if (aggregationTemporality === 1 && !enableNativeDeltaIngestion) {throw rejectDeltaTemporality(kind);}
  if (aggregationTemporality !== 2 && !isNativeDelta) {
    let metricType = 'ExponentialHistogram';
    if (kind === 'sum') {metricType = 'Sum';}
    else if (kind === 'histogram') {metricType = 'Histogram';}
    throw new TypeError(`OTLP ${metricType} aggregationTemporality must be cumulative`);
  }
}

function translateNumberPoint(
  output: Sample[],
  exemplars: Exemplar[],
  names: OtlpMetricNames,
  point: OtlpNumberPoint,
  context: OtlpMetricPointContext,
  includeStartTimestamp = true,
): void {
  if (point.value === undefined && !isStale(point.flags)) {throw new TypeError('OTLP NumberDataPoint is missing a value');}
  const labels = pointLabels(names.metricName, context.resourceLabels, context.scopeLabels, point.attributes, context.config);
  const samplePoint = includeStartTimestamp ? point : { ...point, startTimeUnixNano: 0n };
  output.push(makeFloatSample(labels, samplePoint, point.value ?? Number.NaN, 'OTLP NumberDataPoint'));
  if (!isStale(point.flags)) {appendExemplars(exemplars, point.exemplars, labels);}
}

function translateSummaryPoint(
  output: Sample[],
  names: OtlpMetricNames,
  point: OtlpSummaryPoint,
  context: OtlpMetricPointContext,
): void {
  const timestamp = timestampMilliseconds(point.timeUnixNano, 'OTLP SummaryDataPoint timeUnixNano');
  const stale = isStale(point.flags);
  const startTimestamp = stale ? undefined : startTimestampMilliseconds(point.startTimeUnixNano);
  if (!stale) {validateSummaryPoint(point);}
  const countValue = stale ? Number.NaN : toNumber(point.count, 'OTLP SummaryDataPoint count');
  const sumLabels = pointLabels(`${names.familyName}_sum`, context.resourceLabels, context.scopeLabels, point.attributes, context.config);
  const countLabels = pointLabels(`${names.familyName}_count`, context.resourceLabels, context.scopeLabels, point.attributes, context.config);
  output.push(createSample({ labels: sumLabels, timestamp, ...(startTimestamp === undefined ? {} : { startTimestamp }), value: stale ? Number.NaN : point.sum, ...(stale ? { stale: true } : {}) }));
  output.push(createSample({ labels: countLabels, timestamp, ...(startTimestamp === undefined ? {} : { startTimestamp }), value: countValue, ...(stale ? { stale: true } : {}) }));
  if (!stale) {appendSummaryQuantiles(output, names.metricName, point, timestamp, startTimestamp, context);}
}

function validateSummaryPoint(point: OtlpSummaryPoint): void {
  if (point.count === 0n && point.sum !== 0) {throw new RangeError('OTLP SummaryDataPoint sum must be zero when count is zero');}
  let previousQuantile = -1;
  for (const entry of point.quantiles) {
    if (!Number.isFinite(entry.quantile) || entry.quantile < 0 || entry.quantile > 1 || entry.quantile <= previousQuantile) {
      throw new RangeError('OTLP SummaryDataPoint quantiles must be strictly increasing within [0, 1]');
    }
    if (Number.isNaN(entry.value) || entry.value < 0) {throw new RangeError('OTLP SummaryDataPoint quantile values must be non-negative');}
    previousQuantile = entry.quantile;
  }
}

function appendSummaryQuantiles(
  output: Sample[],
  metricName: string,
  point: OtlpSummaryPoint,
  timestamp: number,
  startTimestamp: number | undefined,
  context: OtlpMetricPointContext,
): void {
  for (const entry of point.quantiles) {
    const labels = pointLabels(metricName, context.resourceLabels, context.scopeLabels, point.attributes, context.config, [
      { name: 'quantile', value: formatPrometheusFloat(entry.quantile) },
    ]);
    output.push(createSample({ labels, timestamp, ...(startTimestamp === undefined ? {} : { startTimestamp }), value: entry.value }));
  }
}
