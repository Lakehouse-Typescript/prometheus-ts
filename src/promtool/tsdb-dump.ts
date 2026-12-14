import { join } from 'node:path';
import { compareLabelSets, labelsFingerprint, labelsToObject, matchesLabels, type LabelMatcher } from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import { nativeHistogramBuckets } from '../model/histogram.js';
import type { StoredMetricMetadata } from '../model/metadata.js';
import { formatPrometheusFloat, isNativeHistogramSample, samplesEqual, type Sample, type TimeSeries } from '../model/sample.js';
import { encodeOpenMetrics2 } from '../exposition/openmetrics2-encode.js';
import { parsePromQL } from '../promql/parser.js';
import { readPrometheusBlock } from '../tsdb/prometheus-block.js';
import { readWriteAheadLog } from '../tsdb/wal.js';
import { listTsdbBlockDirectories } from './tsdb.js';

export type TsdbDumpFormat = 'prom' | 'seriesjson';

type TsdbDumpOptions = Readonly<{
  path?: string;
  minTime?: number;
  maxTime?: number;
  matchers?: readonly string[];
  allowUnquotedUTF8Names?: boolean;
}>;

export type TsdbDumpData = Readonly<{
  series: readonly TimeSeries[];
  exemplars: readonly Exemplar[];
  metadata: readonly StoredMetricMetadata[];
}>;

const legacyLabelName = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;
const legacyMetricName = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/u;

function requireOpenMetrics1MetricName(name: string): string {
  if (!legacyMetricName.test(name)) {
    throw new TypeError(
      `OpenMetrics 1.0 cannot represent metric name ${JSON.stringify(name)}; `
      + 'use --enable-feature=openmetrics2',
    );
  }
  return name;
}

function requireOpenMetrics1LabelName(name: string): string {
  if (!legacyLabelName.test(name)) {
    throw new TypeError(
      `OpenMetrics 1.0 cannot represent label name ${JSON.stringify(name)}; `
      + 'use --enable-feature=openmetrics2',
    );
  }
  return name;
}

function encodeLabelName(name: string): string {
  return legacyLabelName.test(name) ? name : quoteTextString(name);
}

function quoteTextString(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n');
  return `"${escaped}"`;
}

function parseSelector(source: string, allowUnquotedUTF8Names: boolean): readonly LabelMatcher[] {
  const expression = parsePromQL(source, { allowUnquotedUTF8Names });
  if (expression.kind !== 'selector' || expression.rangeMs !== undefined || expression.offsetMs !== 0
    || expression.offsetExpression !== undefined || expression.at !== undefined) {
    throw new TypeError(`TSDB dump selector must be an instant metric selector: ${JSON.stringify(source)}`);
  }
  return expression.matchers;
}

export async function readTsdbDumpData(options: TsdbDumpOptions = {}): Promise<TsdbDumpData> {
  const path = options.path ?? 'data';
  const minTime = options.minTime ?? Number.MIN_SAFE_INTEGER;
  const maxTime = options.maxTime ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(minTime) || !Number.isSafeInteger(maxTime) || minTime > maxTime) {
    throw new RangeError('TSDB dump time bounds must be safe integer milliseconds with minTime <= maxTime');
  }
  const selectorSets = (options.matchers ?? []).map((source) => parseSelector(source, options.allowUnquotedUTF8Names ?? false));
  const selected = (labels: TimeSeries['labels']): boolean => selectorSets.length === 0
    || selectorSets.some((matchers) => matchesLabels(labels, matchers));
  const seriesByLabels = new Map<string, { labels: TimeSeries['labels']; samples: Map<number, Sample> }>();

  const addSample = (sample: Sample): void => {
    if (sample.timestamp < minTime || sample.timestamp > maxTime || !selected(sample.labels)) {return;}
    const key = labelsFingerprint(sample.labels);
    let series = seriesByLabels.get(key);
    if (!series) {
      series = { labels: sample.labels, samples: new Map() };
      seriesByLabels.set(key, series);
    }
    const existing = series.samples.get(sample.timestamp);
    if (existing) {
      if (!samplesEqual(existing, sample)) {
        throw new TypeError(`TSDB contains conflicting samples for ${key} at ${sample.timestamp}`);
      }
      return;
    }
    series.samples.set(sample.timestamp, sample);
  };

  for (const directory of await listTsdbBlockDirectories(path)) {
    const block = await readPrometheusBlock(directory);
    for (const series of block.series) {
      for (const sample of series.samples) {addSample(sample);}
    }
  }
  const wal = await readWriteAheadLog(join(path, 'wal'));
  for (const sample of wal.replay) {addSample(sample);}

  const result = [...seriesByLabels.values()]
    .map(({ labels, samples }) => Object.freeze({
      labels,
      samples: Object.freeze([...samples.values()].sort((left, right) => left.timestamp - right.timestamp)),
    }))
    .filter((series) => series.samples.length > 0)
    .sort((left, right) => compareLabelSets(left.labels, right.labels));
  const metricNames = new Set(result.map((series) => series.labels.find(({ name }) => name === '__name__')?.value)
    .filter((name): name is string => name !== undefined));
  const metadataByFamily = new Map<string, StoredMetricMetadata>();
  for (const metadata of wal.replayMetadata) {
    const family = metadata.metadata.metricFamilyName;
    if ([...metricNames].some((name) => name === family || name.startsWith(`${family}_`))) {
      metadataByFamily.set(family, metadata);
    }
  }
  const exemplars = wal.replayExemplars
    .filter((exemplar) => exemplar.timestamp >= minTime && exemplar.timestamp <= maxTime && selected(exemplar.seriesLabels))
    .sort((left, right) => compareLabelSets(left.seriesLabels, right.seriesLabels)
      || left.timestamp - right.timestamp);
  return Object.freeze({
    series: Object.freeze(result),
    exemplars: Object.freeze(exemplars),
    metadata: Object.freeze([...metadataByFamily.values()].sort((left, right) =>
      left.metadata.metricFamilyName.localeCompare(right.metadata.metricFamilyName))),
  });
}

export async function readTsdbDumpSeries(options: TsdbDumpOptions = {}): Promise<readonly TimeSeries[]> {
  return (await readTsdbDumpData(options)).series;
}

function formatLabels(labels: TimeSeries['labels']): string {
  const entries = labels.map(({ name, value }) => {
    return `${encodeLabelName(name)}=${quoteTextString(value)}`;
  });
  return `{${entries.join(',')}}`;
}

function formatHistogram(sample: Extract<Sample, { kind: 'histogram' }>): string {
  const histogram = sample.histogram;
  const count = histogram.representation === 'integer' ? histogram.count.toString() : formatPrometheusFloat(histogram.count);
  const parts = [`count:${count}`, `sum:${formatPrometheusFloat(histogram.sum)}`];
  for (const bucket of nativeHistogramBuckets(histogram)) {
    if (bucket.count === 0 || bucket.count === 0n) {continue;}
    const left = bucket.lowerInclusive ? '[' : '(';
    const right = bucket.upperInclusive ? ']' : ')';
    const bucketCount = typeof bucket.count === 'bigint' ? bucket.count.toString() : formatPrometheusFloat(bucket.count);
    parts.push(`${left}${formatPrometheusFloat(bucket.lower)},${formatPrometheusFloat(bucket.upper)}${right}:${bucketCount}`);
  }
  return `{${parts.join(', ')}}`;
}

export function formatTsdbDump(series: readonly TimeSeries[], format: TsdbDumpFormat = 'prom'): string {
  if (format === 'seriesjson') {return series.map(({ labels }) => JSON.stringify(labelsToObject(labels))).join('\n');}
  const lines: string[] = [];
  for (const timeSeries of series) {
    const labels = formatLabels(timeSeries.labels);
    for (const sample of timeSeries.samples) {
      const value = isNativeHistogramSample(sample) ? formatHistogram(sample) : formatPrometheusFloat(sample.value);
      lines.push(`${labels} ${value} ${sample.timestamp}`);
    }
  }
  return lines.join('\n');
}

function openMetricsTimestamp(timestampMs: number): string {
  const timestamp = BigInt(timestampMs);
  const negative = timestamp < 0n;
  const absolute = negative ? -timestamp : timestamp;
  const wholeSeconds = absolute / 1_000n;
  const fractionalMs = String(absolute % 1_000n).padStart(3, '0');
  return `${negative ? '-' : ''}${wholeSeconds}.${fractionalMs}`;
}

function openMetricsLabels(labels: TimeSeries['labels']): string {
  const metricName = labels.find(({ name }) => name === '__name__')?.value;
  if (metricName === undefined) {return '';}
  requireOpenMetrics1MetricName(metricName);
  const others = labels.filter(({ name }) => name !== '__name__');
  if (others.length === 0) {return metricName;}
  const labelSet = others
    .map(({ name, value }) =>
      `${requireOpenMetrics1LabelName(name)}=${quoteTextString(value)}`)
    .join(',');
  return `${metricName}{${labelSet}}`;
}

function openMetricsHelp(help: string): string {
  return help.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
}

function exemplarText(exemplar: Exemplar): string {
  const labels = exemplar.labels.map(({ name, value }) =>
    `${requireOpenMetrics1LabelName(name)}=${quoteTextString(value)}`)
    .join(',');
  return ` # {${labels}} ${formatPrometheusFloat(exemplar.value)} ${openMetricsTimestamp(exemplar.timestamp)}`;
}

function assignExemplars(series: TimeSeries, exemplars: readonly Exemplar[]): ReadonlyMap<number, Exemplar> {
  const samples = series.samples.filter((sample) => !isNativeHistogramSample(sample) && !sample.stale);
  const assigned = new Map<number, Exemplar>();
  for (const exemplar of exemplars) {
    if (samples.length === 0) {break;}
    let low = 0;
    let high = samples.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (samples[middle]!.timestamp < exemplar.timestamp) {low = middle + 1;}
      else {high = middle;}
    }
    const before = samples[low - 1];
    const after = samples[low];
    let nearest: typeof before;
    if (!before) {
      nearest = after;
    } else if (!after) {
      nearest = before;
    } else if (Math.abs(before.timestamp - exemplar.timestamp) <= Math.abs(after.timestamp - exemplar.timestamp)) {
      nearest = before;
    } else {
      nearest = after;
    }
    if (nearest && !assigned.has(nearest.timestamp)) {assigned.set(nearest.timestamp, exemplar);}
  }
  return assigned;
}

export function formatTsdbDumpOpenMetrics(data: TsdbDumpData): string {
  const lines: string[] = [];
  for (const { metadata } of data.metadata) {
    const name = requireOpenMetrics1MetricName(metadata.metricFamilyName);
    if (metadata.help.length > 0) {
      lines.push(`# HELP ${name} ${openMetricsHelp(metadata.help)}`);
    }
    lines.push(`# TYPE ${name} ${metadata.type}`);
    if (metadata.unit.length > 0) {
      lines.push(`# UNIT ${name} ${metadata.unit}`);
    }
  }
  const exemplarsBySeries = new Map<string, Exemplar[]>();
  for (const exemplar of data.exemplars) {
    const key = labelsFingerprint(exemplar.seriesLabels);
    const entries = exemplarsBySeries.get(key) ?? [];
    entries.push(exemplar);
    exemplarsBySeries.set(key, entries);
  }
  for (const series of data.series) {
    const metric = openMetricsLabels(series.labels);
    if (!metric) {continue;}
    const assigned = assignExemplars(series, exemplarsBySeries.get(labelsFingerprint(series.labels)) ?? []);
    for (const sample of series.samples) {
      if (isNativeHistogramSample(sample) || sample.stale) {continue;}
      const exemplar = assigned.get(sample.timestamp);
      lines.push(`${metric} ${formatPrometheusFloat(sample.value)} ${openMetricsTimestamp(sample.timestamp)}${exemplar ? exemplarText(exemplar) : ''}`);
    }
  }
  lines.push('# EOF');
  return lines.join('\n');
}

export function formatTsdbDumpOpenMetrics2(data: TsdbDumpData): string {
  return encodeOpenMetrics2({
    samples: data.series.flatMap((series) => series.samples),
    exemplars: data.exemplars,
    metadata: data.metadata.map(({ metadata }) => metadata),
  });
}
