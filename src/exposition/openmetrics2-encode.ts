import { nativeHistogramFields, reconstructHistograms, reconstructSummaries, type OutputPoint } from './openmetrics2-reconstruction.js';
import { labelsFingerprint, normalizeLabels, type Label } from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import type { MetricMetadata, MetricType } from '../model/metadata.js';
import { formatPrometheusFloat, isNativeHistogramSample, type Sample } from '../model/sample.js';

export const OPENMETRICS2_CONTENT_TYPE = 'application/openmetrics-text; version=2.0.0; charset=utf-8';

export type OpenMetrics2EncodeOptions = Readonly<{
  samples: readonly Sample[];
  exemplars?: readonly Exemplar[];
  metadata?: readonly MetricMetadata[];
  externalLabels?: Readonly<Record<string, string>>;
}>;

type EncodedMetric = {
  name: string;
  type: MetricType;
  metadata: MetricMetadata | undefined;
  conflictingTypes: boolean;
  samples: OutputPoint[];
};



const metricNamePattern = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/u;
const labelNamePattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;
const scalarTypes = new Set<MetricType>(['unknown', 'counter', 'gauge', 'info', 'stateset']);

function encodeName(name: string, pattern: RegExp): string {
  return pattern.test(name) ? name : quotedString(name);
}

function quotedString(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
}

function timestampSeconds(timestampMs: number): string {
  const timestamp = BigInt(timestampMs);
  const negative = timestamp < 0n;
  const absolute = negative ? -timestamp : timestamp;
  const seconds = absolute / 1_000n;
  const fractionalMs = String(absolute % 1_000n).padStart(3, '0');
  return `${negative ? '-' : ''}${seconds}.${fractionalMs}`;
}

function metadataKey(metadata: MetricMetadata): string {
  return JSON.stringify([metadata.type, metadata.help, metadata.unit]);
}

function uniqueMetadata(candidates: readonly MetricMetadata[]): MetricMetadata | undefined {
  const unique = new Map(candidates.map((candidate) => [metadataKey(candidate), candidate]));
  return unique.size === 1 ? unique.values().next().value as MetricMetadata : undefined;
}

function metadataForMetric(name: string, metadata: ReadonlyMap<string, readonly MetricMetadata[]>): MetricMetadata | undefined {
  const exact = metadata.get(name) ?? [];
  if (exact.length > 0) {return uniqueMetadata(exact);}
  if (!name.endsWith('_total')) {return undefined;}
  return uniqueMetadata((metadata.get(name.slice(0, -'_total'.length)) ?? [])
    .filter((entry) => entry.type === 'counter'));
}

function metricType(sample: Exclude<Sample, { kind: 'histogram' }>, metadata: MetricMetadata | undefined): MetricType {
  if (!metadata || !scalarTypes.has(metadata.type)) {return 'unknown';}
  if (metadata.type === 'counter' && Number.isNaN(sample.value)) {return 'unknown';}
  if (metadata.type === 'info' && sample.value !== 1) {return 'unknown';}
  if (metadata.type === 'stateset' && (sample.value !== 0 && sample.value !== 1
    || !sample.labels.some(({ name, value }) => name === metadata.metricFamilyName && value !== ''))) {return 'unknown';}
  return metadata.type;
}

function outputLabels(seriesLabels: readonly Label[], externalLabels: Readonly<Record<string, string>>): readonly Label[] {
  const labels = new Map(seriesLabels
    .filter(({ name }) => name !== '__name__')
    .map(({ name, value }) => [name, value]));
  const globals = Object.entries(externalLabels).filter(([name]) => name !== '__name__');
  if (!globals.some(([name]) => name === 'instance')) {globals.push(['instance', '']);}
  for (const [name, value] of globals) { if (!labels.has(name)) { labels.set(name, value); } }
  return normalizeLabels([...labels].map(([name, value]) => ({ name, value })));
}

function metricAndLabels(name: string, labels: readonly Label[]): string {
  const labelSet = labels.map(({ name: label, value }) =>
    `${encodeName(label, labelNamePattern)}=${quotedString(value)}`).join(',');
  if (metricNamePattern.test(name)) { return `${name}{${labelSet}}`; }
  return `{${quotedString(name)},${labelSet}}`;
}

function escapeHelp(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

function formatExemplar(exemplar: Exemplar): string {
  const labels = exemplar.labels.map(({ name, value }) =>
    `${encodeName(name, labelNamePattern)}=${quotedString(value)}`).join(',');
  return ` # {${labels}} ${formatPrometheusFloat(exemplar.value)} ${timestampSeconds(exemplar.timestamp)}`;
}

function exemplarAssignments(samples: readonly Sample[], exemplars: readonly Exemplar[]): ReadonlyMap<Sample, readonly Exemplar[]> {
  const samplesBySeries = new Map<string, Sample[]>();
  for (const sample of samples) {
    const key = labelsFingerprint(sample.labels);
    const series = samplesBySeries.get(key) ?? [];
    series.push(sample);
    samplesBySeries.set(key, series);
  }
  for (const series of samplesBySeries.values()) {series.sort((left, right) => left.timestamp - right.timestamp);}
  const exemplarsBySeries = new Map<string, Exemplar[]>();
  for (const exemplar of exemplars) {
    const key = labelsFingerprint(exemplar.seriesLabels);
    const series = exemplarsBySeries.get(key) ?? [];
    series.push(exemplar);
    exemplarsBySeries.set(key, series);
  }
  const assigned = new Map<Sample, Exemplar[]>();
  for (const [key, seriesExemplars] of exemplarsBySeries) {
    const series = samplesBySeries.get(key);
    if (!series?.length) {continue;}
    for (const exemplar of seriesExemplars) {
      let low = 0;
      let high = series.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (series[middle]!.timestamp < exemplar.timestamp) {low = middle + 1;}
        else {high = middle;}
      }
      const before = series[low - 1];
      const after = series[low];
      let nearest: typeof before;
      if (!before) {
        nearest = after!;
      } else if (!after) {
        nearest = before;
      } else if (Math.abs(before.timestamp - exemplar.timestamp) <= Math.abs(after.timestamp - exemplar.timestamp)) {
        nearest = before;
      } else {
        nearest = after;
      }
      const entries = assigned.get(nearest) ?? [];
      entries.push(exemplar);
      assigned.set(nearest, entries);
    }
  }
  return assigned;
}











function sampleType(sample: Sample, metadata: MetricMetadata | undefined): MetricType {
  if (!isNativeHistogramSample(sample)) {return metricType(sample, metadata);}
  return sample.histogram.counterResetHint === 'gauge' || metadata?.type === 'gaugehistogram' ? 'gaugehistogram' : 'histogram';
}

function sampleMetricName(sample: Sample): string | undefined {
  return sample.labels.find(({ name }) => name === '__name__')?.value;
}





















function renderSample(
  point: OutputPoint,
  familyType: MetricType,
): string {
  const { name, labels, sample, type: sampleMetricType, valueOverride, exemplars } = point;
  const histogram = isNativeHistogramSample(sample);
  const gaugeHistogram = histogram
    && (sample.histogram.counterResetHint === 'gauge' || sampleMetricType === 'gaugehistogram');
  const value = valueOverride ?? (histogram
    ? nativeHistogramFields(sample, gaugeHistogram)
    : formatPrometheusFloat(sample.value));
  const startTimestamp = sample.startTimestamp !== undefined
    && (familyType === 'counter' || familyType === 'histogram' || familyType === 'summary'
      || (familyType === 'unknown' && histogram && sampleMetricType === 'histogram')
      || (familyType === 'unknown' && sampleMetricType === 'summary' && valueOverride !== undefined))
    ? ` st@${timestampSeconds(sample.startTimestamp)}`
    : '';
  return `${metricAndLabels(name, labels)} ${value} ${timestampSeconds(sample.timestamp)}${startTimestamp}${exemplars.map(formatExemplar).join('')}`;
}

export function encodeOpenMetrics2(options: OpenMetrics2EncodeOptions): string {
  const samples = options.samples.filter((sample) => !sample.stale);
  const metadataByName = new Map<string, MetricMetadata[]>();
  for (const entry of options.metadata ?? []) {
    const family = metadataByName.get(entry.metricFamilyName) ?? [];
    family.push(entry);
    metadataByName.set(entry.metricFamilyName, family);
  }
  const exemplars = exemplarAssignments(samples, options.exemplars ?? []);
  const summaryPoints = reconstructSummaries(samples, metadataByName, exemplars);
  const histogramPoints = reconstructHistograms(samples, metadataByName, exemplars, summaryPoints.consumed);
  const consumed = histogramPoints.consumed;
  const metrics = new Map<string, EncodedMetric>();
  const points: OutputPoint[] = [
    ...summaryPoints.points,
    ...histogramPoints.points,
    ...samples.filter((sample) => !consumed.has(sample)).flatMap((sample) => {
      const name = sampleMetricName(sample);
      if (!name) {return [];}
      const metadata = metadataForMetric(name, metadataByName);
      return [Object.freeze({
        name,
        sample,
        labels: sample.labels,
        type: sampleType(sample, metadata),
        metadata,
        exemplars: exemplars.get(sample) ?? Object.freeze([]),
      })];
    }),
  ];
  for (const point of points) {
    const { name, type, metadata } = point;
    const existing = metrics.get(name);
    if (!existing) {
      metrics.set(name, {
        name,
        type,
        metadata,
        conflictingTypes: false,
        samples: [Object.freeze({ ...point, labels: outputLabels(point.labels, options.externalLabels ?? {}) })],
      });
      continue;
    }
    if (existing.type !== type) {
      existing.type = 'unknown';
      existing.metadata = undefined;
      existing.conflictingTypes = true;
    } else if (!existing.conflictingTypes) {
      if (existing.metadata === undefined) {existing.metadata = metadata;}
    }
    existing.samples.push(Object.freeze({ ...point, labels: outputLabels(point.labels, options.externalLabels ?? {}) }));
  }

  const lines: string[] = [];
  for (const metric of [...metrics.values()].sort((left, right) => left.name.localeCompare(right.name))) {
    const type = metric.conflictingTypes ? 'unknown' : metric.type;
    const metadata = metric.metadata;
    if (metadata?.help) {lines.push(`# HELP ${encodeName(metric.name, metricNamePattern)} ${escapeHelp(metadata.help)}`);}
    lines.push(`# TYPE ${encodeName(metric.name, metricNamePattern)} ${type}`);
    if (metadata?.unit && type !== 'info' && type !== 'stateset' && /^[a-zA-Z0-9_:]+$/u.test(metadata.unit)) {
      lines.push(`# UNIT ${encodeName(metric.name, metricNamePattern)} ${metadata.unit}`);
    }
    metric.samples.sort((left, right) => left.sample.timestamp - right.sample.timestamp);
    for (const point of metric.samples) {
      lines.push(renderSample(point, type));
    }
  }
  lines.push('# EOF');
  return lines.join('\n');
}
