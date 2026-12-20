import type {
  AggregateExpression, BinaryExpression, CallExpression, SelectorExpression,
} from './ast.js';

const callPositions = new WeakMap<CallExpression, string>();
const rangePositions = new WeakMap<CallExpression, string>();
const argumentPositions = new WeakMap<CallExpression, readonly string[]>();
const selectorPositions = new WeakMap<SelectorExpression, string>();
const aggregateParameterPositions = new WeakMap<AggregateExpression, string>();
const aggregateExpressionPositions = new WeakMap<AggregateExpression, string>();
const binaryPositions = new WeakMap<BinaryExpression, string>();
const utf8 = new TextEncoder();

function sourcePosition(source: string, offset: number): string {
  const lines = source.slice(0, offset).split('\n');
  const column = utf8.encode(lines.at(-1)!).length + 1;
  return `${lines.length}:${column}`;
}

export function recordBinaryPosition(
  expression: BinaryExpression, source: string, offset: number,
): BinaryExpression {
  binaryPositions.set(expression, sourcePosition(source, offset));
  return expression;
}

export function binaryExpressionPosition(expression: BinaryExpression): string {
  return binaryPositions.get(expression) ?? 'unknown position';
}

export function inheritBinaryPosition(
  original: BinaryExpression, updated: BinaryExpression,
): BinaryExpression {
  const position = binaryPositions.get(original);
  if (position !== undefined) {binaryPositions.set(updated, position);}
  return updated;
}

export function recordAggregateParameterPosition(
  expression: AggregateExpression, source: string, offset: number,
): AggregateExpression {
  aggregateParameterPositions.set(expression, sourcePosition(source, offset));
  return expression;
}

export function aggregateParameterPosition(
  expression: AggregateExpression,
): string {
  return aggregateParameterPositions.get(expression) ?? 'unknown position';
}

export function recordAggregateExpressionPosition(
  expression: AggregateExpression, source: string, offset: number,
): AggregateExpression {
  aggregateExpressionPositions.set(expression, sourcePosition(source, offset));
  return expression;
}

export function aggregateExpressionPosition(
  expression: AggregateExpression,
): string {
  return aggregateExpressionPositions.get(expression) ?? 'unknown position';
}

export function inheritAggregatePosition(
  original: AggregateExpression, updated: AggregateExpression,
): AggregateExpression {
  const position = aggregateParameterPositions.get(original);
  if (position !== undefined) {
    aggregateParameterPositions.set(updated, position);
  }
  const expressionPosition = aggregateExpressionPositions.get(original);
  if (expressionPosition !== undefined) {
    aggregateExpressionPositions.set(updated, expressionPosition);
  }
  return updated;
}

export function recordSelectorPosition(
  selector: SelectorExpression, source: string, offset: number,
): SelectorExpression {
  if (selector.rangeModifier === 'smoothed') {
    selectorPositions.set(selector, sourcePosition(source, offset));
  }
  return selector;
}

export function inheritSelectorPosition(
  original: SelectorExpression, updated: SelectorExpression,
): SelectorExpression {
  const position = selectorPositions.get(original);
  if (position !== undefined) {selectorPositions.set(updated, position);}
  return updated;
}

export function selectorPosition(selector: SelectorExpression): string {
  return selectorPositions.get(selector) ?? 'unknown position';
}

export function isSortCall(name: string): boolean {
  return name === 'sort' || name === 'sort_desc'
    || name === 'sort_by_label' || name === 'sort_by_label_desc';
}

export function recordCallPosition(
  call: CallExpression, source: string, offset: number, argumentOffset: number,
  argumentOffsets: readonly number[],
): CallExpression {
  if (isSortCall(call.name)) {
    callPositions.set(call, sourcePosition(source, offset));
  }
  if (['delta', 'idelta', 'rate', 'irate', 'increase',
    'sum_over_time', 'avg_over_time'].includes(call.name)) {
    rangePositions.set(call, sourcePosition(source, argumentOffset));
  }
  if (['histogram_quantile', 'histogram_quantiles', 'histogram_fraction',
    'integral']
    .includes(call.name)) {
    argumentPositions.set(call, argumentOffsets.map((value) =>
      sourcePosition(source, value)));
  }
  return call;
}

export function inheritCallPosition(
  original: CallExpression, updated: CallExpression,
): CallExpression {
  const position = callPositions.get(original);
  if (position !== undefined) {callPositions.set(updated, position);}
  const range = rangePositions.get(original);
  if (range !== undefined) {rangePositions.set(updated, range);}
  const args = argumentPositions.get(original);
  if (args !== undefined) {argumentPositions.set(updated, args);}
  return updated;
}

export function argumentPosition(call: CallExpression, index: number): string {
  return argumentPositions.get(call)?.[index] ?? 'unknown position';
}

export function callPosition(call: CallExpression): string {
  return callPositions.get(call) ?? 'unknown position';
}

export function rangePosition(call: CallExpression): string {
  return rangePositions.get(call) ?? 'unknown position';
}
