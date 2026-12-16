import { normalizeLabels, type Label } from '../model/labels.js';
import {
  parseFloatValue,
  parseHistogram,
} from './rule-test-values.js';
export { parseValues, sameSpan } from './rule-test-values.js';
import type { NativeHistogram } from '../model/histogram.js';
import { parsePromQL } from '../promql/parser.js';
import { parseDuration } from '../util/duration.js';

type InputSeries = Readonly<{ series: string; values: string }>;

type AlertExpectation = Readonly<{
  labels: Readonly<Record<string, string>>;
  annotations: Readonly<Record<string, string>>;
}>;

export type AlertTest = Readonly<{
  evalTimeMs: number;
  alertname: string;
  expected: readonly AlertExpectation[];
}>;

type PromQLExpectation = Readonly<{
  labels: readonly Label[];
  value?: number;
  histogram?: NativeHistogram;
}>;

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

export function record(
  value: unknown,
  context: string,
): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    value instanceof Date
  ) {
    throw new TypeError(`${context} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

export function knownFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  context: string,
  ignoreUnknown: boolean,
): void {
  if (ignoreUnknown) {
    return;
  }
  const allowed = new Set(fields);
  const unknown = Object.keys(value).find((field) => !allowed.has(field));
  if (unknown) {
    throw new TypeError(`${context}.${unknown} is not a supported field`);
  }
}

function string(value: unknown, context: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${context} must be a non-empty string`);
  }
  return value;
}

function stringRecord(
  value: unknown,
  context: string,
): Readonly<Record<string, string>> {
  if (value === undefined) {
    return Object.freeze({});
  }
  const entries = record(value, context);
  const result: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const [name, labelValue] of Object.entries(entries)) {
    if (typeof labelValue !== 'string') {
      throw new TypeError(`${context}.${name} must be a string`);
    }
    result[name] = labelValue;
  }
  return Object.freeze(result);
}

export function stringArray(
  value: unknown,
  context: string,
): readonly string[] {
  if (value === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`${context} must be a sequence`);
  }
  return Object.freeze(
    value.map((item, index) => string(item, `${context}[${index}]`)),
  );
}

export function duration(
  value: unknown,
  context: string,
  fallback?: number,
): number {
  if (value === undefined && fallback !== undefined) {
    return fallback;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${context} must be a duration string`);
  }
  const sign = value.startsWith('-') ? -1 : 1;
  const magnitude = sign === -1 ? value.slice(1) : value;
  if (magnitude.length === 0) {
    throw new TypeError(`${context} must be a duration string`);
  }
  return sign * parseDuration(magnitude);
}

function startTimestamp(value: unknown, context: string): number {
  if (value === undefined) {
    return 0;
  }
  if (value instanceof Date) {
    const timestamp = value.getTime();
    if (Number.isSafeInteger(timestamp)) {
      return timestamp;
    }
    throw new RangeError(`${context} is outside the safe timestamp range`);
  }
  if (typeof value === 'number') {
    const timestamp = Math.round(value * 1_000);
    if (Number.isSafeInteger(timestamp)) {
      return timestamp;
    }
    throw new RangeError(`${context} is outside the safe timestamp range`);
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(
      `${context} must be a Unix timestamp or RFC3339 string`,
    );
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    const timestamp = Math.round(numeric * 1_000);
    if (Number.isSafeInteger(timestamp)) {
      return timestamp;
    }
  }
  const parsed = Date.parse(value);
  if (Number.isSafeInteger(parsed)) {
    return parsed;
  }
  throw new TypeError(`${context} must be a Unix timestamp or RFC3339 string`);
}

export function selectorLabels(
  source: string,
  context: string,
  allowUnquotedUTF8Names = false,
): readonly Label[] {
  const expression = parsePromQL(source, { allowUnquotedUTF8Names });
  if (
    expression.kind !== 'selector' ||
    expression.rangeMs !== undefined ||
    expression.at !== undefined ||
    expression.offsetMs !== 0 ||
    expression.offsetExpression !== undefined
  ) {
    throw new TypeError(`${context} must be a plain metric selector`);
  }
  if (expression.matchers.some((matcher) => matcher.operator !== '=')) {
    throw new TypeError(
      `${context}` +
        ' must use equality matchers so every ' +
        'input label has a fixed value',
    );
  }
  return normalizeLabels(
    expression.matchers.map(({ name, value }) => ({ name, value })),
  );
}

function parseExpectedLabels(
  source: string,
  context: string,
  allowUnquotedUTF8Names: boolean,
): readonly Label[] {
  if (source === '' || source === '{}') {
    return Object.freeze([]);
  }
  return selectorLabels(source, context, allowUnquotedUTF8Names);
}

function parseAlertTests(
  value: unknown,
  context: string,
  ignoreUnknown: boolean,
): readonly AlertTest[] {
  if (value === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`${context} must be a sequence`);
  }
  return Object.freeze(
    value.map((raw, index) => {
      const itemContext = `${context}[${index}]`;
      const item = record(raw, itemContext);
      knownFields(
        item,
        ['eval_time', 'alertname', 'exp_alerts'],
        itemContext,
        ignoreUnknown,
      );
      const alertname = string(item.alertname, `${itemContext}.alertname`);
      const rawExpected = item.exp_alerts === undefined ? [] : item.exp_alerts;
      if (!Array.isArray(rawExpected)) {
        throw new TypeError(`${itemContext}.exp_alerts must be a sequence`);
      }
      const expected = rawExpected.map((rawAlert, alertIndex) => {
        const alertContext = `${itemContext}.exp_alerts[${alertIndex}]`;
        const alert = record(rawAlert, alertContext);
        knownFields(
          alert,
          ['exp_labels', 'exp_annotations'],
          alertContext,
          ignoreUnknown,
        );
        const labels = {
          ...stringRecord(alert.exp_labels, `${alertContext}.exp_labels`),
          alertname,
        };
        return Object.freeze({
          labels: Object.freeze(labels),
          annotations: stringRecord(
            alert.exp_annotations,
            `${alertContext}.exp_annotations`,
          ),
        });
      });
      return Object.freeze({
        evalTimeMs: duration(item.eval_time, `${itemContext}.eval_time`),
        alertname,
        expected: Object.freeze(expected),
      });
    }),
  );
}

function parsePromQLTests(
  value: unknown,
  context: string,
  ignoreUnknown: boolean,
  allowUnquotedUTF8Names: boolean,
): readonly PromQLTest[] {
  if (value === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`${context} must be a sequence`);
  }
  return Object.freeze(
    value.map((raw, index) => {
      const itemContext = `${context}[${index}]`;
      const item = record(raw, itemContext);
      knownFields(
        item,
        ['eval_time', 'expr', 'exp_samples'],
        itemContext,
        ignoreUnknown,
      );
      const expression = string(item.expr, `${itemContext}.expr`);
      parsePromQL(expression, { allowUnquotedUTF8Names });
      const rawExpected =
        item.exp_samples === undefined ? [] : item.exp_samples;
      if (!Array.isArray(rawExpected)) {
        throw new TypeError(`${itemContext}.exp_samples must be a sequence`);
      }
      const expected = rawExpected.map((rawSample, sampleIndex) => {
        const sampleContext = `${itemContext}.exp_samples[${sampleIndex}]`;
        const sample = record(rawSample, sampleContext);
        knownFields(
          sample,
          ['labels', 'value', 'histogram'],
          sampleContext,
          ignoreUnknown,
        );
        const labels = parseExpectedLabels(
          string(sample.labels, `${sampleContext}.labels`),
          `${sampleContext}.labels`,
          allowUnquotedUTF8Names,
        );
        if (sample.histogram !== undefined && sample.histogram !== '') {
          if (typeof sample.histogram !== 'string') {
            throw new TypeError(`${sampleContext}.histogram must be a string`);
          }
          return Object.freeze({
            labels,
            histogram: parseHistogram(
              sample.histogram,
              `${sampleContext}.histogram`,
            ),
          });
        }
        let value: number | undefined;
        if (typeof sample.value === 'number') {
          value = sample.value;
        } else if (typeof sample.value === 'string') {
          value = parseFloatValue(sample.value, `${sampleContext}.value`);
        }
        if (value === undefined) {
          throw new TypeError(
            `${sampleContext} must define value or histogram`,
          );
        }
        return Object.freeze({ labels, value });
      });
      return Object.freeze({
        evalTimeMs: duration(item.eval_time, `${itemContext}.eval_time`),
        expression,
        expected: Object.freeze(expected),
      });
    }),
  );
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
  knownFields(
    item,
    [
      'name',
      'interval',
      'start_timestamp',
      'input_series',
      'alert_rule_test',
      'promql_expr_test',
      'external_labels',
      'external_url',
    ],
    context,
    ignoreUnknown,
  );
  const intervalMs = duration(
    item.interval,
    `${context}.interval`,
    evaluationIntervalMs,
  );
  if (intervalMs <= 0) {
    throw new RangeError(`${context}.interval must be positive`);
  }
  const name =
    item.name === undefined
      ? `test ${index + 1}`
      : string(item.name, `${context}.name`);
  const start = startTimestamp(
    item.start_timestamp,
    `${context}.start_timestamp`,
  );
  const rawSeries = item.input_series === undefined ? [] : item.input_series;
  if (!Array.isArray(rawSeries)) {
    throw new TypeError(`${context}.input_series must be a sequence`);
  }
  const inputSeries = rawSeries.map((entry, seriesIndex) => {
    const seriesContext = `${context}.input_series[${seriesIndex}]`;
    const series = record(entry, seriesContext);
    knownFields(series, ['series', 'values'], seriesContext, ignoreUnknown);
    return Object.freeze({
      series: string(series.series, `${seriesContext}.series`),
      values: string(series.values, `${seriesContext}.values`),
    });
  });
  const alertTests = parseAlertTests(
    item.alert_rule_test,
    `${context}.alert_rule_test`,
    ignoreUnknown,
  );
  const promqlTests = parsePromQLTests(
    item.promql_expr_test,
    `${context}.promql_expr_test`,
    ignoreUnknown,
    allowUnquotedUTF8Names,
  );
  const externalUrl = item.external_url === undefined ? '' : item.external_url;
  if (typeof externalUrl !== 'string') {
    throw new TypeError(`${context}.external_url must be a string`);
  }
  return Object.freeze({
    name,
    intervalMs,
    startTimestamp: start,
    inputSeries: Object.freeze(inputSeries),
    alertTests,
    promqlTests,
    externalLabels: stringRecord(
      item.external_labels,
      `${context}.external_labels`,
    ),
    externalUrl,
  });
}
