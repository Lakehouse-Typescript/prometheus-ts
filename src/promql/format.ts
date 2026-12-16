import { formatPrometheusFloat, type LabelMatcher } from '../model/index.js';
import type {
  AggregateExpression,
  AtModifier,
  BinaryExpression,
  DurationExpression,
  Expression,
  SelectorExpression,
  SubqueryExpression,
  VectorMatching,
} from './ast.js';
import { parsePromQL, type PromQLParserOptions } from './parser.js';
import {
  isUnquotedPromQLLabelName,
  isUnquotedPromQLMetricName,
} from './unicode-names.js';

export type PromQLFormatOptions = PromQLParserOptions;

const binaryPrecedence: Readonly<Record<string, number>> = {
  or: 1,
  unless: 2,
  and: 2,
  '==': 4,
  '!=': 4,
  '>': 4,
  '<': 4,
  '>=': 4,
  '<=': 4,
  '</': 4,
  '>/': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
  '%': 6,
  bitand: 6,
  bitor: 6,
  bitxor: 6,
  '^': 7,
  atan2: 6,
};

type DurationOperator = Extract<
  DurationExpression,
  { kind: 'binary' }
>['operator'];

const durationPrecedence: Readonly<Record<DurationOperator, number>> = {
  '+': 1,
  '-': 1,
  '*': 2,
  '/': 2,
  '%': 2,
  '^': 3,
};

const legacyMetricName = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/u;
const legacyLabelName = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;
function quote(value: string): string {
  return JSON.stringify(value);
}

export function formatPromQLNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return formatPrometheusFloat(value);
  }
  if (Object.is(value, -0)) {
    return '-0';
  }
  const source = String(value);
  const exponentAt = source.search(/[eE]/u);
  if (exponentAt < 0) {
    return source;
  }

  const exponent = Number(source.slice(exponentAt + 1));
  const mantissa = source.slice(0, exponentAt);
  const negative = mantissa.startsWith('-');
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const decimalAt = unsigned.indexOf('.');
  const integerDigits = decimalAt < 0 ? unsigned.length : decimalAt;
  const digits = unsigned.replace('.', '');
  const decimalPosition = integerDigits + exponent;
  const expanded =
    decimalPosition <= 0
      ? `0.${'0'.repeat(-decimalPosition)}${digits}`
      : `${digits}${'0'.repeat(decimalPosition - digits.length)}`;
  return `${negative ? '-' : ''}${expanded}`;
}

export function formatPrometheusDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds)) {
    throw new RangeError('PromQL duration must be finite');
  }
  let remaining = Math.trunc(milliseconds);
  if (remaining === 0) {
    return '0s';
  }
  const sign = remaining < 0 ? '-' : '';
  remaining = Math.abs(remaining);
  const parts: string[] = [];
  const append = (unit: string, multiplier: number, exact = false): void => {
    if (exact && remaining % multiplier !== 0) {
      return;
    }
    const amount = Math.floor(remaining / multiplier);
    if (amount > 0) {
      parts.push(`${amount}${unit}`);
      remaining -= amount * multiplier;
    }
  };
  append('y', 31_536_000_000, true);
  append('w', 604_800_000, true);
  append('d', 86_400_000);
  append('h', 3_600_000);
  append('m', 60_000);
  append('s', 1_000);
  append('ms', 1);
  return sign + parts.join('');
}

function labelRequiresQuoting(
  name: string,
  options: PromQLFormatOptions,
): boolean {
  return options.allowUnquotedUTF8Names !== false
    ? !isUnquotedPromQLLabelName(name, true)
    : !legacyLabelName.test(name);
}

function metricRequiresQuoting(
  name: string,
  options: PromQLFormatOptions,
): boolean {
  return options.allowUnquotedUTF8Names !== false
    ? !isUnquotedPromQLMetricName(name, true)
    : !legacyMetricName.test(name);
}

function formatLabelName(name: string, options: PromQLFormatOptions): string {
  return labelRequiresQuoting(name, options) ? quote(name) : name;
}

function formatLabelList(
  labels: readonly string[],
  options: PromQLFormatOptions,
): string {
  return labels.map((label) => formatLabelName(label, options)).join(', ');
}

function formatMatcher(
  matcher: LabelMatcher,
  options: PromQLFormatOptions,
): string {
  return (
    `${formatLabelName(matcher.name, options)}` +
    `${matcher.operator}` +
    `${quote(matcher.value)}`
  );
}

function formatSelectorCore(
  expression: SelectorExpression,
  options: PromQLFormatOptions,
): string {
  const name = expression.name ?? '';
  const validUnquotedName =
    name !== '' && !metricRequiresQuoting(name, options);
  const matchers = [...expression.matchers];
  if (validUnquotedName) {
    const nameMatcher = matchers.findIndex(
      (matcher) =>
        matcher.name === '__name__' &&
        matcher.operator === '=' &&
        matcher.value === name,
    );
    if (nameMatcher >= 0) {
      matchers.splice(nameMatcher, 1);
    }
  } else if (
    name !== '' &&
    !matchers.some(
      (matcher) =>
        matcher.name === '__name__' &&
        matcher.operator === '=' &&
        matcher.value === name,
    )
  ) {
    matchers.push({ name: '__name__', operator: '=', value: name });
  }

  const formattedMatchers = matchers
    .map((matcher) => formatMatcher(matcher, options))
    .sort();
  const selector = `${validUnquotedName ? name : ''}${
    formattedMatchers.length > 0 ? `{${formattedMatchers.join(',')}}` : ''
  }`;
  return selector || '{}';
}

function formatAtModifier(modifier: AtModifier | undefined): string {
  if (!modifier) {
    return '';
  }
  if (modifier.kind !== 'timestamp') {
    return ` @ ${modifier.kind}()`;
  }
  return ` @ ${(modifier.timestampMs / 1_000).toFixed(3)}`;
}

function formatOffset(
  offsetMs: number,
  expression: DurationExpression | undefined,
): string {
  if (expression) {
    return ` offset ${formatDurationExpression(expression)}`;
  }
  if (offsetMs === 0) {
    return '';
  }
  return offsetMs < 0
    ? ` offset -${formatPrometheusDuration(-offsetMs)}`
    : ` offset ${formatPrometheusDuration(offsetMs)}`;
}

function formatSelector(
  expression: SelectorExpression,
  options: PromQLFormatOptions,
): string {
  let output = formatSelectorCore(expression, options);
  if (expression.rangeMs !== undefined) {
    output += `[${
      expression.rangeExpression
        ? formatDurationExpression(expression.rangeExpression)
        : formatPrometheusDuration(expression.rangeMs)
    }]`;
    if (expression.rangeModifier) {
      output += ` ${expression.rangeModifier}`;
    }
  }
  output += formatAtModifier(expression.at);
  output += formatOffset(expression.offsetMs, expression.offsetExpression);
  return output;
}

function durationNeedsParentheses(
  expression: Extract<DurationExpression, { kind: 'binary' }>,
  parentOperator: DurationOperator,
  side: 'left' | 'right',
): boolean {
  const current = durationPrecedence[expression.operator];
  const parent = durationPrecedence[parentOperator];
  if (current < parent) {
    return true;
  }
  if (current > parent) {
    return false;
  }
  if (parentOperator === '^') {
    return side === 'left';
  }
  return side === 'right';
}

function formatDurationExpression(
  expression: DurationExpression,
  parentOperator?: DurationOperator,
  side: 'left' | 'right' = 'left',
): string {
  let output: string;
  switch (expression.kind) {
    case 'literal':
      output =
        expression.durationLiteral === true
          ? formatPrometheusDuration(Math.round(expression.seconds * 1_000))
          : formatPromQLNumber(expression.seconds);
      break;
    case 'unary': {
      const body = formatDurationExpression(expression.expression);
      output = expression.operator === '-' ? `-${body}` : body;
      break;
    }
    case 'binary': {
      const left = formatDurationExpression(
        expression.left,
        expression.operator,
        'left',
      );
      const right = formatDurationExpression(
        expression.right,
        expression.operator,
        'right',
      );
      output = `${left} ${expression.operator} ${right}`;
      if (
        parentOperator &&
        durationNeedsParentheses(expression, parentOperator, side)
      ) {
        output = `(${output})`;
      }
      break;
    }
    case 'function':
      output =
        `${expression.name}` +
        '(' +
        `${expression.arguments
          .map((argument) => formatDurationExpression(argument))
          .join(', ')}` +
        ')';
      break;
  }
  if (expression.wrapped && !output.startsWith('(')) {
    output = `(${output})`;
  }
  return output;
}

function formatSubquery(
  expression: SubqueryExpression,
  options: PromQLFormatOptions,
): string {
  let body = formatExpression(expression.expression, options);
  if (
    expression.expression.kind === 'binary' ||
    expression.expression.kind === 'unary'
  ) {
    body = `(${body})`;
  }
  const range = expression.rangeExpression
    ? formatDurationExpression(expression.rangeExpression)
    : formatPrometheusDuration(expression.rangeMs);
  let step = '';
  if (expression.stepExpression) {
    step = formatDurationExpression(expression.stepExpression);
  } else if (expression.stepMs !== undefined) {
    step = formatPrometheusDuration(expression.stepMs);
  }
  body += `[${range}:${step}]`;
  body += formatAtModifier(expression.at);
  body += formatOffset(expression.offsetMs, expression.offsetExpression);
  return body;
}

function formatVectorMatching(
  matching: VectorMatching | undefined,
  options: PromQLFormatOptions,
): string {
  if (!matching) {
    return '';
  }
  let output = '';
  if (
    matching.labels.length > 0 ||
    matching.mode === 'on' ||
    matching.cardinality !== undefined
  ) {
    output +=
      ' ' +
      `${matching.mode}` +
      ' (' +
      `${formatLabelList(matching.labels, options)}` +
      ')';
  }
  if (matching.cardinality) {
    const group = matching.cardinality === 'many-to-one' ? 'left' : 'right';
    output += ` group_${group} (${formatLabelList(matching.include, options)})`;
  }
  const left = matching.fillValues?.left;
  const right = matching.fillValues?.right;
  if (left !== undefined && right !== undefined && Object.is(left, right)) {
    output += ` fill (${formatPrometheusFloat(left)})`;
  } else {
    if (left !== undefined) {
      output += ` fill_left (${formatPrometheusFloat(left)})`;
    }
    if (right !== undefined) {
      output += ` fill_right (${formatPrometheusFloat(right)})`;
    }
  }
  return output;
}

function formatAggregate(
  expression: AggregateExpression,
  options: PromQLFormatOptions,
): string {
  const grouping = expression.grouping
    ? ' ' +
      `${expression.grouping.mode}` +
      ' (' +
      `${formatLabelList(expression.grouping.labels, options)}` +
      ')'
    : '';
  const args = expression.parameter
    ? `${formatExpression(expression.parameter, options)}` +
      ', ' +
      `${formatExpression(expression.expression, options)}`
    : formatExpression(expression.expression, options);
  return `${expression.operator}${grouping} (${args})`;
}

function childNeedsParentheses(
  child: Expression,
  parentOperator: string,
  side: 'left' | 'right',
): boolean {
  if (child.kind !== 'binary') {
    return false;
  }
  const childPrecedence = binaryPrecedence[child.operator] ?? 0;
  const parent = binaryPrecedence[parentOperator] ?? 0;
  if (childPrecedence < parent) {
    return true;
  }
  if (childPrecedence > parent) {
    return false;
  }
  if (parentOperator === '^') {
    return side === 'left';
  }
  return side === 'right';
}

function formatBinary(
  expression: BinaryExpression,
  options: PromQLFormatOptions,
): string {
  let left = formatExpression(expression.left, options);
  let right = formatExpression(expression.right, options);
  if (
    childNeedsParentheses(expression.left, expression.operator, 'left') ||
    (expression.operator === '^' && expression.left.kind === 'unary')
  ) {
    left = `(${left})`;
  }
  if (childNeedsParentheses(expression.right, expression.operator, 'right')) {
    right = `(${right})`;
  }
  const bool = expression.bool ? ' bool' : '';
  const matching = formatVectorMatching(expression.vectorMatching, options);
  return `${left} ${expression.operator}${bool}${matching} ${right}`;
}

function formatUnary(
  expression: Extract<Expression, { kind: 'unary' }>,
  options: PromQLFormatOptions,
): string {
  const child = expression.expression;
  if (child.kind === 'number') {
    if (Number.isNaN(child.value)) {
      return 'NaN';
    }
    if (child.value === Infinity) {
      return expression.operator === '-' ? '-Inf' : '+Inf';
    }
  }
  let body = formatExpression(child, options);
  if (child.kind === 'binary') {
    body = `(${body})`;
  }
  return `${expression.operator}${body}`;
}

function formatExpression(
  expression: Expression,
  options: PromQLFormatOptions,
): string {
  switch (expression.kind) {
    case 'number':
      return formatPromQLNumber(expression.value);
    case 'string':
      return quote(expression.value);
    case 'selector':
      return formatSelector(expression, options);
    case 'subquery':
      return formatSubquery(expression, options);
    case 'unary':
      return formatUnary(expression, options);
    case 'binary':
      return formatBinary(expression, options);
    case 'aggregate':
      return formatAggregate(expression, options);
    case 'call':
      return (
        `${expression.name}` +
        '(' +
        `${expression.arguments
          .map((argument) => formatExpression(argument, options))
          .join(', ')}` +
        ')'
      );
  }
}

export function formatPromQL(
  query: string | Expression,
  options: PromQLFormatOptions = {},
): string {
  const expression =
    typeof query === 'string' ? parsePromQL(query, options) : query;
  return formatExpression(expression, options);
}
