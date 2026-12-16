import { labelsFingerprint } from '../../src/model/labels.js';
import {
  isNativeHistogramSample,
  type Sample,
  type TimeSeries,
} from '../../src/model/sample.js';
import {
  nativeHistogramBuckets,
  type NativeHistogram,
} from '../../src/model/histogram.js';
import type { parseValues } from '../../src/promtool/rule-test-parser.js';
import { upstreamValues } from './upstream-values.js';
import type { PromQLValue } from '../../src/promql/ast.js';
import { parsePromQL } from '../../src/promql/parser.js';
import { milliseconds, splitSeriesLine } from './upstream-fixture.js';

type ExpectedValue = ReturnType<typeof parseValues>[number];

function equalNumber(left: number, right: number): boolean {
  if (Object.is(left, right) || left === right) {
    return true;
  }
  return (
    Number.isFinite(left) &&
    Number.isFinite(right) &&
    Math.abs(left - right) <=
      1e-8 * Math.max(1, Math.abs(left), Math.abs(right))
  );
}

function equalHistogram(
  left: NativeHistogram,
  right: NativeHistogram,
): boolean {
  if (
    left.schema !== right.schema ||
    !equalNumber(Number(left.count), Number(right.count)) ||
    !equalNumber(left.sum, right.sum) ||
    !equalNumber(Number(left.zeroCount), Number(right.zeroCount)) ||
    !equalNumber(left.zeroThreshold, right.zeroThreshold)
  ) {
    return false;
  }
  const a = nativeHistogramBuckets(left);
  const b = nativeHistogramBuckets(right);
  return (
    a.length === b.length &&
    a.every((bucket, index) => {
      const other = b[index]!;
      return (
        equalNumber(bucket.lower, other.lower) &&
        equalNumber(bucket.upper, other.upper) &&
        equalNumber(Number(bucket.count), Number(other.count))
      );
    })
  );
}

function equalValue(sample: Sample, expected: ExpectedValue): boolean {
  if (expected.kind === 'histogram') {
    return (
      isNativeHistogramSample(sample) &&
      equalHistogram(sample.histogram, expected.histogram)
    );
  }
  if (isNativeHistogramSample(sample)) {
    return false;
  }
  if (expected.kind === 'stale') {
    return sample.stale === true;
  }
  if (expected.kind === 'missing') {
    return false;
  }
  return !sample.stale && equalNumber(sample.value, expected.value);
}

function expectedSeries(lines: readonly string[]) {
  return lines.map((line) => {
    const { labels, values } = splitSeriesLine(line);
    return { labels, values: upstreamValues(values) };
  });
}

function compareSeries(
  actual: readonly TimeSeries[],
  lines: readonly string[],
  start: number,
  step: number,
): void {
  const expected = expectedSeries(lines);
  const byLabels = new Map(
    actual.map((series) => [labelsFingerprint(series.labels), series.samples]),
  );
  if (byLabels.size !== expected.length) {
    throw new Error(`Expected ${expected.length} series, got ${byLabels.size}`);
  }
  for (const series of expected) {
    const samples = byLabels.get(labelsFingerprint(series.labels));
    if (!samples) {
      throw new Error(`Missing series ${JSON.stringify(series.labels)}`);
    }
    const values = series.values.flatMap((value, index) =>
      value.kind === 'missing'
        ? []
        : [{ value, timestamp: start + index * step }],
    );
    if (samples.length !== values.length) {
      throw new Error(
        `Expected ${values.length} samples, got ${samples.length}`,
      );
    }
    for (const [index, { value, timestamp }] of values.entries()) {
      const sample = samples[index]!;
      if (sample.timestamp !== timestamp || !equalValue(sample, value)) {
        throw new Error(
          `Sample differs at ${timestamp} for ${JSON.stringify(series.labels)}`,
        );
      }
    }
  }
}

export function compareResult(
  result: PromQLValue | Readonly<{ series: readonly TimeSeries[] }>,
  input: readonly string[],
  start: number,
  step: number,
  ordered = false,
): void {
  let lines = [...input];
  const rangeIndex = lines.findIndex((line) =>
    line.startsWith('expect range vector '),
  );
  const range = /^expect range vector from (\S+) to (\S+) step (\S+)$/u.exec(
    lines[rangeIndex] ?? '',
  );
  if (range) {
    start = milliseconds(range[1]!);
    step = milliseconds(range[3]!);
    lines.splice(rangeIndex, 1);
  }
  lines = lines.filter((line) => !line.startsWith('expect '));
  if ('kind' in result && result.kind === 'scalar') {
    const value = upstreamValues(lines[0] ?? '')[0];
    if (value?.kind !== 'float' || !equalNumber(result.value, value.value)) {
      throw new Error('Scalar differs');
    }
    return;
  }
  if ('kind' in result && result.kind === 'string') {
    const source = (lines[0] ?? '').replace(/^expect string\s+/u, '');
    const expected = parsePromQL(source);
    if (expected.kind !== 'string' || result.value !== expected.value) {
      throw new Error('String differs');
    }
    return;
  }
  if ('kind' in result && result.kind === 'vector') {
    const expected = expectedSeries(lines);
    if (
      (ordered || input.includes('expect ordered')) &&
      expected.some(
        (series, index) =>
          !result.samples[index] ||
          labelsFingerprint(series.labels) !==
            labelsFingerprint(result.samples[index]!.labels),
      )
    ) {
      throw new Error('Vector order differs');
    }
    const actual = new Map(
      result.samples.map((sample) => [
        labelsFingerprint(sample.labels),
        sample,
      ]),
    );
    if (actual.size !== expected.length) {
      throw new Error(
        `Expected ${expected.length} samples, got ${actual.size}`,
      );
    }
    for (const series of expected) {
      const sample = actual.get(labelsFingerprint(series.labels));
      const value = series.values[0];
      if (!sample || !value || !equalValue(sample, value)) {
        throw new Error(`Value differs for ${JSON.stringify(series.labels)}`);
      }
    }
    return;
  }
  if ('series' in result) {
    compareSeries(result.series, lines, start, step);
  }
}
