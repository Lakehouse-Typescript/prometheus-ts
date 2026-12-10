import { normalizeLabels, type Label } from '../model/labels.js';
import { createNativeHistogram, type FloatNativeHistogram, type HistogramSpan, type NativeHistogram } from '../model/index.js';
import { parsePromQL } from '../promql/parser.js';
import { parseDuration } from '../util/duration.js';

const maximumInputSamplesPerSeries = 1_000_000;

type InputSeries = Readonly<{ series: string; values: string }>;

type AlertExpectation = Readonly<{
  labels: Readonly<Record<string, string>>;
  annotations: Readonly<Record<string, string>>;
}>;

export type AlertTest = Readonly<{ evalTimeMs: number; alertname: string; expected: readonly AlertExpectation[] }>;

type PromQLExpectation = Readonly<{ labels: readonly Label[]; value?: number; histogram?: NativeHistogram }>;

export type PromQLTest = Readonly<{
  evalTimeMs: number;
  expression: string;
  expected: readonly PromQLExpectation[];
}>;

export type TestGroup = Readonly<{
  name: string;
  intervalMs: number;
  startTimestamp: number;
  inputSeries: readonly InputSeries[];
  alertTests: readonly AlertTest[];
  promqlTests: readonly PromQLTest[];
  externalLabels: Readonly<Record<string, string>>;
  externalUrl: string;
}>;

export function record(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof Date) {
    throw new TypeError(`${context} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

export function knownFields(value: Record<string, unknown>, fields: readonly string[], context: string, ignoreUnknown: boolean): void {
  if (ignoreUnknown) {return;}
  const allowed = new Set(fields);
  const unknown = Object.keys(value).find((field) => !allowed.has(field));
  if (unknown) {throw new TypeError(`${context}.${unknown} is not a supported field`);}
}

function string(value: unknown, context: string): string {
  if (typeof value !== 'string' || value.length === 0) {throw new TypeError(`${context} must be a non-empty string`);}
  return value;
}

function stringRecord(value: unknown, context: string): Readonly<Record<string, string>> {
  if (value === undefined) {return Object.freeze({});}
  const entries = record(value, context);
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, labelValue] of Object.entries(entries)) {
    if (typeof labelValue !== 'string') {throw new TypeError(`${context}.${name} must be a string`);}
    result[name] = labelValue;
  }
  return Object.freeze(result);
}

export function stringArray(value: unknown, context: string): readonly string[] {
  if (value === undefined) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((item, index) => string(item, `${context}[${index}]`)));
}

export function duration(value: unknown, context: string, fallback?: number): number {
  if (value === undefined && fallback !== undefined) {return fallback;}
  if (typeof value !== 'string' || value.length === 0) {throw new TypeError(`${context} must be a duration string`);}
  const sign = value.startsWith('-') ? -1 : 1;
  const magnitude = sign === -1 ? value.slice(1) : value;
  if (magnitude.length === 0) {throw new TypeError(`${context} must be a duration string`);}
  return sign * parseDuration(magnitude);
}

function startTimestamp(value: unknown, context: string): number {
  if (value === undefined) {return 0;}
  if (value instanceof Date) {
    const timestamp = value.getTime();
    if (Number.isSafeInteger(timestamp)) {return timestamp;}
    throw new RangeError(`${context} is outside the safe timestamp range`);
  }
  if (typeof value === 'number') {
    const timestamp = Math.round(value * 1_000);
    if (Number.isSafeInteger(timestamp)) {return timestamp;}
    throw new RangeError(`${context} is outside the safe timestamp range`);
  }
  if (typeof value !== 'string' || value.length === 0) {throw new TypeError(`${context} must be a Unix timestamp or RFC3339 string`);}
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    const timestamp = Math.round(numeric * 1_000);
    if (Number.isSafeInteger(timestamp)) {return timestamp;}
  }
  const parsed = Date.parse(value);
  if (Number.isSafeInteger(parsed)) {return parsed;}
  throw new TypeError(`${context} must be a Unix timestamp or RFC3339 string`);
}

function parseFloatValue(value: string, context: string): number {
  if (/^[+]?Inf(?:inity)?$/iu.test(value)) {return Number.POSITIVE_INFINITY;}
  if (/^-Inf(?:inity)?$/iu.test(value)) {return Number.NEGATIVE_INFINITY;}
  if (/^NaN$/iu.test(value)) {return Number.NaN;}
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {throw new TypeError(`${context} contains invalid number ${JSON.stringify(value)}`);}
  return parsed;
}

function parseNumberList(value: string, context: string): readonly number[] {
  const trimmed = value.trim();
  if (trimmed === '') {return Object.freeze([]);}
  return Object.freeze(trimmed.split(/\s+/u).map((item) => parseFloatValue(item, context)));
}

function parseInteger(value: string | undefined, fallback: number, context: string): number {
  if (value === undefined) {return fallback;}
  if (!/^[+-]?\d+$/u.test(value)) {throw new TypeError(`${context} must be an integer`);}
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {throw new RangeError(`${context} is outside the safe integer range`);}
  return parsed;
}

function parseHistogram(body: string, context: string): FloatNativeHistogram {
  const content = body.startsWith('{{') && body.endsWith('}}') ? body.slice(2, -2).trim() : body.trim();
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
  const fieldPattern = /([a-z_]+)\s*:\s*(\[[^\]]*\]|[^\s]+)\s*/giy;
  let offset = 0;
  while (offset < content.length) {
    fieldPattern.lastIndex = offset;
    const match = fieldPattern.exec(content);
    if (!match) {throw new TypeError(`${context} has invalid native histogram syntax near ${JSON.stringify(content.slice(offset))}`);}
    const key = match[1]!;
    if (Object.hasOwn(fields, key)) {throw new TypeError(`${context} repeats native histogram field ${JSON.stringify(key)}`);}
    fields[key] = match[2]!.replace(/^\[|\]$/gu, '');
    offset = fieldPattern.lastIndex;
  }
  const allowed = new Set([
    'schema', 'sum', 'count', 'z_bucket', 'z_bucket_w', 'buckets', 'offset', 'n_buckets', 'n_offset',
    'counter_reset_hint', 'custom_values',
  ]);
  const unknown = Object.keys(fields).find((field) => !allowed.has(field));
  if (unknown) {throw new TypeError(`${context} has unsupported native histogram field ${JSON.stringify(unknown)}`);}
  const positiveCounts = parseNumberList(fields.buckets ?? '', `${context}.buckets`);
  const negativeCounts = parseNumberList(fields.n_buckets ?? '', `${context}.n_buckets`);
  const customValues = parseNumberList(fields.custom_values ?? '', `${context}.custom_values`);
  const schema = parseInteger(fields.schema, 0, `${context}.schema`);
  const positiveOffset = parseInteger(fields.offset, 0, `${context}.offset`);
  const negativeOffset = parseInteger(fields.n_offset, 0, `${context}.n_offset`);
  const hintValue = fields.counter_reset_hint ?? 'unknown';
  const counterResetHint = hintValue === 'not_reset' ? 'no-reset' : hintValue;
  if (!['unknown', 'reset', 'no-reset', 'gauge'].includes(counterResetHint)) {
    throw new TypeError(`${context}.counter_reset_hint is invalid`);
  }
  const zeroCount = parseFloatValue(fields.z_bucket ?? '0', `${context}.z_bucket`);
  const zeroThreshold = parseFloatValue(fields.z_bucket_w ?? '0', `${context}.z_bucket_w`);
  const positiveSpans: readonly HistogramSpan[] = positiveCounts.length > 0
    ? [{ offset: positiveOffset, length: positiveCounts.length }]
    : [];
  const negativeSpans: readonly HistogramSpan[] = negativeCounts.length > 0
    ? [{ offset: negativeOffset, length: negativeCounts.length }]
    : [];
  const input = {
    representation: 'float' as const,
    schema,
    count: parseFloatValue(fields.count ?? '0', `${context}.count`),
    sum: parseFloatValue(fields.sum ?? '0', `${context}.sum`),
    zeroCount,
    zeroThreshold,
    negativeSpans,
    positiveSpans,
    negativeCounts,
    positiveCounts,
    customValues,
    counterResetHint: counterResetHint as 'unknown' | 'reset' | 'no-reset' | 'gauge',
  };
  return createNativeHistogram(input) as FloatNativeHistogram;
}

export function sameSpan(left: readonly HistogramSpan[], right: readonly HistogramSpan[]): boolean {
  return left.length === right.length && left.every((span, index) => {
    const other = right[index];
    return other !== undefined && span.offset === other.offset && span.length === other.length;
  });
}

function addHistograms(left: NativeHistogram, right: NativeHistogram, sign: 1 | -1, context: string): NativeHistogram {
  if (left.representation !== 'float' || right.representation !== 'float'
    || left.schema !== right.schema || left.zeroThreshold !== right.zeroThreshold
    || !sameSpan(left.negativeSpans, right.negativeSpans) || !sameSpan(left.positiveSpans, right.positiveSpans)
    || left.customValues.length !== right.customValues.length
    || left.customValues.some((value, index) => value !== right.customValues[index])) {
    throw new TypeError(`${context} histogram expansion requires matching bucket layouts`);
  }
  return createNativeHistogram({
    ...left,
    count: left.count + sign * right.count,
    sum: left.sum + sign * right.sum,
    zeroCount: left.zeroCount + sign * right.zeroCount,
    negativeCounts: left.negativeCounts.map((count, index) => count + sign * right.negativeCounts[index]!),
    positiveCounts: left.positiveCounts.map((count, index) => count + sign * right.positiveCounts[index]!),
  });
}

type ValueToken =
  | Readonly<{ kind: 'float'; value: number }>
  | Readonly<{ kind: 'stale' }>
  | Readonly<{ kind: 'missing' }>
  | Readonly<{ kind: 'histogram'; histogram: NativeHistogram }>;

function splitValueTokens(source: string, context: string): readonly string[] {
  const tokens: string[] = [];
  let offset = 0;
  while (offset < source.length) {
    while (/\s/u.test(source[offset] ?? '')) {offset += 1;}
    if (offset >= source.length) {break;}
    const start = offset;
    if (source.startsWith('{{', offset)) {
      const end = source.indexOf('}}', offset + 2);
      if (end < 0) {throw new TypeError(`${context} contains an unclosed native histogram`);}
      offset = end + 2;
      if (source[offset] === '+' || source[offset] === '-') {
        offset += 1;
        if (!source.startsWith('{{', offset)) {throw new TypeError(`${context} histogram deltas must use native histogram notation`);}
        const deltaEnd = source.indexOf('}}', offset + 2);
        if (deltaEnd < 0) {throw new TypeError(`${context} contains an unclosed native histogram delta`);}
        offset = deltaEnd + 2;
      }
      if (source[offset] === 'x') {
        offset += 1;
        while (/\d/u.test(source[offset] ?? '')) {offset += 1;}
      }
      tokens.push(source.slice(start, offset));
      continue;
    }
    while (offset < source.length && !/\s/u.test(source[offset]!)) {offset += 1;}
    tokens.push(source.slice(start, offset));
  }
  return Object.freeze(tokens);
}

function parseHistogramToken(token: string, context: string): readonly NativeHistogram[] {
  const firstEnd = token.indexOf('}}');
  const first = parseHistogram(token.slice(0, firstEnd + 2), context);
  let offset = firstEnd + 2;
  let delta: NativeHistogram | undefined;
  let sign: 1 | -1 = 1;
  if (token[offset] === '+' || token[offset] === '-') {
    sign = token[offset] === '+' ? 1 : -1;
    offset += 1;
    const deltaEnd = token.indexOf('}}', offset + 2);
    delta = parseHistogram(token.slice(offset, deltaEnd + 2), context);
    offset = deltaEnd + 2;
  }
  let repeats = 0;
  if (token[offset] === 'x') {
    const repeatText = token.slice(offset + 1);
    if (!/^\d+$/u.test(repeatText)) {throw new TypeError(`${context} expansion count must be a non-negative integer`);}
    repeats = Number(repeatText);
    if (!Number.isSafeInteger(repeats) || repeats + 1 > maximumInputSamplesPerSeries) {
      throw new RangeError(`${context} expands beyond ${maximumInputSamplesPerSeries} samples`);
    }
  }
  const result: NativeHistogram[] = [first];
  for (let index = 0; index < repeats; index += 1) {
    const previous = result[result.length - 1]!;
    result.push(delta ? addHistograms(previous, delta, sign, context) : first);
  }
  return Object.freeze(result);
}

function parseNumericToken(token: string, context: string): readonly ValueToken[] {
  if (token === '_') {return Object.freeze([{ kind: 'missing' }]);}
  if (token === 'stale') {return Object.freeze([{ kind: 'stale' }]);}
  const xIndex = token.lastIndexOf('x');
  if (xIndex > 0 && /^\d+$/u.test(token.slice(xIndex + 1))) {
    const prefix = token.slice(0, xIndex);
    const repeats = Number(token.slice(xIndex + 1));
    if (!Number.isSafeInteger(repeats) || repeats + 1 > maximumInputSamplesPerSeries) {
      throw new RangeError(`${context} expands beyond ${maximumInputSamplesPerSeries} samples`);
    }
    if (prefix === '_') {return Object.freeze(Array.from({ length: repeats + 1 }, () => ({ kind: 'missing' as const })));}
    const deltaPositions: number[] = [];
    for (let index = 1; index < prefix.length; index += 1) {
      if (prefix[index] === '+' || prefix[index] === '-') {deltaPositions.push(index);}
    }
    for (const index of deltaPositions) {
      try {
        const start = parseFloatValue(prefix.slice(0, index), context);
        const magnitude = parseFloatValue(prefix.slice(index + 1), context);
        const delta = prefix[index] === '-' ? -magnitude : magnitude;
        return Object.freeze(Array.from({ length: repeats + 1 }, (_, step) => ({ kind: 'float' as const, value: start + step * delta })));
      } catch {
        continue;
      }
    }
    const value = parseFloatValue(prefix, context);
    return Object.freeze(Array.from({ length: repeats + 1 }, () => ({ kind: 'float' as const, value })));
  }
  return Object.freeze([{ kind: 'float', value: parseFloatValue(token, context) }]);
}

export function parseValues(source: string, context: string): readonly ValueToken[] {
  const tokens = splitValueTokens(source, context);
  const values = tokens.flatMap((token) => token.startsWith('{{')
    ? parseHistogramToken(token, context).map((histogram) => ({ kind: 'histogram' as const, histogram }))
    : parseNumericToken(token, context));
  if (values.length > maximumInputSamplesPerSeries) {throw new RangeError(`${context} expands beyond ${maximumInputSamplesPerSeries} samples`);}
  return Object.freeze(values);
}

export function selectorLabels(source: string, context: string, allowUnquotedUTF8Names = false): readonly Label[] {
  const expression = parsePromQL(source, { allowUnquotedUTF8Names });
  if (expression.kind !== 'selector' || expression.rangeMs !== undefined || expression.at !== undefined
    || expression.offsetMs !== 0 || expression.offsetExpression !== undefined) {
    throw new TypeError(`${context} must be a plain metric selector`);
  }
  if (expression.matchers.some((matcher) => matcher.operator !== '=')) {
    throw new TypeError(`${context} must use equality matchers so every input label has a fixed value`);
  }
  return normalizeLabels(expression.matchers.map(({ name, value }) => ({ name, value })));
}

function parseExpectedLabels(source: string, context: string, allowUnquotedUTF8Names: boolean): readonly Label[] {
  if (source === '' || source === '{}') {return Object.freeze([]);}
  return selectorLabels(source, context, allowUnquotedUTF8Names);
}

function parseAlertTests(value: unknown, context: string, ignoreUnknown: boolean): readonly AlertTest[] {
  if (value === undefined) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((raw, index) => {
    const itemContext = `${context}[${index}]`;
    const item = record(raw, itemContext);
    knownFields(item, ['eval_time', 'alertname', 'exp_alerts'], itemContext, ignoreUnknown);
    const alertname = string(item.alertname, `${itemContext}.alertname`);
    const rawExpected = item.exp_alerts === undefined ? [] : item.exp_alerts;
    if (!Array.isArray(rawExpected)) {throw new TypeError(`${itemContext}.exp_alerts must be a sequence`);}
    const expected = rawExpected.map((rawAlert, alertIndex) => {
      const alertContext = `${itemContext}.exp_alerts[${alertIndex}]`;
      const alert = record(rawAlert, alertContext);
      knownFields(alert, ['exp_labels', 'exp_annotations'], alertContext, ignoreUnknown);
      const labels = { ...stringRecord(alert.exp_labels, `${alertContext}.exp_labels`), alertname };
      return Object.freeze({
        labels: Object.freeze(labels),
        annotations: stringRecord(alert.exp_annotations, `${alertContext}.exp_annotations`),
      });
    });
    return Object.freeze({
      evalTimeMs: duration(item.eval_time, `${itemContext}.eval_time`),
      alertname,
      expected: Object.freeze(expected),
    });
  }));
}

function parsePromQLTests(
  value: unknown,
  context: string,
  ignoreUnknown: boolean,
  allowUnquotedUTF8Names: boolean,
): readonly PromQLTest[] {
  if (value === undefined) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((raw, index) => {
    const itemContext = `${context}[${index}]`;
    const item = record(raw, itemContext);
    knownFields(item, ['eval_time', 'expr', 'exp_samples'], itemContext, ignoreUnknown);
    const expression = string(item.expr, `${itemContext}.expr`);
    parsePromQL(expression, { allowUnquotedUTF8Names });
    const rawExpected = item.exp_samples === undefined ? [] : item.exp_samples;
    if (!Array.isArray(rawExpected)) {throw new TypeError(`${itemContext}.exp_samples must be a sequence`);}
    const expected = rawExpected.map((rawSample, sampleIndex) => {
      const sampleContext = `${itemContext}.exp_samples[${sampleIndex}]`;
      const sample = record(rawSample, sampleContext);
      knownFields(sample, ['labels', 'value', 'histogram'], sampleContext, ignoreUnknown);
      const labels = parseExpectedLabels(
        string(sample.labels, `${sampleContext}.labels`),
        `${sampleContext}.labels`,
        allowUnquotedUTF8Names,
      );
      if (sample.histogram !== undefined && sample.histogram !== '') {
        if (typeof sample.histogram !== 'string') {throw new TypeError(`${sampleContext}.histogram must be a string`);}
        return Object.freeze({ labels, histogram: parseHistogram(sample.histogram, `${sampleContext}.histogram`) });
      }
      let value: number | undefined;
      if (typeof sample.value === 'number') {
        value = sample.value;
      } else if (typeof sample.value === 'string') {
        value = parseFloatValue(sample.value, `${sampleContext}.value`);
      }
      if (value === undefined) {throw new TypeError(`${sampleContext} must define value or histogram`);}
      return Object.freeze({ labels, value });
    });
    return Object.freeze({
      evalTimeMs: duration(item.eval_time, `${itemContext}.eval_time`),
      expression,
      expected: Object.freeze(expected),
    });
  }));
}

export function parseTestGroup(
  value: unknown,
  index: number,
  evaluationIntervalMs: number,
  ignoreUnknown: boolean,
  allowUnquotedUTF8Names: boolean,
): TestGroup {
  const context = `tests[${index}]`;
  const item = record(value, context);
  knownFields(item, [
    'name', 'interval', 'start_timestamp', 'input_series', 'alert_rule_test', 'promql_expr_test',
    'external_labels', 'external_url',
  ], context, ignoreUnknown);
  const intervalMs = duration(item.interval, `${context}.interval`, evaluationIntervalMs);
  if (intervalMs <= 0) {throw new RangeError(`${context}.interval must be positive`);}
  const name = item.name === undefined ? `test ${index + 1}` : string(item.name, `${context}.name`);
  const start = startTimestamp(item.start_timestamp, `${context}.start_timestamp`);
  const rawSeries = item.input_series === undefined ? [] : item.input_series;
  if (!Array.isArray(rawSeries)) {throw new TypeError(`${context}.input_series must be a sequence`);}
  const inputSeries = rawSeries.map((entry, seriesIndex) => {
    const seriesContext = `${context}.input_series[${seriesIndex}]`;
    const series = record(entry, seriesContext);
    knownFields(series, ['series', 'values'], seriesContext, ignoreUnknown);
    return Object.freeze({
      series: string(series.series, `${seriesContext}.series`),
      values: string(series.values, `${seriesContext}.values`),
    });
  });
  const alertTests = parseAlertTests(item.alert_rule_test, `${context}.alert_rule_test`, ignoreUnknown);
  const promqlTests = parsePromQLTests(
    item.promql_expr_test,
    `${context}.promql_expr_test`,
    ignoreUnknown,
    allowUnquotedUTF8Names,
  );
  const externalUrl = item.external_url === undefined ? '' : item.external_url;
  if (typeof externalUrl !== 'string') {throw new TypeError(`${context}.external_url must be a string`);}
  return Object.freeze({
    name,
    intervalMs,
    startTimestamp: start,
    inputSeries: Object.freeze(inputSeries),
    alertTests,
    promqlTests,
    externalLabels: stringRecord(item.external_labels, `${context}.external_labels`),
    externalUrl,
  });
}
