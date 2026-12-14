import { parsePrometheusTextWithMetadata } from '../exposition/prometheus-text.js';
import type { FloatSample } from '../model/sample.js';
import { matchesPrometheusRegex } from '../util/prometheus-regex.js';
import { badRequest } from './http-errors.js';

type MetricLabel = Readonly<{ name: string; value: string }>;
type ProtoJsonMetricFamily = Readonly<{
  name: string;
  help: string;
  type: 'COUNTER' | 'GAUGE' | 'HISTOGRAM' | 'SUMMARY' | 'UNTYPED';
  metric: readonly Readonly<Record<string, unknown>>[];
}>;

function protoJsonDouble(value: number): number | string {
  if (Number.isNaN(value)) {return 'NaN';}
  if (value === Infinity) {return 'Infinity';}
  if (value === -Infinity) {return '-Infinity';}
  return value;
}

function metricLabels(sample: FloatSample, excludedNames: ReadonlySet<string>): readonly MetricLabel[] {
  return sample.labels
    .filter(({ name }) => name !== '__name__' && !excludedNames.has(name))
    .map(({ name, value }) => ({ name, value }));
}

function metricName(sample: FloatSample): string | undefined {
  return sample.labels.find(({ name }) => name === '__name__')?.value;
}

function metricFamilyType(type: string): ProtoJsonMetricFamily['type'] {
  switch (type) {
    case 'counter': return 'COUNTER';
    case 'gauge': return 'GAUGE';
    case 'histogram': return 'HISTOGRAM';
    case 'summary': return 'SUMMARY';
    default: return 'UNTYPED';
  }
}

function metricValueField(type: ProtoJsonMetricFamily['type']): 'counter' | 'gauge' | 'untyped' {
  if (type === 'COUNTER') {return 'counter';}
  if (type === 'GAUGE') {return 'gauge';}
  return 'untyped';
}

function familySamples(
  familyName: string,
  type: ProtoJsonMetricFamily['type'],
  samples: readonly FloatSample[],
): readonly FloatSample[] {
  if (type === 'COUNTER') {
    const names = new Set([familyName, `${familyName}_total`]);
    return samples.filter((sample) => {
      const name = metricName(sample);
      return name !== undefined && names.has(name);
    });
  }
  if (type === 'HISTOGRAM' || type === 'SUMMARY') {
    const suffixes = type === 'HISTOGRAM' ? ['_bucket', '_sum', '_count'] : ['', '_sum', '_count'];
    const names = new Set(suffixes.map((suffix) => familyName + suffix));
    return samples.filter((sample) => {
      const name = metricName(sample);
      return name !== undefined && names.has(name);
    });
  }
  return samples.filter((sample) => metricName(sample) === familyName);
}

function scalarMetrics(
  familyName: string,
  type: ProtoJsonMetricFamily['type'],
  samples: readonly FloatSample[],
): readonly Readonly<Record<string, unknown>>[] {
  const valueField = metricValueField(type);
  return samples
    .filter((sample) => metricName(sample) === familyName
      || (type === 'COUNTER' && metricName(sample) === `${familyName}_total`))
    .map((sample) => {
      const labels = metricLabels(sample, new Set());
      return {
        ...(labels.length > 0 ? { label: labels } : {}),
        [valueField]: { value: protoJsonDouble(sample.value) },
      };
    });
}

function protoJsonCount(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Histogram count is outside the safe integer range: ${value}`);
  }
  return String(value);
}

function parsePrometheusNumberLabel(value: string, labelName: string): number {
  if (value === '+Inf' || value === 'Inf') {return Infinity;}
  if (value === '-Inf') {return -Infinity;}
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {throw new TypeError(`Invalid ${labelName} value ${JSON.stringify(value)}`);}
  return parsed;
}

type HistogramMetric = {
  labels: readonly MetricLabel[];
  buckets: { upperBound: number; cumulativeCount: string }[];
  sampleCount?: string;
  sampleSum?: number | string;
};

function histogramMetrics(
  familyName: string,
  samples: readonly FloatSample[],
): readonly Readonly<Record<string, unknown>>[] {
  const grouped = new Map<string, HistogramMetric>();
  for (const sample of samples) {
    const sampleName = metricName(sample);
    const le = sample.labels.find(({ name }) => name === 'le')?.value;
    const labels = metricLabels(sample, new Set(le === undefined ? [] : ['le']));
    const key = JSON.stringify(labels);
    let metric = grouped.get(key);
    if (!metric) {
      metric = { labels, buckets: [] };
      grouped.set(key, metric);
    }
    if (sampleName === `${familyName}_bucket`) {
      if (le === undefined) {continue;}
      metric.buckets.push({
        upperBound: parsePrometheusNumberLabel(le, 'histogram bucket bound'),
        cumulativeCount: protoJsonCount(sample.value),
      });
    } else if (sampleName === `${familyName}_sum`) {
      metric.sampleSum = protoJsonDouble(sample.value);
    } else {
      metric.sampleCount = protoJsonCount(sample.value);
    }
  }

  return [...grouped.values()]
    .sort((left, right) => {
      const leftKey = JSON.stringify(left.labels);
      const rightKey = JSON.stringify(right.labels);
      // Label keys are unique because each group is stored in the map above.
      return leftKey < rightKey ? -1 : 1;
    })
    .map((metric) => ({
      ...(metric.labels.length > 0 ? { label: metric.labels } : {}),
      histogram: {
        ...(metric.sampleCount === undefined ? {} : { sampleCount: metric.sampleCount }),
        ...(metric.sampleSum === undefined ? {} : { sampleSum: metric.sampleSum }),
        bucket: metric.buckets.sort((left, right) => left.upperBound - right.upperBound),
      },
    }));
}

type SummaryMetric = {
  labels: readonly MetricLabel[];
  quantiles: { quantile: number; value: number | string }[];
  sampleCount?: string;
  sampleSum?: number | string;
};

function summaryMetrics(
  familyName: string,
  samples: readonly FloatSample[],
): readonly Readonly<Record<string, unknown>>[] {
  const grouped = new Map<string, SummaryMetric>();
  for (const sample of samples) {
    const sampleName = metricName(sample);
    const quantile = sample.labels.find(({ name }) => name === 'quantile')?.value;
    const labels = metricLabels(sample, new Set(quantile === undefined ? [] : ['quantile']));
    const key = JSON.stringify(labels);
    let metric = grouped.get(key);
    if (!metric) {
      metric = { labels, quantiles: [] };
      grouped.set(key, metric);
    }
    if (sampleName === familyName && quantile !== undefined) {
      metric.quantiles.push({
        quantile: parsePrometheusNumberLabel(quantile, 'summary quantile'),
        value: protoJsonDouble(sample.value),
      });
    } else if (sampleName === `${familyName}_sum`) {
      metric.sampleSum = protoJsonDouble(sample.value);
    } else if (sampleName === `${familyName}_count`) {
      metric.sampleCount = protoJsonCount(sample.value);
    }
  }

  return [...grouped.values()]
    .sort((left, right) => {
      const leftKey = JSON.stringify(left.labels);
      const rightKey = JSON.stringify(right.labels);
      // Label keys are unique because each group is stored in the map above.
      return leftKey < rightKey ? -1 : 1;
    })
    .map((metric) => ({
      ...(metric.labels.length > 0 ? { label: metric.labels } : {}),
      summary: {
        ...(metric.sampleCount === undefined ? {} : { sampleCount: metric.sampleCount }),
        ...(metric.sampleSum === undefined ? {} : { sampleSum: metric.sampleSum }),
        quantile: metric.quantiles.sort((left, right) => left.quantile - right.quantile),
      },
    }));
}

function summarizeFamily(metadata: Readonly<{ metricFamilyName: string; help: string; type: string }>, samples: readonly FloatSample[]): ProtoJsonMetricFamily | undefined {
  const type = metricFamilyType(metadata.type);
  const matchingSamples = familySamples(metadata.metricFamilyName, type, samples);
  if (matchingSamples.length === 0) {return undefined;}
  let metric: ProtoJsonMetricFamily['metric'];
  if (type === 'HISTOGRAM') {
    metric = histogramMetrics(metadata.metricFamilyName, matchingSamples);
  } else if (type === 'SUMMARY') {
    metric = summaryMetrics(metadata.metricFamilyName, matchingSamples);
  } else {
    metric = scalarMetrics(metadata.metricFamilyName, type, matchingSamples);
  }
  return {
    name: metadata.metricFamilyName,
    help: metadata.help,
    type,
    metric,
  };
}

export function parseSelfMetricFamilies(
  exposition: string,
  timestamp: number,
  metricNamePattern?: string,
): readonly ProtoJsonMetricFamily[] {
  const parsed = parsePrometheusTextWithMetadata(exposition, { timestamp });
  const families: ProtoJsonMetricFamily[] = [];
  for (const metadata of parsed.metadata) {
    if (metricNamePattern !== undefined) {
      let matches: boolean;
      try {
        matches = matchesPrometheusRegex(metricNamePattern, metadata.metricFamilyName);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw badRequest(`Invalid metric_name_pattern: ${message}`);
      }
      if (!matches) {continue;}
    }
    const family = summarizeFamily(metadata, parsed.samples);
    if (family) {families.push(family);}
  }
  // Metadata family names are unique in parser output.
  return families.sort((left, right) => left.name < right.name ? -1 : 1);
}
