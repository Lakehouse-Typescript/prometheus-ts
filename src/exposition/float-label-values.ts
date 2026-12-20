import { formatOpenMetricsFloat } from '../model/histogram.js';
import type { Label } from '../model/labels.js';
import type { MetricType } from '../model/metadata.js';

const decimalDigits = '\\d(?:_?\\d)*';
const hexDigits = '[\\da-fA-F](?:_?[\\da-fA-F])*';
const decimalFloatPattern = new RegExp(
  `^[+-]?(?:${decimalDigits}(?:\\.(?:${decimalDigits})?)?|\\.${decimalDigits})`
    + `(?:[eE][+-]?${decimalDigits})?$`, 'u',
);
const hexFloatPattern = new RegExp(
  `^([+-]?)0[xX](?:_?(${hexDigits})(?:\\.(${hexDigits})?)?`
    + `|\\.(${hexDigits}))[pP]([+-]?${decimalDigits})$`, 'u',
);
const infinityPattern = /^([+-]?)inf(?:inity)?$/iu;

function parseHexFloat(match: RegExpExecArray): number | undefined {
  const fraction = (match[3] ?? match[4] ?? '').replaceAll('_', '');
  const digits = (match[2] ?? '').replaceAll('_', '') + fraction;
  const significand = BigInt(`0x${digits}`);
  const negative = match[1] === '-';
  if (significand === 0n) {return negative ? -0 : 0;}
  const exponent = Number(match[5]!.replaceAll('_', '')) - 4 * fraction.length;
  const highestBit = significand.toString(2).length - 1 + exponent;
  if (highestBit > 1_023) {return undefined;}
  if (highestBit < -1_075) {return negative ? -0 : 0;}
  // Round to binary64 precision, with ties going to the even significand.
  const precision = Math.max(-1_074, highestBit - 52);
  const shift = precision - exponent;
  let rounded: bigint;
  if (shift <= 0) {
    rounded = significand << BigInt(-shift);
  } else {
    const bits = BigInt(shift);
    rounded = significand >> bits;
    const remainder = significand - (rounded << bits);
    const halfway = 1n << (bits - 1n);
    if (remainder > halfway
      || (remainder === halfway && (rounded & 1n) !== 0n)) {
      rounded += 1n;
    }
  }
  const value = Number(rounded) * 2 ** precision;
  if (!Number.isFinite(value)) {return undefined;}
  return negative ? -value : value;
}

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
  if (/^nan$/iu.test(value)) {return 'NaN';}
  const hex = hexFloatPattern.exec(value);
  let parsed: number | undefined;
  if (hex) {
    parsed = parseHexFloat(hex);
  } else if (decimalFloatPattern.test(value)) {
    parsed = Number(value.replaceAll('_', ''));
  }
  // Go rejects out-of-range values, so they keep their original text.
  return parsed !== undefined && Number.isFinite(parsed)
    ? formatOpenMetricsFloat(parsed) : value;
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
