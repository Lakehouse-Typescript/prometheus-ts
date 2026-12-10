import { parseDuration } from '../util/duration.js';
import type { DurationExpression } from './ast.js';

export const aggregateOperators = new Set([
  'sum', 'avg', 'min', 'max', 'count', 'group', 'stddev', 'stdvar',
  'topk', 'bottomk', 'quantile', 'count_values', 'limitk', 'limit_ratio',
]);

export const precedence: Record<string, number> = {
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

export const durationPrecedence: Readonly<Record<string, number>> = {
  '+': 1,
  '-': 1,
  '*': 2,
  '/': 2,
  '%': 2,
  '^': 3,
};

export const reservedMetricNames = new Set(['bool', 'group_left', 'group_right', 'ignoring', 'on']);
export const legacyUnquotedLabelName = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;
export const utf8UnquotedLabelName = /^[\p{L}_][\p{L}0-9_.]*$/u;

export type PromQLParserOptions = Readonly<{
  allowUnquotedUTF8Names?: boolean;
}>;

export function parsePromQLNumber(value: string): number {
  return Number(value.replaceAll('_', ''));
}

export function parsePromQLDuration(value: string): number {
  return parseDuration(value.replaceAll('_', ''));
}

function staticDurationSeconds(expression: DurationExpression): number | undefined {
  switch (expression.kind) {
    case 'literal': return expression.seconds;
    case 'unary': {
      const value = staticDurationSeconds(expression.expression);
      if (value === undefined) {return undefined;}
      return expression.operator === '-' ? -value : value;
    }
    case 'binary': {
      const left = staticDurationSeconds(expression.left);
      const right = staticDurationSeconds(expression.right);
      if (left === undefined || right === undefined) {return undefined;}
      switch (expression.operator) {
        case '+': return left + right;
        case '-': return left - right;
        case '*': return left * right;
        case '/': return left / right;
        case '%': return left % right;
        case '^': return left ** right;
      }
    }
    case 'function': return undefined;
  }
}

export function staticDurationMilliseconds(expression: DurationExpression): number | undefined {
  const seconds = staticDurationSeconds(expression);
  if (seconds === undefined || !Number.isFinite(seconds)) {return undefined;}
  const milliseconds = Math.round(seconds * 1_000);
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}
