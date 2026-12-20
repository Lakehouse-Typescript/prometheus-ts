import type {
  DurationExpression,
  Expression,
  SelectorExpression,
} from '../ast.js';
import { type Label } from '../../model/index.js';
import { prometheusPow } from './engine-label-matching.js';
import {
  inheritAggregatePosition, inheritBinaryPosition, inheritCallPosition,
  inheritSelectorPosition,
} from '../expression-position.js';

export type DurationEvaluationWindow = Readonly<{
  start: number;
  end: number;
  step: number;
  enableExperimentalFunctions: boolean;
}>;

export function evaluateDurationExpression(
  expression: DurationExpression,
  window: DurationEvaluationWindow,
): number {
  switch (expression.kind) {
    case 'literal':
      return expression.seconds;
    case 'unary': {
      const value = evaluateDurationExpression(expression.expression, window);
      return expression.operator === '-' ? -value : value;
    }
    case 'binary': {
      const left = evaluateDurationExpression(expression.left, window);
      const right = evaluateDurationExpression(expression.right, window);
      switch (expression.operator) {
        case '+':
          return left + right;
        case '-':
          return left - right;
        case '*':
          return left * right;
        case '/':
          return left / right;
        case '%':
          return left % right;
        case '^':
          return prometheusPow(left, right);
      }
    }
    case 'function': {
      if (!window.enableExperimentalFunctions) {
        throw new TypeError(
          `${expression.name}` +
            ' in a duration expression requires the ' +
            'promql-experimental-functions feature',
        );
      }
      if (expression.name === 'step') {
        return window.step / 1_000;
      }
      if (expression.name === 'range') {
        return (window.end - window.start) / 1_000;
      }
      const left = evaluateDurationExpression(expression.arguments[0]!, window);
      const right = evaluateDurationExpression(
        expression.arguments[1]!,
        window,
      );
      if (Number.isNaN(left)) {
        return right;
      }
      if (Number.isNaN(right)) {
        return left;
      }
      return expression.name === 'min_of'
        ? Math.min(left, right)
        : Math.max(left, right);
    }
  }
}

export function durationExpressionToMilliseconds(
  expression: DurationExpression,
  window: DurationEvaluationWindow,
  name: string,
  requirePositive: boolean,
): number {
  const seconds = evaluateDurationExpression(expression, window);
  if (!Number.isFinite(seconds)) {
    throw new RangeError(`${name} expression must produce a finite duration`);
  }
  const milliseconds = Math.round(seconds * 1_000);
  if (!Number.isSafeInteger(milliseconds)) {
    throw new RangeError(`${name} expression exceeds the safe timestamp range`);
  }
  if (requirePositive && milliseconds <= 0) {
    throw new RangeError(`${name} must be greater than zero`);
  }
  return milliseconds;
}

function resolveSelectorDurations(
  expression: SelectorExpression,
  window: DurationEvaluationWindow,
): SelectorExpression {
  if (
    expression.rangeExpression === undefined &&
    expression.offsetExpression === undefined
  ) {
    return expression;
  }
  const rangeMs =
    expression.rangeExpression === undefined
      ? expression.rangeMs
      : durationExpressionToMilliseconds(
          expression.rangeExpression,
          window,
          'Range selector duration',
          true,
        );
  const offsetMs =
    expression.offsetExpression === undefined
      ? expression.offsetMs
      : durationExpressionToMilliseconds(
          expression.offsetExpression,
          window,
          'Offset duration',
          false,
        );
  return inheritSelectorPosition(expression, {
    kind: 'selector',
    matchers: expression.matchers,
    ...(rangeMs === undefined ? {} : { rangeMs }),
    ...(expression.rangeModifier === undefined
      ? {}
      : { rangeModifier: expression.rangeModifier }),
    offsetMs,
    ...(expression.at === undefined ? {} : { at: expression.at }),
  });
}

function resolveSubqueryDurations(
  expression: Extract<Expression, { kind: 'subquery' }>,
  window: DurationEvaluationWindow,
): Extract<Expression, { kind: 'subquery' }> {
  const rangeMs =
    expression.rangeExpression === undefined
      ? expression.rangeMs
      : durationExpressionToMilliseconds(
          expression.rangeExpression,
          window,
          'Subquery range',
          true,
        );
  const stepMs =
    expression.stepExpression === undefined
      ? expression.stepMs
      : durationExpressionToMilliseconds(
          expression.stepExpression,
          window,
          'Subquery resolution',
          true,
        );
  const offsetMs =
    expression.offsetExpression === undefined
      ? expression.offsetMs
      : durationExpressionToMilliseconds(
          expression.offsetExpression,
          window,
          'Offset duration',
          false,
        );
  const resolvedExpression = resolveExpressionDurations(
    expression.expression,
    window,
  );
  if (
    expression.rangeExpression === undefined &&
    expression.stepExpression === undefined &&
    expression.offsetExpression === undefined &&
    resolvedExpression === expression.expression
  ) {
    return expression;
  }
  return {
    kind: 'subquery',
    expression: resolvedExpression,
    rangeMs,
    ...(stepMs === undefined ? {} : { stepMs }),
    offsetMs,
    ...(expression.at === undefined ? {} : { at: expression.at }),
  };
}

export function resolveExpressionDurations(
  expression: Expression,
  window: DurationEvaluationWindow,
): Expression {
  switch (expression.kind) {
    case 'selector':
      return resolveSelectorDurations(expression, window);
    case 'subquery':
      return resolveSubqueryDurations(expression, window);
    case 'unary': {
      const inner = resolveExpressionDurations(expression.expression, window);
      return inner === expression.expression
        ? expression
        : { ...expression, expression: inner };
    }
    case 'binary': {
      const left = resolveExpressionDurations(expression.left, window);
      const right = resolveExpressionDurations(expression.right, window);
      return left === expression.left && right === expression.right
        ? expression
        : inheritBinaryPosition(expression, { ...expression, left, right });
    }
    case 'aggregate': {
      const inner = resolveExpressionDurations(expression.expression, window);
      const parameter =
        expression.parameter === undefined
          ? undefined
          : resolveExpressionDurations(expression.parameter, window);
      return inner === expression.expression &&
        parameter === expression.parameter
        ? expression
        : inheritAggregatePosition(expression, {
            ...expression,
            expression: inner,
            ...(parameter === undefined ? {} : { parameter }),
          });
    }
    case 'call': {
      const args = expression.arguments.map((argument) =>
        resolveExpressionDurations(argument, window),
      );
      return args.every(
        (argument, index) => argument === expression.arguments[index],
      )
        ? expression
        : inheritCallPosition(expression, { ...expression, arguments: args });
    }
    case 'number':
    case 'string':
      return expression;
  }
}

export const experimentalAggregationNames = new Set(['limitk', 'limit_ratio']);

export const cooperativeAggregationNames = new Set([
  'sum',
  'avg',
  'count',
  'group',
  'min',
  'max',
  'stdvar',
  'stddev',
  'topk',
  'bottomk',
  'quantile',
  'count_values',
  'limitk',
  'limit_ratio',
]);

export const cooperativeValueFunctionNames = new Set([
  'abs',
  'acos',
  'acosh',
  'asin',
  'asinh',
  'atan',
  'atanh',
  'ceil',
  'clamp',
  'clamp_max',
  'clamp_min',
  'cos',
  'cosh',
  'deg',
  'exp',
  'floor',
  'ln',
  'log2',
  'log10',
  'rad',
  'round',
  'sgn',
  'sin',
  'sinh',
  'sqrt',
  'tan',
  'tanh',
]);

export const rangeFunctionNames = new Set([
  'rate',
  'increase',
  'delta',
  'irate',
  'idelta',
  'deriv',
  'predict_linear',
  'last_over_time',
  'sum_over_time',
  'avg_over_time',
  'min_over_time',
  'max_over_time',
  'count_over_time',
  'changes',
  'resets',
  'stddev_over_time',
  'stdvar_over_time',
  'first_over_time',
  'present_over_time',
  'quantile_over_time',
  'integral',
  'mad_over_time',
  'double_exponential_smoothing',
  'ts_of_first_over_time',
  'ts_of_last_over_time',
  'ts_of_min_over_time',
  'ts_of_max_over_time',
]);

export const xxHash64Mask = 0xffff_ffff_ffff_ffffn;

export const xxHash64Prime1 = 11_400_714_785_074_694_791n;

export const xxHash64Prime2 = 14_029_467_366_897_019_727n;

export const xxHash64Prime3 = 1_609_587_929_392_839_161n;

export const xxHash64Prime4 = 9_650_029_242_287_828_579n;

export const xxHash64Prime5 = 2_870_177_450_012_600_261n;

export const labelHashEncoder = new TextEncoder();

export function rotateLeft64(value: bigint, bits: number): bigint {
  const shift = BigInt(bits);
  value &= xxHash64Mask;
  return ((value << shift) | (value >> (64n - shift))) & xxHash64Mask;
}

export function readLittleEndian64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value |= BigInt(bytes[offset + index]!) << BigInt(index * 8);
  }
  return value;
}

export function readLittleEndian32(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let index = 0; index < 4; index += 1) {
    value |= BigInt(bytes[offset + index]!) << BigInt(index * 8);
  }
  return value;
}

export function xxHash64Round(accumulator: bigint, input: bigint): bigint {
  const mixed = (accumulator + input * xxHash64Prime2) & xxHash64Mask;
  return (rotateLeft64(mixed, 31) * xxHash64Prime1) & xxHash64Mask;
}

export function xxHash64MergeRound(accumulator: bigint, input: bigint): bigint {
  const mixed = accumulator ^ xxHash64Round(0n, input);
  return (mixed * xxHash64Prime1 + xxHash64Prime4) & xxHash64Mask;
}

export function xxHash64(bytes: Uint8Array): bigint {
  let offset = 0;
  let hash: bigint;

  if (bytes.length >= 32) {
    let lane1 = (xxHash64Prime1 + xxHash64Prime2) & xxHash64Mask;
    let lane2 = xxHash64Prime2;
    let lane3 = 0n;
    let lane4 = -xxHash64Prime1 & xxHash64Mask;

    while (offset <= bytes.length - 32) {
      lane1 = xxHash64Round(lane1, readLittleEndian64(bytes, offset));
      lane2 = xxHash64Round(lane2, readLittleEndian64(bytes, offset + 8));
      lane3 = xxHash64Round(lane3, readLittleEndian64(bytes, offset + 16));
      lane4 = xxHash64Round(lane4, readLittleEndian64(bytes, offset + 24));
      offset += 32;
    }

    hash =
      (rotateLeft64(lane1, 1) +
        rotateLeft64(lane2, 7) +
        rotateLeft64(lane3, 12) +
        rotateLeft64(lane4, 18)) &
      xxHash64Mask;
    hash = xxHash64MergeRound(hash, lane1);
    hash = xxHash64MergeRound(hash, lane2);
    hash = xxHash64MergeRound(hash, lane3);
    hash = xxHash64MergeRound(hash, lane4);
  } else {
    hash = xxHash64Prime5;
  }

  hash = (hash + BigInt(bytes.length)) & xxHash64Mask;
  while (offset <= bytes.length - 8) {
    const lane = xxHash64Round(0n, readLittleEndian64(bytes, offset));
    hash ^= lane;
    hash =
      (rotateLeft64(hash, 27) * xxHash64Prime1 + xxHash64Prime4) & xxHash64Mask;
    offset += 8;
  }
  if (offset <= bytes.length - 4) {
    hash ^= readLittleEndian32(bytes, offset) * xxHash64Prime1;
    hash =
      (rotateLeft64(hash, 23) * xxHash64Prime2 + xxHash64Prime3) & xxHash64Mask;
    offset += 4;
  }
  while (offset < bytes.length) {
    hash ^= BigInt(bytes[offset]!) * xxHash64Prime5;
    hash = (rotateLeft64(hash, 11) * xxHash64Prime1) & xxHash64Mask;
    offset += 1;
  }

  hash ^= hash >> 33n;
  hash = (hash * xxHash64Prime2) & xxHash64Mask;
  hash ^= hash >> 29n;
  hash = (hash * xxHash64Prime3) & xxHash64Mask;
  hash ^= hash >> 32n;
  return hash & xxHash64Mask;
}

export function prometheusLabelsHash(labels: readonly Label[]): bigint {
  const orderedLabels = labels.every(
    (label, index) => index === 0 || labels[index - 1]!.name < label.name,
  )
    ? labels
    : [...labels].sort(
        (left, right) =>
          Number(left.name > right.name) - Number(left.name < right.name),
      );
  const encodedLabels = orderedLabels.map(({ name, value }) => ({
    name: labelHashEncoder.encode(name),
    value: labelHashEncoder.encode(value),
  }));
  const bytes = new Uint8Array(
    encodedLabels.reduce(
      (length, label) => length + label.name.length + label.value.length + 2,
      0,
    ),
  );
  let offset = 0;
  for (const label of encodedLabels) {
    bytes.set(label.name, offset);
    offset += label.name.length;
    bytes[offset] = 0xff;
    offset += 1;
    bytes.set(label.value, offset);
    offset += label.value.length;
    bytes[offset] = 0xff;
    offset += 1;
  }
  return xxHash64(bytes);
}

export function infoSeriesMatchers(
  selector: SelectorExpression | undefined,
): SelectorExpression['matchers'] {
  const matchers = selector?.matchers ?? [];
  const nameMatchers = matchers.filter(({ name }) => name === '__name__');
  const dataMatchers = matchers.filter(({ name }) => name !== '__name__');
  const hasPositiveNameMatcher = nameMatchers.some(
    ({ operator }) => operator === '=' || operator === '=~',
  );
  let effectiveNameMatchers: typeof nameMatchers;
  if (nameMatchers.length === 0) {
    effectiveNameMatchers = [
      { name: '__name__', operator: '=', value: 'target_info' },
    ];
  } else if (hasPositiveNameMatcher) {
    effectiveNameMatchers = nameMatchers;
  } else {
    effectiveNameMatchers = [
      { name: '__name__', operator: '=~', value: '.+_info' },
      ...nameMatchers,
    ];
  }
  return Object.freeze([...dataMatchers, ...effectiveNameMatchers]);
}
