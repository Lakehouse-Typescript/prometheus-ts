import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parsePrometheusYaml as parseYaml } from '../util/prometheus-yaml.js';
import { parsePromQL } from '../promql/parser.js';
import {
  validatePromQLExpression, type PromQLAstOptions,
} from '../promql/translate.js';
import type { Expression } from '../promql/ast.js';
import { parseDuration } from '../util/duration.js';
import { resolveFilePatterns } from '../util/glob.js';
import { log } from '../util/logger.js';
import { validateMetricName } from '../model/labels.js';
import { METRIC_TYPES, type MetricType } from '../model/metadata.js';

export type RecordingRuleMetadata = Readonly<{
  help?: string;
  type?: MetricType;
  unit?: string;
}>;

export type RecordingRule = Readonly<{
  kind: 'recording';
  record: string;
  expression: string;
  labels: Readonly<Record<string, string>>;
  metadata?: RecordingRuleMetadata;
  preservesSchema: boolean;
}>;

export type AlertingRule = Readonly<{
  kind: 'alerting';
  alert: string;
  expression: string;
  forMs: number;
  keepFiringForMs: number;
  labels: Readonly<Record<string, string>>;
  annotations: Readonly<Record<string, string>>;
}>;

export type Rule = RecordingRule | AlertingRule;

export type RuleGroup = Readonly<{
  name: string;
  file: string;
  intervalMs: number;
  queryOffsetMs: number;
  limit: number;
  labels: Readonly<Record<string, string>>;
  rules: readonly Rule[];
}>;

export type RuleParsingOptions = PromQLAstOptions & Readonly<{
  ignoreUnknownFields?: boolean;
  allowUnquotedUTF8Names?: boolean;
  defaultQueryOffsetMs?: number;
}>;

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, context: string): string {
  if (typeof value !== 'string' || value.length === 0) {throw new TypeError(`${context} must be a non-empty string`);}
  return value;
}

function knownFields(value: Record<string, unknown>, fields: readonly string[], context: string, ignoreUnknown: boolean): void {
  if (ignoreUnknown) {return;}
  const allowed = new Set(fields);
  const unknown = Object.keys(value).find((field) => !allowed.has(field));
  if (unknown) {throw new TypeError(`${context}.${unknown} is not a supported field`);}
}

function labels(value: unknown, context: string): Readonly<Record<string, string>> {
  if (value === undefined) {return {};}
  const record = asRecord(value, context);
  const result: Record<string, string> = {};
  for (const [name, labelValue] of Object.entries(record)) {
    if (labelValue !== null && typeof labelValue !== 'string'
      && typeof labelValue !== 'number' && typeof labelValue !== 'boolean') {
      throw new TypeError(`${context}.${name} must be a scalar`);
    }
    result[name] = labelValue === null ? '' : String(labelValue);
  }
  return Object.freeze(result);
}

function recordingRuleMetadata(value: unknown, context: string, ignoreUnknown: boolean): RecordingRuleMetadata | undefined {
  if (value === undefined) {return undefined;}
  const record = asRecord(value, context);
  knownFields(record, ['help', 'type', 'unit'], context, ignoreUnknown);
  const result: { help?: string; type?: MetricType; unit?: string } = {};
  for (const field of ['help', 'unit'] as const) {
    const entry = record[field];
    if (entry === undefined) {continue;}
    if (typeof entry !== 'string') {throw new TypeError(`${context}.${field} must be a string`);}
    if (entry.length > 0) {result[field] = entry;}
  }
  if (record.type !== undefined) {
    if (typeof record.type !== 'string' || !METRIC_TYPES.includes(record.type as MetricType)) {
      throw new TypeError(`${context}.type must be one of ${METRIC_TYPES.filter((type) => type !== 'unknown').join(', ')}, or unknown`);
    }
    if (record.type !== 'unknown') {result.type = record.type as MetricType;}
  }
  return Object.keys(result).length === 0 ? undefined : Object.freeze(result);
}

function isScalarExpression(expression: Expression): boolean {
  return expression.kind === 'number' || (expression.kind === 'call' && expression.name === 'scalar');
}

function preservesRecordingSchema(expression: Expression): boolean {
  switch (expression.kind) {
    case 'selector':
      return true;
    case 'aggregate':
      return ['topk', 'bottomk', 'limitk', 'limit_ratio'].includes(expression.operator)
        && preservesRecordingSchema(expression.expression);
    case 'binary': {
      if (expression.operator === 'and' || expression.operator === 'unless') {
        return preservesRecordingSchema(expression.left);
      }
      if (expression.operator === 'or') {
        return preservesRecordingSchema(expression.left) && preservesRecordingSchema(expression.right);
      }
      const isComparison = ['==', '!=', '>', '<', '>=', '<='].includes(expression.operator);
      if (!isComparison || expression.bool) {return false;}
      if (isScalarExpression(expression.right)) {return preservesRecordingSchema(expression.left);}
      if (isScalarExpression(expression.left)) {return preservesRecordingSchema(expression.right);}
      return false;
    }
    case 'call': {
      const first = expression.arguments[0];
      if (['sort', 'sort_desc', 'sort_by_label', 'sort_by_label_desc'].includes(expression.name)) {
        return first !== undefined && preservesRecordingSchema(first);
      }
      if (expression.name !== 'label_replace' && expression.name !== 'label_join') {return false;}
      const destination = expression.arguments[1];
      return first !== undefined
        && destination?.kind === 'string'
        && destination.value !== '__name__'
        && destination.value !== '__type__'
        && destination.value !== '__unit__'
        && preservesRecordingSchema(first);
    }
    default:
      return false;
  }
}

export async function resolveRuleFiles(
  baseDirectory: string,
  patterns: readonly string[],
  options: Readonly<{ allowMissing?: boolean }> = {},
): Promise<readonly string[]> {
  const files = new Set<string>();
  for (const pattern of patterns) {
    const matches = await resolveFilePatterns(baseDirectory, [pattern]);
    const isPattern = ['*', '?', '[', '{'].some((character) =>
      pattern.includes(character));
    if (matches.length === 0 && options.allowMissing) {
      log('warn', `Rule file pattern ${JSON.stringify(pattern)} matched no files`);
    }
    if (matches.length === 0 && !isPattern && !options.allowMissing) {
      throw new TypeError(
        `Rule file ${JSON.stringify(pattern)} does not exist`,
      );
    }
    for (const file of matches) {files.add(file);}
  }
  return [...files].sort();
}

function parseRule(
  value: unknown, context: string, options: RuleParsingOptions,
): Rule {
  const ignoreUnknown = options.ignoreUnknownFields ?? false;
  const record = asRecord(value, context);
  const expression = stringValue(record.expr, `${context}.expr`);
  let parsedExpression: Expression;
  try {
    parsedExpression = parsePromQL(expression, {
      allowUnquotedUTF8Names: options.allowUnquotedUTF8Names ?? false,
    });
    validatePromQLExpression(parsedExpression, options);
  } catch (error) {
    throw new TypeError(
      `${context}.expr: ${error instanceof Error
        ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const recordingName = record.record;
  const alertName = record.alert;
  if ((recordingName === undefined) === (alertName === undefined)) {
    throw new TypeError(`${context} must define exactly one of record or alert`);
  }
  if (recordingName !== undefined) {
    knownFields(record, ['record', 'expr', 'labels', 'metadata'], context, ignoreUnknown);
    const name = stringValue(recordingName, `${context}.record`);
    validateMetricName(name);
    const metadata = recordingRuleMetadata(record.metadata, `${context}.metadata`, ignoreUnknown);
    return Object.freeze({
      kind: 'recording',
      record: name,
      expression,
      labels: labels(record.labels, `${context}.labels`),
      ...(metadata === undefined ? {} : { metadata }),
      preservesSchema: preservesRecordingSchema(parsedExpression),
    });
  }
  if (record.metadata !== undefined) {throw new TypeError(`${context}.metadata is only valid for recording rules`);}
  knownFields(record, ['alert', 'expr', 'for', 'keep_firing_for', 'labels', 'annotations'], context, ignoreUnknown);
  const name = stringValue(alertName, `${context}.alert`);
  const forMs = record.for === undefined || record.for === 0
    ? 0 : parseDuration(stringValue(record.for, `${context}.for`));
  const keepFiringForMs = record.keep_firing_for === undefined
    || record.keep_firing_for === 0
    ? 0
    : parseDuration(stringValue(record.keep_firing_for, `${context}.keep_firing_for`));
  return Object.freeze({
    kind: 'alerting',
    alert: name,
    expression,
    forMs,
    keepFiringForMs,
    labels: labels(record.labels, `${context}.labels`),
    annotations: labels(record.annotations, `${context}.annotations`),
  });
}

export async function loadRuleGroups(
  files: readonly string[],
  defaultIntervalMs: number,
  options: RuleParsingOptions = {},
): Promise<readonly RuleGroup[]> {
  const ignoreUnknown = options.ignoreUnknownFields ?? false;
  const defaultQueryOffsetMs = options.defaultQueryOffsetMs ?? 0;
  if (!Number.isSafeInteger(defaultQueryOffsetMs) || defaultQueryOffsetMs < 0) {
    throw new RangeError('Default rule query offset must be a non-negative safe duration');
  }
  const groups: RuleGroup[] = [];
  for (const file of files) {
    // Like Prometheus, group names only need to be unique within one file.
    const names = new Set<string>();
    const source = await readFile(file, 'utf8');
    const root = asRecord(parseYaml(source), file);
    knownFields(root, ['groups'], file, ignoreUnknown);
    if (!Array.isArray(root.groups)) {throw new TypeError(`${file}.groups must be a sequence`);}
    for (const [groupIndex, rawGroup] of root.groups.entries()) {
      const context = `${file}.groups[${groupIndex}]`;
      const record = asRecord(rawGroup, context);
      knownFields(record, ['name', 'interval', 'query_offset', 'limit', 'labels', 'rules'], context, ignoreUnknown);
      const name = stringValue(record.name, `${context}.name`);
      if (names.has(name)) {throw new TypeError(`Duplicate rule group name ${JSON.stringify(name)} in ${file}`);}
      names.add(name);
      if (!Array.isArray(record.rules)) {throw new TypeError(`${context}.rules must be a sequence`);}
      const intervalMs = record.interval === undefined
        ? defaultIntervalMs
        : parseDuration(stringValue(record.interval, `${context}.interval`));
      const queryOffsetMs = record.query_offset === undefined
        ? defaultQueryOffsetMs
        : parseDuration(stringValue(record.query_offset, `${context}.query_offset`));
      const limit = record.limit === undefined ? 0 : Number(record.limit);
      if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {throw new RangeError(`${context}.interval must be positive`);}
      if (!Number.isSafeInteger(limit) || limit < 0) {throw new RangeError(`${context}.limit must be a non-negative integer`);}
      groups.push(Object.freeze({
        name,
        file,
        intervalMs,
        queryOffsetMs,
        limit,
        labels: labels(record.labels, `${context}.labels`),
        rules: Object.freeze(record.rules.map((rule, ruleIndex) => parseRule(
          rule,
          `${context}.rules[${ruleIndex}]`,
          options,
        ))),
      }));
    }
  }
  return Object.freeze(groups);
}

export function ruleFilesBaseDirectory(configFile: string): string {
  return dirname(resolve(configFile));
}
