import { getLabel, labelsFingerprint, normalizeLabels, type Label } from '../../model/index.js';
import { getPromQLFunctionArity } from '../functions.js';
import type { Expression, PromQLMatrix, PromQLScalar, PromQLString, PromQLValue, PromQLVector, PromQLVectorSample, VectorMatching } from '../ast.js';
import { type FloatSample, type TimeSeries } from '../../model/sample.js';
import { type PromQLQueryContext } from './engine-query-cost.js';

export const maxSignedInteger = 9_223_372_036_854_775_807n;

const immutableLabelSets = new WeakSet<readonly Label[]>();
const absentLabelsBySelector = new WeakMap<
  Expression,
  Map<boolean, readonly Label[]>
>();
const metricNameRemovedLabelCache = new WeakMap<readonly Label[], Map<boolean, readonly Label[]>>();
const binaryResultLabelsCache = new WeakMap<
  readonly Label[],
  WeakMap<readonly Label[], Map<string, readonly Label[]>>
>();
const vectorMatchingResultLabelsKeys = new WeakMap<object, Readonly<{
  mode: VectorMatching['mode'] | undefined;
  cardinality: VectorMatching['cardinality'] | undefined;
  labels: readonly string[];
  include: readonly string[];
  key: string;
}>>();
const vectorMatchingKeysByLabelSet = new WeakMap<object, Readonly<{
  labels: readonly string[];
  keysByLabelSet: WeakMap<readonly Label[], string>;
}>>();

function hasImmutableLabels(labels: readonly Label[]): boolean {
  if (immutableLabelSets.has(labels)) {return true;}
  if (!Object.isFrozen(labels) || !labels.every(Object.isFrozen)) {return false;}
  immutableLabelSets.add(labels);
  return true;
}

function vectorMatchingResultLabelsKey(matching: VectorMatching | undefined): string {
  if (!matching) {return '' ;}
  const cached = vectorMatchingResultLabelsKeys.get(matching);
  if (cached
    && cached.mode === matching.mode
    && cached.cardinality === matching.cardinality
    && cached.labels.length === matching.labels.length
    && cached.labels.every((name, index) => name === matching.labels[index])
    && cached.include.length === (matching.include?.length ?? 0)
    && cached.include.every((name, index) => name === matching.include?.[index])) {
    return cached.key;
  }
  const labels = [...matching.labels];
  const include = [...(matching.include ?? [])];
  const key = JSON.stringify([matching.mode ?? null, matching.cardinality ?? null, labels, include]);
  vectorMatchingResultLabelsKeys.set(matching, {
    mode: matching.mode,
    cardinality: matching.cardinality,
    labels,
    include,
    key,
  });
  return key;
}

export function compareNaturalStrings(left: string, right: string): number {
  const leftChunks = left.match(/\d+|\D+/gu) ?? [];
  const rightChunks = right.match(/\d+|\D+/gu) ?? [];
  for (let index = 0; index < leftChunks.length; index += 1) {
    const leftChunk = leftChunks[index]!;
    const rightChunk = rightChunks[index];
    if (rightChunk === undefined) {return 1;}
    if (/^\d+$/u.test(leftChunk) && /^\d+$/u.test(rightChunk)) {
      const leftNumber = BigInt(leftChunk);
      const rightNumber = BigInt(rightChunk);
      if (leftNumber <= maxSignedInteger && rightNumber <= maxSignedInteger) {
        if (leftNumber < rightNumber) {return -1;}
        if (leftNumber > rightNumber) {return 1;}
        continue;
      }
    }
    if (leftChunk < rightChunk) {return -1;}
    if (leftChunk > rightChunk) {return 1;}
  }
  return Math.sign(leftChunks.length - rightChunks.length);
}

export function parseHistogramBucketBound(value: string): number {
  if (value === '+Inf' || value === 'Inf') {return Infinity;}
  if (value === '-Inf') {return -Infinity;}
  return Number(value);
}

export function histogramFunctionValue(name: string, count: number, sum: number, variance: number | undefined): number {
  if (name === 'histogram_count') {return count;}
  if (name === 'histogram_sum') {return sum;}
  if (name === 'histogram_avg') {return sum / count;}
  if (name === 'histogram_stddev') {return Math.sqrt(variance!);}
  return variance!;
}

export function temporalFunctionValue(name: string, context: PromQLQueryContext): number {
  if (name === 'start') {return context.start;}
  if (name === 'end') {return context.end;}
  if (name === 'step') {return context.step;}
  return context.end - context.start;
}

export function compareLabels(left: readonly Label[], right: readonly Label[]): number {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const leftLabel = left[index];
    const rightLabel = right[index];
    if (!leftLabel || !rightLabel) {continue;}
    if (leftLabel.name < rightLabel.name) {return -1;}
    if (leftLabel.name > rightLabel.name) {return 1;}
    if (leftLabel.value < rightLabel.value) {return -1;}
    if (leftLabel.value > rightLabel.value) {return 1;}
  }
  return Math.sign(left.length - right.length);
}

export const dateFunctions: Readonly<Record<string, (date: Date) => number>> = {
  day_of_month: (date) => date.getUTCDate(),
  day_of_week: (date) => date.getUTCDay(),
  day_of_year: (date) => {
    const yearStart = new Date(date.getTime());
    yearStart.setUTCMonth(0, 1);
    yearStart.setUTCHours(0, 0, 0, 0);
    return Math.floor((date.getTime() - yearStart.getTime()) / 86_400_000) + 1;
  },
  days_in_month: (date) => {
    const monthStart = new Date(date.getTime());
    monthStart.setUTCDate(1);
    monthStart.setUTCMonth(date.getUTCMonth() + 1);
    monthStart.setUTCDate(0);
    return monthStart.getUTCDate();
  },
  hour: (date) => date.getUTCHours(),
  minute: (date) => date.getUTCMinutes(),
  month: (date) => date.getUTCMonth() + 1,
  year: (date) => date.getUTCFullYear(),
};

export function validateFunctionArity(name: string, actual: number): void {
  const arity = getPromQLFunctionArity(name);
  if (!arity) {throw new TypeError(`Unknown PromQL function ${JSON.stringify(name)}`);}
  if (actual >= arity.minimum && actual <= arity.maximum) {return;}
  let range: string;
  if (arity.minimum === arity.maximum) {
    range = `${arity.minimum}`;
  } else if (arity.maximum === Number.POSITIVE_INFINITY) {
    range = `${arity.minimum} or more`;
  } else {
    range = `${arity.minimum} to ${arity.maximum}`;
  }
  throw new TypeError(`${name} expects ${range} argument${arity.minimum === 1 && arity.maximum === 1 ? '' : 's'}`);
}

export function scalar(value: number): PromQLScalar {
  return { kind: 'scalar', value };
}

export function stringValue(value: string): PromQLString {
  return { kind: 'string', value };
}

export function vector(samples: readonly PromQLVectorSample[]): PromQLVector {
  return { kind: 'vector', samples };
}

export type FloatPromQLVector = Readonly<{ kind: 'vector'; samples: readonly FloatSample[] }>;

export function matrix(series: readonly TimeSeries[]): PromQLMatrix {
  return { kind: 'matrix', series };
}

export function asVector(value: PromQLValue, context: string): PromQLVector {
  if (value.kind !== 'vector') {throw new TypeError(`${context} expects an instant vector`);}
  return value;
}

export function asScalar(value: PromQLValue, context: string): number {
  if (value.kind !== 'scalar') {throw new TypeError(`${context} expects a scalar`);}
  return value.value;
}

export function asString(value: PromQLValue, context: string): string {
  if (value.kind !== 'string') {throw new TypeError(`${context} expects a string literal`);}
  return value.value;
}

export function removeMetricName(labels: readonly Label[], dropTypeAndUnitLabels = false): readonly Label[] {
  const cacheable = hasImmutableLabels(labels);
  const cached = cacheable ? metricNameRemovedLabelCache.get(labels)?.get(dropTypeAndUnitLabels) : undefined;
  if (cached) {return cached;}
  const filtered = labels.filter(({ name }) => name !== '__name__'
    && (!dropTypeAndUnitLabels || (name !== '__type__' && name !== '__unit__')));
  if (!cacheable) {return filtered;}
  const result = Object.freeze(filtered);
  const entries = metricNameRemovedLabelCache.get(labels) ?? new Map<boolean, readonly Label[]>();
  entries.set(dropTypeAndUnitLabels, result);
  metricNameRemovedLabelCache.set(labels, entries);
  return result;
}

export function labelsForAbsent(expression: Expression | undefined, dropTypeAndUnitLabels = false): readonly Label[] {
  if (expression?.kind !== 'selector') {return [];}
  const cacheable = Object.isFrozen(expression)
    && Object.isFrozen(expression.matchers)
    && expression.matchers.every((matcher) => Object.isFrozen(matcher));
  const cached = cacheable
    ? absentLabelsBySelector.get(expression)?.get(dropTypeAndUnitLabels)
    : undefined;
  if (cached) {return cached;}
  const seen = new Set<string>();
  const exact = new Map<string, string>();
  for (const { name, operator, value } of expression.matchers) {
    if (name === '__name__'
      || (dropTypeAndUnitLabels
        && (name === '__type__' || name === '__unit__'))) {
      continue;
    }
    if (operator === '=' && !seen.has(name)) {
      seen.add(name);
      exact.set(name, value);
    } else {
      exact.delete(name);
    }
  }
  const labels = normalizeLabels(
    [...exact].map(([name, value]) => ({ name, value })),
  );
  if (cacheable) {
    const cachedByFeature =
      absentLabelsBySelector.get(expression) ??
      new Map<boolean, readonly Label[]>();
    cachedByFeature.set(dropTypeAndUnitLabels, labels);
    absentLabelsBySelector.set(expression, cachedByFeature);
  }
  return labels;
}

export function labelsForMatching(
  labels: readonly Label[],
  matching?: VectorMatching,
  dropTypeAndUnitLabels = false,
): readonly Label[] {
  if (!matching) {return removeMetricName(labels, dropTypeAndUnitLabels);}
  const selected = new Set(matching.labels);
  if (matching.mode === 'on') {return labels.filter(({ name }) => selected.has(name));}
  return labels.filter(({ name }) => name !== '__name__'
    && (!dropTypeAndUnitLabels || (name !== '__type__' && name !== '__unit__'))
    && !selected.has(name));
}

export function matchingKey(
  labels: readonly Label[],
  matching?: VectorMatching,
  dropTypeAndUnitLabels = false,
): string {
  if (matching?.mode === 'on') {
    if (hasImmutableLabels(labels)) {
      let cached = vectorMatchingKeysByLabelSet.get(matching);
      if (!cached || cached.labels.length !== matching.labels.length
        || !cached.labels.every((name, index) => name === matching.labels[index])) {
        cached = { labels: [...matching.labels], keysByLabelSet: new WeakMap() };
        vectorMatchingKeysByLabelSet.set(matching, cached);
      }
      const key = cached.keysByLabelSet.get(labels);
      if (key !== undefined) {return key;}
      const computed = labelsFingerprint(matching.labels.map((name) => ({ name, value: getLabel(labels, name) ?? '' })));
      cached.keysByLabelSet.set(labels, computed);
      return computed;
    }
    return labelsFingerprint(matching.labels.map((name) => ({ name, value: getLabel(labels, name) ?? '' })));
  }
  return labelsFingerprint(labelsForMatching(labels, matching, dropTypeAndUnitLabels));
}

export function resultLabels(
  left: PromQLVectorSample,
  right: PromQLVectorSample,
  matching: VectorMatching | undefined,
  operator: string,
  useBool: boolean,
  delayedNameRemoval = false,
  dropTypeAndUnitLabels = false,
): readonly Label[] {
  const canCache = hasImmutableLabels(left.labels) && hasImmutableLabels(right.labels);
  const optionKey = `${operator}\0${Number(useBool)}\0${Number(delayedNameRemoval)}\0${Number(dropTypeAndUnitLabels)}\0${vectorMatchingResultLabelsKey(matching)}`;
  let resultLabelsByOption: Map<string, readonly Label[]> | undefined;
  if (canCache) {
    let labelsByRight = binaryResultLabelsCache.get(left.labels);
    if (!labelsByRight) {
      labelsByRight = new WeakMap();
      binaryResultLabelsCache.set(left.labels, labelsByRight);
    }
    resultLabelsByOption = labelsByRight.get(right.labels);
    const cached = resultLabelsByOption?.get(optionKey);
    if (cached) {return cached;}
  }
  const groupRight = matching?.cardinality === 'one-to-many';
  const base = groupRight ? right.labels : left.labels;
  const includeFrom = groupRight ? left.labels : right.labels;
  const includeNames = matching?.include ?? [];
  const comparison = isComparison(operator);
  const trimming = operator === '</' || operator === '>/';
  const preserveName = (comparison || trimming) && !useBool
    && (matching?.mode !== 'on' || matching?.cardinality !== undefined);
  const labels = new Map((preserveName || delayedNameRemoval ? base : removeMetricName(base, dropTypeAndUnitLabels))
    .map(({ name, value }) => [name, value]));
  applyVectorMatching(labels, matching);
  applyIncludedLabels(labels, includeFrom, includeNames);
  restoreComparisonMetricName(labels, right.labels, comparison, useBool, matching);
  const result = normalizeLabels([...labels].map(([name, value]) => ({ name, value })));
  if (canCache) {
    resultLabelsByOption ??= new Map();
    resultLabelsByOption.set(optionKey, result);
    const labelsByRight = binaryResultLabelsCache.get(left.labels)!;
    labelsByRight.set(right.labels, resultLabelsByOption);
  }
  return result;
}

function applyVectorMatching(labels: Map<string, string>, matching: VectorMatching | undefined): void {
  if (!matching || matching.cardinality !== undefined) {return;}
  if (matching.mode === 'on') {
    const selected = new Set(matching.labels);
    for (const name of labels.keys()) {
      if (!selected.has(name)) {labels.delete(name);}
    }
    return;
  }
  for (const name of matching.labels) {labels.delete(name);}
}

function applyIncludedLabels(
  labels: Map<string, string>,
  includeFrom: readonly Label[],
  includeNames: readonly string[],
): void {
  for (const name of includeNames) {
    const value = getLabel(includeFrom, name);
    if (value !== undefined && value !== '') {labels.set(name, value);}
    else {labels.delete(name);}
  }
}

function restoreComparisonMetricName(
  labels: Map<string, string>,
  rightLabels: readonly Label[],
  comparison: boolean,
  useBool: boolean,
  matching: VectorMatching | undefined,
): void {
  if (!comparison || useBool || matching?.cardinality !== 'one-to-many') {return;}
  const metricName = getLabel(rightLabels, '__name__');
  if (metricName !== undefined) {labels.set('__name__', metricName);}
}

export function prometheusPow(left: number, right: number): number {
  if (right === 0 || left === 1) {return 1;}
  if (left === -1 && (right === Infinity || right === -Infinity)) {return 1;}
  return left ** right;
}

type BitwiseOperator = 'bitand' | 'bitor' | 'bitxor';

const bitwiseOperations: Readonly<Record<BitwiseOperator, (left: bigint, right: bigint) => bigint>> = {
  bitand: (left, right) => left & right,
  bitor: (left, right) => left | right,
  bitxor: (left, right) => left ^ right,
};

const operatorFunctions: Readonly<Record<string, (left: number, right: number) => number>> = {
  '+': (left, right) => left + right,
  '-': (left, right) => left - right,
  '*': (left, right) => left * right,
  '/': (left, right) => left / right,
  '%': (left, right) => left % right,
  '^': prometheusPow,
  atan2: Math.atan2,
  bitand: (left, right) => applyBitwiseOperator('bitand', left, right),
  bitor: (left, right) => applyBitwiseOperator('bitor', left, right),
  bitxor: (left, right) => applyBitwiseOperator('bitxor', left, right),
  '</': () => Number.NaN,
  '>/': () => Number.NaN,
  '==': (left, right) => Number(left === right),
  '!=': (left, right) => Number(left !== right),
  '>': (left, right) => Number(left > right),
  '<': (left, right) => Number(left < right),
  '>=': (left, right) => Number(left >= right),
  '<=': (left, right) => Number(left <= right),
};

function applyBitwiseOperator(operator: BitwiseOperator, left: number, right: number): number {
  if (!Number.isSafeInteger(left) || left < 0 || !Number.isSafeInteger(right) || right < 0) {
    return Number.NaN;
  }
  return Number(bitwiseOperations[operator](BigInt(left), BigInt(right)));
}

export function applyOperator(operator: string, left: number, right: number): number {
  const apply = operatorFunctions[operator];
  if (!apply) {throw new TypeError(`Unsupported PromQL operator ${JSON.stringify(operator)}`);}
  return apply(left, right);
}

export type ComparisonOperator = '==' | '!=' | '>' | '<' | '>=' | '<=';

export function isComparison(operator: string): operator is ComparisonOperator {
  return operator === '==' || operator === '!=' || operator === '>'
    || operator === '<' || operator === '>=' || operator === '<=';
}

export function compareValues(operator: ComparisonOperator, left: number, right: number): boolean {
  switch (operator) {
    case '==': return left === right;
    case '!=': return left !== right;
    case '>': return left > right;
    case '<': return left < right;
    case '>=': return left >= right;
    case '<=': return left <= right;
  }
}
