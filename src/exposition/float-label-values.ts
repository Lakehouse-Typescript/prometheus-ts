import { formatOpenMetricsFloat } from '../model/histogram.js';
import type { Label } from '../model/labels.js';
import type { MetricType } from '../model/metadata.js';

// Go strconv.ParseFloat syntax for decimal numbers, infinities and NaN.
const decimalFloatPattern = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;
const infinityPattern = /^([+-]?)inf(?:inity)?$/iu;

/** Formats a number the way Prometheus 3 writes `le` and `quantile` label values. */
export function formatFloatLabelValue(value: number): string {
  return formatOpenMetricsFloat(value);
}

/**
 * Rewrites a float label value the way Prometheus 3 does for the `le` label of
 * classic histogram buckets and the `quantile` label of summaries, so "1", "1.0"
 * and "1e0" all become "1.0". Values that are not floats are returned unchanged.
 */
export function normalizeFloatLabelValue(value: string): string {
  const infinity = infinityPattern.exec(value);
  if (infinity) {return infinity[1] === '-' ? '-Inf' : '+Inf';}
  if (/^[+-]?nan$/iu.test(value)) {return 'NaN';}
  if (!decimalFloatPattern.test(value)) {return value;}
  const parsed = Number(value);
  // Go rejects out-of-range values, so they keep their original text.
  return Number.isFinite(parsed) ? formatOpenMetricsFloat(parsed) : value;
}

/** The label Prometheus normalizes for a series, given its metric family type. */
export function floatLabelForSeries(metricName: string, familyType: (name: string) => MetricType | undefined): string | undefined {
  if (metricName.endsWith('_bucket') && familyType(metricName.slice(0, -'_bucket'.length)) === 'histogram') {return 'le';}
  if (familyType(metricName) === 'summary') {return 'quantile';}
  return undefined;
}

export function normalizeFloatLabel(labels: readonly Label[], labelName: string | undefined): readonly Label[] {
  if (labelName === undefined) {return labels;}
  let changed = false;
  const normalized = labels.map((label) => {
    if (label.name !== labelName) {return label;}
    const value = normalizeFloatLabelValue(label.value);
    if (value === label.value) {return label;}
    changed = true;
    return { name: label.name, value };
  });
  return changed ? normalized : labels;
}
