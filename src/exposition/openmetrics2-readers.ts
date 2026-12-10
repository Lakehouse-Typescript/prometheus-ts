import type { HistogramSpan, NativeHistogramInput } from '../model/histogram.js';
import { validateLabelName, validateMetricName, type Label, type MetricNameValidationScheme } from '../model/labels.js';
import type { MetricType } from '../model/metadata.js';
import type {
  ClassicBucket,
  ExemplarLine,
  NativeHistogramFields,
  ParsedLabelSet,
  ParsedLine,
} from './openmetrics2-types.js';
import {
  compositeFieldOrder,
  integerPattern,
  labelNamePattern,
  maxInt64,
  maxUint64,
  metricNamePattern,
  minInt64,
  realNumberPattern,
} from './openmetrics2-types.js';

export function isWhitespace(character: string | undefined): boolean {
  return character === ' ' || character === '\t';
}

export function skipWhitespace(value: string, offset: number): number {
  while (offset < value.length && isWhitespace(value[offset])) {offset += 1;}
  return offset;
}

export function readEscapedString(value: string, offset: number): Readonly<{ value: string; next: number }> {
  if (value[offset] !== '"') {throw new Error('Expected a quoted string');}
  let decoded = '';
  let index = offset + 1;
  while (index < value.length) {
    const character = value[index];
    if (character === '"') {return Object.freeze({ value: decoded, next: index + 1 });}
    if (character !== '\\') {
      decoded += character;
      index += 1;
      continue;
    }
    const escaped = value[index + 1];
    if (escaped === undefined) {throw new Error('Unterminated escape sequence');}
    decoded += escaped === 'n' ? '\n' : escaped;
    index += 2;
  }
  throw new Error('Unterminated quoted string');
}

export function readMetricName(value: string, offset: number): Readonly<{ value: string; next: number; quoted: boolean }> {
  if (value[offset] === '"') {
    const quoted = readEscapedString(value, offset);
    if (quoted.value.length === 0) {throw new Error('Metric name must not be empty');}
    return Object.freeze({ ...quoted, quoted: true });
  }
  let index = offset;
  while (index < value.length && !isWhitespace(value[index]) && value[index] !== '{' && value[index] !== '}') {index += 1;}
  const name = value.slice(offset, index);
  if (!metricNamePattern.test(name)) {throw new Error(`Invalid unquoted metric name ${JSON.stringify(name)}`);}
  return Object.freeze({ value: name, next: index, quoted: false });
}

export function readLabelName(value: string, offset: number): Readonly<{ value: string; next: number; quoted: boolean }> {
  if (value[offset] === '"') {
    const quoted = readEscapedString(value, offset);
    if (quoted.value.length === 0) {throw new Error('Label name must not be empty');}
    return Object.freeze({ ...quoted, quoted: true });
  }
  let index = offset;
  while (index < value.length && /[a-zA-Z0-9_]/u.test(value[index]!)) {index += 1;}
  const name = value.slice(offset, index);
  if (!labelNamePattern.test(name)) {throw new Error(`Invalid unquoted label name ${JSON.stringify(name)}`);}
  return Object.freeze({ value: name, next: index, quoted: false });
}

export function readLabelSet(
  source: string,
  offset: number,
  validationScheme: MetricNameValidationScheme,
  options: Readonly<{ allowMetricName: boolean; allowEmpty: boolean }> = { allowMetricName: false, allowEmpty: true },
): ParsedLabelSet {
  if (source[offset] !== '{') {throw new Error('Expected a label set');}
  const labels: Label[] = [];
  let metricName: string | undefined;
  let index = skipWhitespace(source, offset + 1);
  if (source[index] === '}') {
    if (!options.allowEmpty) {throw new Error('Metric name is required inside the label set');}
    return Object.freeze({ labels: Object.freeze(labels), next: index + 1 });
  }

  while (index < source.length) {
    const name = readLabelName(source, index);
    index = skipWhitespace(source, name.next);
    if (options.allowMetricName && labels.length === 0 && metricName === undefined
      && (source[index] === ',' || source[index] === '}')) {
      if (!name.quoted) {throw new Error('A metric name inside braces must be quoted');}
      metricName = name.value;
      validateMetricName(metricName, validationScheme);
    } else {
      if (source[index] !== '=') {throw new Error(`Expected '=' after label ${JSON.stringify(name.value)}`);}
      if (name.value === '__name__') {throw new Error('The __name__ label cannot be specified in an OpenMetrics sample');}
      validateLabelName(name.value, validationScheme);
      index = skipWhitespace(source, index + 1);
      const labelValue = readEscapedString(source, index);
      labels.push(Object.freeze({ name: name.value, value: labelValue.value }));
      index = skipWhitespace(source, labelValue.next);
    }

    if (source[index] === '}') {
      if (options.allowMetricName && metricName === undefined) {throw new Error('Metric name is required inside the label set');}
      return Object.freeze({ labels: Object.freeze(labels), ...(metricName === undefined ? {} : { metricName }), next: index + 1 });
    }
    if (source[index] !== ',') {throw new Error("Expected ',' or '}' after a label");}
    index = skipWhitespace(source, index + 1);
    if (source[index] === '}') {throw new Error('Trailing commas are not allowed in a label set');}
  }
  throw new Error('Unterminated label set');
}

export function parseSamplePrefix(line: string, validationScheme: MetricNameValidationScheme): ParsedLine {
  let metricName: string;
  let labels: readonly Label[] = Object.freeze([]);
  let index: number;
  if (line[0] === '{') {
    const parsedLabels = readLabelSet(line, 0, validationScheme, { allowMetricName: true, allowEmpty: false });
    metricName = parsedLabels.metricName as string;
    labels = parsedLabels.labels;
    index = parsedLabels.next;
  } else {
    const parsedName = readMetricName(line, 0);
    if (parsedName.quoted) {throw new Error('Quoted metric names must be the first item inside braces');}
    metricName = parsedName.value;
    index = parsedName.next;
    if (line[index] === '{') {
      const parsedLabels = readLabelSet(line, index, validationScheme);
      labels = parsedLabels.labels;
      index = parsedLabels.next;
    }
  }
  validateMetricName(metricName, validationScheme);
  if (!isWhitespace(line[index])) {throw new Error('A sample name and value must be separated by a space');}
  index = skipWhitespace(line, index);
  if (index >= line.length) {throw new Error('Sample value is missing');}
  let value: string;
  if (line[index] === '{') {
    const close = line.indexOf('}', index + 1);
    if (close < 0) {throw new Error('Unterminated composite value');}
    value = line.slice(index, close + 1);
    index = close + 1;
  } else {
    const valueStart = index;
    while (index < line.length && !isWhitespace(line[index]) && line[index] !== '#') {index += 1;}
    value = line.slice(valueStart, index);
  }
  if (!value) {throw new Error('Sample value is missing');}
  return Object.freeze({ metricName, labels, value, next: index });
}

export function parseNumber(raw: string): number {
  const normalized = raw.toLowerCase();
  if (normalized === 'nan' || normalized === '+nan' || normalized === '-nan') {return Number.NaN;}
  if (normalized === 'inf' || normalized === '+inf' || normalized === 'infinity' || normalized === '+infinity') {return Infinity;}
  if (normalized === '-inf' || normalized === '-infinity') {return Number.NEGATIVE_INFINITY;}
  if (!realNumberPattern.test(raw)) {throw new Error(`Invalid number ${JSON.stringify(raw)}`);}
  const value = Number(raw);
  if (!Number.isFinite(value)) {throw new Error(`Number ${JSON.stringify(raw)} is outside the float64 range`);}
  return value;
}

export function parseTimestamp(raw: string): number {
  if (!realNumberPattern.test(raw)) {throw new Error(`Invalid timestamp ${JSON.stringify(raw)}`);}
  const timestamp = Math.round(Number(raw) * 1_000);
  if (!Number.isSafeInteger(timestamp)) {throw new Error('Timestamp is outside the safe millisecond range');}
  return timestamp;
}

export function parseSampleTail(
  line: string,
  offset: number,
): Readonly<{ timestamp?: number; startTimestamp?: number; exemplars: readonly ExemplarLine[] }> {
  let index = skipWhitespace(line, offset);
  let timestamp: number | undefined;
  let startTimestamp: number | undefined;
  const exemplars: ExemplarLine[] = [];
  if (index < line.length && line[index] !== '#') {
    const tokenStart = index;
    while (index < line.length && !isWhitespace(line[index])) {index += 1;}
    const token = line.slice(tokenStart, index);
    if (token.startsWith('st@')) {startTimestamp = parseTimestamp(token.slice(3));}
    else {
      timestamp = parseTimestamp(token);
      index = skipWhitespace(line, index);
      if (line.slice(index).startsWith('st@')) {
        const start = index;
        while (index < line.length && !isWhitespace(line[index])) {index += 1;}
        startTimestamp = parseTimestamp(line.slice(start + 3, index));
      }
    }
  }
  index = skipWhitespace(line, index);
  while (index < line.length) {
    if (line[index] !== '#') {throw new Error('Unexpected data after sample value');}
    index += 1;
    if (!isWhitespace(line[index])) {throw new Error('An exemplar marker must be followed by a space');}
    index = skipWhitespace(line, index);
    const labels = readLabelSet(line, index, 'utf8');
    index = skipWhitespace(line, labels.next);
    const valueStart = index;
    while (index < line.length && !isWhitespace(line[index])) {index += 1;}
    const value = line.slice(valueStart, index);
    if (!value) {throw new Error('Exemplar value is missing');}
    const exemplarValue = parseNumber(value);
    index = skipWhitespace(line, index);
    const timestampStart = index;
    while (index < line.length && !isWhitespace(line[index])) {index += 1;}
    const timestampToken = line.slice(timestampStart, index);
    if (!timestampToken) {throw new Error('Exemplar timestamp is required');}
    exemplars.push(Object.freeze({ labels: labels.labels, value: exemplarValue, timestamp: parseTimestamp(timestampToken) }));
    index = skipWhitespace(line, index);
  }
  return Object.freeze({
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    exemplars: Object.freeze(exemplars),
  });
}

export function parseMetadataLine(
  line: string,
  validationScheme: MetricNameValidationScheme,
): Readonly<{ field: 'type' | 'help' | 'unit'; name: string; value: string }> {
  const directive = line.match(/^# (TYPE|HELP|UNIT) ([\s\S]*)$/u);
  if (!directive) {throw new Error('Unsupported OpenMetrics comment or metadata line');}
  const fieldText = directive[1];
  const rest = directive[2]!;
  const name = readMetricName(rest, 0);
  validateMetricName(name.value, validationScheme);
  if (!isWhitespace(rest[name.next])) {throw new Error(`Expected a value after ${fieldText} metric name`);}
  const valueStart = skipWhitespace(rest, name.next);
  const rawValue = rest.slice(valueStart);
  if (fieldText === 'HELP') {
    return Object.freeze({ field: 'help', name: name.value, value: readHelpText(rawValue) });
  }
  if (fieldText === 'UNIT') {
    if (rawValue && !/^[a-zA-Z0-9_:]+$/u.test(rawValue)) {throw new Error('UNIT value must be an unquoted metric-name token');}
    return Object.freeze({ field: 'unit', name: name.value, value: rawValue });
  }
  const metricType = rawValue as MetricType;
  if (!['unknown', 'counter', 'gauge', 'histogram', 'gaugehistogram', 'summary', 'info', 'stateset'].includes(metricType)) {
    throw new Error(`Invalid metric type ${JSON.stringify(rawValue)}`);
  }
  if (metricType === 'info' && !name.value.endsWith('_info')) {
    throw new Error(`Info metric family name ${JSON.stringify(name.value)} must end with _info`);
  }
  return Object.freeze({ field: 'type', name: name.value, value: metricType });
}

export function readHelpText(value: string): string {
  let decoded = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character !== '\\') {
      decoded += character;
      continue;
    }
    const escaped = value[index + 1];
    if (escaped === undefined) {throw new Error('Unterminated escape sequence in HELP text');}
    decoded += escaped === 'n' ? '\n' : escaped;
    index += 1;
  }
  return decoded;
}

export function parseCompositeFields(value: string, allowedFields: readonly string[]): Map<string, string> {
  const body = value.slice(1, -1);
  if (/\s/u.test(body)) {throw new Error('Whitespace is not allowed inside a composite value');}
  const fields = new Map<string, string>();
  let index = 0;
  let previousOrder = -1;
  while (index < body.length) {
    const colon = body.indexOf(':', index);
    if (colon < 0) {throw new Error('Composite field is missing a colon');}
    const name = body.slice(index, colon);
    const fieldOrder = compositeFieldOrder.indexOf(name);
    if (fieldOrder < 0 || !allowedFields.includes(name)) {throw new Error(`Unknown composite field ${JSON.stringify(name)}`);}
    if (fields.has(name)) {throw new Error(`Duplicate composite field ${JSON.stringify(name)}`);}
    if (fieldOrder < previousOrder) {throw new Error('Composite fields must appear in specification order');}
    previousOrder = fieldOrder;
    index = colon + 1;
    const start = index;
    if (body[index] === '[') {
      const close = body.indexOf(']', index + 1);
      if (close < 0) {throw new Error(`Unterminated ${name} list`);}
      index = close + 1;
    } else {
      while (index < body.length && body[index] !== ',') {index += 1;}
    }
    if (index === start) {throw new Error(`Missing value for composite field ${name}`);}
    fields.set(name, body.slice(start, index));
    if (index < body.length) {
      if (body[index] !== ',') {throw new Error('Expected a comma between composite fields');}
      index += 1;
      if (index >= body.length) {throw new Error('Trailing commas are not allowed in a composite value');}
    }
  }
  return fields;
}

export function requireField(fields: ReadonlyMap<string, string>, key: string): string {
  const value = fields.get(key);
  if (value === undefined) {throw new Error(`Missing required field: ${key}`);}
  return value;
}

export function parsePairs(raw: string, key: string): readonly (readonly [string, string])[] {
  if (!raw.startsWith('[') || !raw.endsWith(']')) {throw new Error(`${key} must be a bracketed list`);}
  const body = raw.slice(1, -1);
  if (!body) {return Object.freeze([]);}
  return Object.freeze(body.split(',').map((part) => {
    const separator = part.indexOf(':');
    if (separator <= 0 || separator !== part.lastIndexOf(':') || separator === part.length - 1) {
      throw new Error(`Invalid ${key} entry ${JSON.stringify(part)}`);
    }
    return Object.freeze([part.slice(0, separator), part.slice(separator + 1)] as const);
  }));
}

export function parseClassicBuckets(raw: string, totalCount: number, integerCounts: boolean): readonly ClassicBucket[] {
  const parts = parsePairs(raw, 'bucket');
  if (parts.length === 0) {throw new Error('Classic histogram bucket list must not be empty');}
  let previousBound = Number.NEGATIVE_INFINITY;
  let previousCount = 0;
  let hasPreviousBound = false;
  let hasPositiveInfinity = false;
  const buckets = parts.map(([boundText, countText]) => {
    const bound = parseNumber(boundText);
    const count = parseNumber(countText);
    if (Number.isNaN(bound) || (hasPreviousBound && bound <= previousBound)) {
      throw new Error('Classic histogram bucket bounds must be strictly increasing');
    }
    if (!Number.isFinite(count) || count < 0 || (integerCounts && !Number.isInteger(count))) {
      throw new Error(`Invalid classic histogram bucket count ${JSON.stringify(countText)}`);
    }
    if (count < previousCount) {throw new Error('Classic histogram bucket counts must be cumulative');}
    if (bound === Infinity) {
      hasPositiveInfinity = true;
      if (count !== totalCount) {throw new Error('The +Inf bucket count must equal the histogram count');}
    }
    previousBound = bound;
    hasPreviousBound = true;
    previousCount = count;
    return Object.freeze({ bound, boundText, count });
  });
  if (!hasPositiveInfinity || buckets.at(-1)?.bound !== Infinity) {
    throw new Error('Classic histogram buckets must end with a +Inf threshold');
  }
  return Object.freeze(buckets);
}

export function parseSpans(raw: string, key: string): readonly HistogramSpan[] {
  const pairs = parsePairs(raw, key);
  return Object.freeze(pairs.map(([offsetText, lengthText], index) => {
    if (!/^[+-]?\d+$/u.test(offsetText) || !/^\d+$/u.test(lengthText)) {throw new Error(`Invalid ${key} span`);}
    const offset = Number(offsetText);
    const length = Number(lengthText);
    if (!Number.isInteger(offset) || offset < -2_147_483_648 || offset > 2_147_483_647
      || !Number.isSafeInteger(length) || length < 0 || length > 4_294_967_295
      || (index > 0 && offset < 0)) {throw new Error(`Invalid ${key} span`);}
    return Object.freeze({ offset, length });
  }));
}

export function parseBucketArray(raw: string, key: string): readonly string[] {
  if (!raw.startsWith('[') || !raw.endsWith(']')) {throw new Error(`${key} must be a bracketed list`);}
  const body = raw.slice(1, -1);
  return Object.freeze(body ? body.split(',') : []);
}

export function toIntegerDeltas(values: readonly bigint[]): readonly bigint[] {
  let previous = 0n;
  return Object.freeze(values.map((value) => {
    const delta = value - previous;
    previous = value;
    if (delta < minInt64 || delta > maxInt64) {throw new RangeError('Native histogram bucket delta is outside the int64 range');}
    return delta;
  }));
}

export function parseNativeHistogram(fields: ReadonlyMap<string, string>, isGauge: boolean): NativeHistogramFields {
  const countKey = isGauge ? 'gcount' : 'count';
  const sumKey = isGauge ? 'gsum' : 'sum';
  const countRaw = requireField(fields, countKey);
  const count = parseNumber(countRaw);
  const sum = parseNumber(requireField(fields, sumKey));
  const schemaText = requireField(fields, 'schema');
  if (!/^[+-]?\d+$/u.test(schemaText)) {throw new Error('Native histogram schema must be an integer');}
  const schema = Number(schemaText);
  if (!Number.isInteger(schema) || schema < -4 || schema > 8) {throw new Error('Native histogram schema must be between -4 and 8');}
  const zeroThreshold = parseNumber(requireField(fields, 'zero_threshold'));
  const zeroCountRaw = requireField(fields, 'zero_count');
  const zeroCount = parseNumber(zeroCountRaw);
  if (!Number.isFinite(zeroThreshold) || zeroThreshold < 0) {throw new Error('zero_threshold must be finite and non-negative');}
  if (!Number.isFinite(zeroCount) || zeroCount < 0) {throw new Error('zero_count must be finite and non-negative');}

  const negativeSpansRaw = fields.get('negative_spans');
  const negativeBucketsRaw = fields.get('negative_buckets');
  const positiveSpansRaw = fields.get('positive_spans');
  const positiveBucketsRaw = fields.get('positive_buckets');
  if ((negativeSpansRaw === undefined) !== (negativeBucketsRaw === undefined)) {
    throw new Error('negative_spans and negative_buckets must be provided together');
  }
  if ((positiveSpansRaw === undefined) !== (positiveBucketsRaw === undefined)) {
    throw new Error('positive_spans and positive_buckets must be provided together');
  }
  const negativeSpans = negativeSpansRaw === undefined ? Object.freeze([]) : parseSpans(negativeSpansRaw, 'negative_spans');
  const positiveSpans = positiveSpansRaw === undefined ? Object.freeze([]) : parseSpans(positiveSpansRaw, 'positive_spans');
  const negativeRaw = negativeBucketsRaw === undefined ? Object.freeze([]) : parseBucketArray(negativeBucketsRaw, 'negative_buckets');
  const positiveRaw = positiveBucketsRaw === undefined ? Object.freeze([]) : parseBucketArray(positiveBucketsRaw, 'positive_buckets');
  const allRawCounts = [countRaw, zeroCountRaw, ...negativeRaw, ...positiveRaw];
  const allIntegerSyntax = allRawCounts.every((raw) => integerPattern.test(raw));
  const integerCounts = allIntegerSyntax ? allRawCounts.map((raw) => BigInt(raw)) : [];
  const integerRepresentation = allIntegerSyntax
    && integerCounts.every((value) => value <= maxUint64);
  let input: NativeHistogramInput;
  if (integerRepresentation) {
    const positiveCounts = positiveRaw.map((raw) => BigInt(raw));
    const negativeCounts = negativeRaw.map((raw) => BigInt(raw));
    input = {
      representation: 'integer',
      schema,
      count: BigInt(countRaw),
      sum,
      zeroCount: BigInt(zeroCountRaw),
      zeroThreshold,
      negativeSpans,
      positiveSpans,
      negativeDeltas: toIntegerDeltas(negativeCounts),
      positiveDeltas: toIntegerDeltas(positiveCounts),
      customValues: [],
      counterResetHint: isGauge ? 'gauge' : 'unknown',
    };
  } else {
    const parseBucketCounts = (values: readonly string[], key: string): readonly number[] => Object.freeze(values.map((raw) => {
      const value = parseNumber(raw);
      if (!Number.isFinite(value) || value < 0) {throw new Error(`${key} values must be finite and non-negative`);}
      return value;
    }));
    input = {
      representation: 'float',
      schema,
      count,
      sum,
      zeroCount,
      zeroThreshold,
      negativeSpans,
      positiveSpans,
      negativeCounts: parseBucketCounts(negativeRaw, 'negative_buckets'),
      positiveCounts: parseBucketCounts(positiveRaw, 'positive_buckets'),
      customValues: [],
      counterResetHint: isGauge ? 'gauge' : 'unknown',
    };
  }
  return Object.freeze({ input });
}

export function parseSummary(fields: ReadonlyMap<string, string>): Readonly<{ count: number; sum: number; quantiles: readonly Readonly<{ quantile: number; value: number }>[] }> {
  const count = parseNumber(requireField(fields, 'count'));
  const sum = parseNumber(requireField(fields, 'sum'));
  if (!Number.isFinite(count) || count < 0 || !Number.isInteger(count)) {throw new Error('Summary count must be a non-negative integer');}
  if (Number.isNaN(sum)) {throw new Error('Summary sum must not be NaN');}
  const pairs = parsePairs(requireField(fields, 'quantile'), 'quantile');
  let previousQuantile = -Infinity;
  const quantiles = pairs.map(([quantileText, valueText]) => {
    const quantile = parseNumber(quantileText);
    const value = parseNumber(valueText);
    if (!Number.isFinite(quantile) || quantile < 0 || quantile > 1 || quantile <= previousQuantile) {
      throw new Error('Summary quantiles must be unique, sorted, and between 0 and 1');
    }
    previousQuantile = quantile;
    return Object.freeze({ quantile, value });
  });
  return Object.freeze({ count, sum, quantiles: Object.freeze(quantiles) });
}

export function parseExemplarLabelNames(labels: readonly Label[], validationScheme: MetricNameValidationScheme): void {
  for (const label of labels) {
    validateLabelName(label.name, validationScheme);
  }
}
