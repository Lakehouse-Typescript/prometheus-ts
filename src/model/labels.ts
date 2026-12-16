import { compilePrometheusRegex } from '../util/prometheus-regex.js';
import { compareUtf8Strings } from '../util/utf8.js';

export type Label = Readonly<{
  name: string;
  value: string;
}>;

export type MetricNameValidationScheme = 'utf8' | 'legacy';

export type MatcherOperator = '=' | '!=' | '=~' | '!~';

export type LabelMatcher = Readonly<{
  name: string;
  operator: MatcherOperator;
  value: string;
}>;

const compiledLabelMatchers = new WeakMap<
  LabelMatcher,
  { value: string; regex: ReturnType<typeof compilePrometheusRegex> }
>();

const legacyMetricName = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/u;
const legacyLabelName = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;
const normalizedLabelSets = new WeakMap<
  readonly Label[],
  MetricNameValidationScheme
>();
const immutableLabelSets = new WeakSet<readonly Label[]>();
const normalizedLabelFingerprints = new WeakMap<readonly Label[], string>();

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isValidQuotedName(name: string): boolean {
  return name.length > 0 && isWellFormedUnicode(name);
}

export function validateMetricName(
  name: string,
  scheme: MetricNameValidationScheme = 'utf8',
): void {
  const valid =
    scheme === 'legacy' ? legacyMetricName.test(name) : isValidQuotedName(name);
  if (!valid) {
    throw new TypeError(`Invalid metric name: ${JSON.stringify(name)}`);
  }
}

export function validateLabelName(
  name: string,
  scheme: MetricNameValidationScheme = 'utf8',
): void {
  if (name === '__name__') {
    return;
  }
  const valid =
    scheme === 'legacy' ? legacyLabelName.test(name) : isValidQuotedName(name);
  if (!valid) {
    throw new TypeError(`Invalid label name: ${JSON.stringify(name)}`);
  }
}

export function validateLabelNames(
  labels: readonly Label[],
  scheme: MetricNameValidationScheme = 'utf8',
): void {
  for (const { name, value } of labels) {
    validateLabelName(name, scheme);
    if (typeof value !== 'string' || !isWellFormedUnicode(value)) {
      throw new TypeError(`Invalid value for label ${JSON.stringify(name)}`);
    }
    if (name === '__name__') {
      validateMetricName(value, scheme);
    }
  }
}

export function normalizeLabels(
  labels: readonly Label[],
  scheme: MetricNameValidationScheme = 'utf8',
): readonly Label[] {
  if (normalizedLabelSets.get(labels) === scheme) {
    return labels;
  }
  const names = new Set<string>();
  const normalized = labels.map(({ name, value }) => {
    validateLabelName(name, scheme);
    if (typeof value !== 'string' || !isWellFormedUnicode(value)) {
      throw new TypeError(`Invalid value for label ${JSON.stringify(name)}`);
    }
    if (names.has(name)) {
      throw new TypeError(`Duplicate label name: ${JSON.stringify(name)}`);
    }
    names.add(name);
    return Object.freeze({ name, value });
  });
  normalized.sort((left, right) => compareUtf8Strings(left.name, right.name));
  const result = Object.freeze(normalized);
  normalizedLabelSets.set(result, scheme);
  immutableLabelSets.add(result);
  return result;
}

// Like Prometheus labels.WithoutEmpty: a label with an empty value is the same as an
// absent label.
export function withoutEmptyLabels(labels: readonly Label[]): readonly Label[] {
  if (!labels.some(({ value }) => value === '')) {
    return labels;
  }
  const kept = labels.filter(({ value }) => value !== '');
  return normalizeLabels(kept);
}

export function replaceLabel(
  labels: readonly Label[],
  name: string,
  value: string,
  scheme: MetricNameValidationScheme = 'utf8',
): readonly Label[] {
  validateLabelName(name, scheme);
  if (typeof value !== 'string' || !isWellFormedUnicode(value)) {
    throw new TypeError(`Invalid value for label ${JSON.stringify(name)}`);
  }
  if (name === '__name__' && value !== '') {
    validateMetricName(value, scheme);
  }
  if (normalizedLabelSets.get(labels) !== scheme) {
    return normalizeLabels(
      [
        ...labels.filter((label) => label.name !== name),
        ...(value === '' ? [] : [{ name, value }]),
      ],
      scheme,
    );
  }

  const current = getLabel(labels, name);
  if (current === value || (value === '' && current === undefined)) {
    return labels;
  }
  const result: Label[] = [];
  let inserted = false;
  for (const label of labels) {
    if (label.name === name) {
      continue;
    }
    if (value !== '' && !inserted && compareUtf8Strings(label.name, name) > 0) {
      result.push(Object.freeze({ name, value }));
      inserted = true;
    }
    result.push(label);
  }
  if (value !== '' && !inserted) {
    result.push(Object.freeze({ name, value }));
  }
  const normalized = Object.freeze(result);
  normalizedLabelSets.set(normalized, scheme);
  return normalized;
}

export function compareLabelSets(
  left: readonly Label[],
  right: readonly Label[],
): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftLabel = left[index]!;
    const rightLabel = right[index]!;
    const nameOrder = compareUtf8Strings(leftLabel.name, rightLabel.name);
    if (nameOrder !== 0) {
      return nameOrder;
    }
    const valueOrder = compareUtf8Strings(leftLabel.value, rightLabel.value);
    if (valueOrder !== 0) {
      return valueOrder;
    }
  }
  return left.length - right.length;
}

export function labelsToObject(
  labels: readonly Label[],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const { name, value } of labels) {
    if (name === '__proto__') {
      Object.defineProperty(result, name, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      result[name] = value;
    }
  }
  return result;
}

export function labelsFingerprint(labels: readonly Label[]): string {
  if (labels.length === 0) {
    return '[]';
  }
  let cacheable =
    normalizedLabelSets.has(labels) || immutableLabelSets.has(labels);
  if (!cacheable && Object.isFrozen(labels) && labels.every(Object.isFrozen)) {
    immutableLabelSets.add(labels);
    cacheable = true;
  }
  if (cacheable) {
    const cached = normalizedLabelFingerprints.get(labels);
    if (cached !== undefined) {
      return cached;
    }
    const fingerprint = JSON.stringify(
      labels.map(({ name, value }) => [name, value]),
    );
    normalizedLabelFingerprints.set(labels, fingerprint);
    return fingerprint;
  }
  return JSON.stringify(labels.map(({ name, value }) => [name, value]));
}

export function getLabel(
  labels: readonly Label[],
  name: string,
): string | undefined {
  let low = 0;
  let high = labels.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const label = labels[middle];
    if (!label) {
      return undefined;
    }
    const order = compareUtf8Strings(label.name, name);
    if (order === 0) {
      return label.value;
    }
    if (order < 0) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return undefined;
}

export function matchesLabelValue(
  value: string,
  matcher: LabelMatcher,
): boolean {
  switch (matcher.operator) {
    case '=':
      return value === matcher.value;
    case '!=':
      return value !== matcher.value;
    case '=~':
    case '!~': {
      let compiled = compiledLabelMatchers.get(matcher);
      if (!compiled || compiled.value !== matcher.value) {
        compiled = {
          value: matcher.value,
          regex: compilePrometheusRegex(matcher.value),
        };
        compiledLabelMatchers.set(matcher, compiled);
      }
      const matches = compiled.regex.testExact(value);
      return matcher.operator === '=~' ? matches : !matches;
    }
  }
}

export function matchesLabels(
  labels: readonly Label[],
  matchers: readonly LabelMatcher[],
): boolean {
  return matchers.every((matcher) => {
    const value = getLabel(labels, matcher.name) ?? '';
    return matchesLabelValue(value, matcher);
  });
}

export function withLabels(
  labels: readonly Label[],
  additions: readonly Label[],
  options: { overwrite?: boolean } = {},
): readonly Label[] {
  const values = new Map(labels.map(({ name, value }) => [name, value]));
  for (const { name, value } of additions) {
    if (!options.overwrite && values.has(name)) {
      continue;
    }
    values.set(name, value);
  }
  return normalizeLabels([...values].map(([name, value]) => ({ name, value })));
}
