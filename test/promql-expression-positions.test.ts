import { expect, test } from 'vitest';
import {
  aggregateExpressionPosition, aggregateParameterPosition, argumentPosition,
  binaryExpressionPosition, callPosition, inheritAggregatePosition,
  inheritBinaryPosition, inheritCallPosition, inheritSelectorPosition,
  rangePosition, selectorPosition,
} from '../src/promql/expression-position.js';
import {
  resolveExpressionDurations,
} from '../src/promql/engine/engine-duration-hash.js';
import { parsePromQL } from '../src/promql/parser.js';

const window = {
  start: 0, end: 10_000, step: 1_000, enableExperimentalFunctions: true,
};

test('preserves diagnostic positions when resolving dynamic durations', () => {
  const source = 'sort(quantile(1.5, rate(metric[step()] smoothed))'
    + ' + histogram_quantile(0.5, rate(other[step()])))';
  const parsed = parsePromQL(source);
  const resolved = resolveExpressionDurations(parsed, window);
  if (resolved.kind !== 'call') {throw new Error('Expected sort call');}
  const binary = resolved.arguments[0]!;
  if (binary.kind !== 'binary') {throw new Error('Expected binary expression');}
  const aggregate = binary.left;
  const histogram = binary.right;
  if (aggregate.kind !== 'aggregate' || histogram.kind !== 'call') {
    throw new Error('Expected aggregate and histogram call');
  }
  const rate = aggregate.expression;
  if (rate.kind !== 'call') {throw new Error('Expected rate call');}
  const selector = rate.arguments[0]!;
  if (selector.kind !== 'selector') {throw new Error('Expected selector');}

  const position = (text: string): string =>
    `1:${source.indexOf(text) + 1}`;
  expect(callPosition(resolved)).toBe(position('sort'));
  expect(binaryExpressionPosition(binary)).toBe(position('quantile'));
  expect(aggregateParameterPosition(aggregate)).toBe(position('1.5'));
  expect(aggregateExpressionPosition(aggregate)).toBe(position('rate(metric'));
  expect(rangePosition(rate)).toBe(position('metric'));
  expect(selectorPosition(selector)).toBe(position('metric'));
  expect(argumentPosition(histogram, 0)).toBe(position('0.5'));
  expect(argumentPosition(histogram, 1)).toBe(position('rate(other'));
  expect(argumentPosition(histogram, 2)).toBe('unknown position');
});

test('leaves unrecorded expression positions unknown when cloning', () => {
  const binary = {
    kind: 'binary', operator: '+', bool: false,
    left: { kind: 'number', value: 1 }, right: { kind: 'number', value: 2 },
  } as const;
  const aggregate = {
    kind: 'aggregate', operator: 'sum', expression: binary,
  } as const;
  const call = { kind: 'call', name: 'sort', arguments: [binary] } as const;
  const selector = {
    kind: 'selector', name: 'metric', matchers: [], offsetMs: 0,
  } as const;
  expect(binaryExpressionPosition(inheritBinaryPosition(binary, { ...binary })))
    .toBe('unknown position');
  const copied = inheritAggregatePosition(aggregate, { ...aggregate });
  expect(aggregateParameterPosition(copied)).toBe('unknown position');
  expect(aggregateExpressionPosition(copied)).toBe('unknown position');
  const copiedCall = inheritCallPosition(call, { ...call });
  expect(callPosition(copiedCall)).toBe('unknown position');
  expect(rangePosition(copiedCall)).toBe('unknown position');
  expect(argumentPosition(copiedCall, 0)).toBe('unknown position');
  expect(selectorPosition(inheritSelectorPosition(selector, { ...selector })))
    .toBe('unknown position');
});
