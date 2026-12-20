import type {
  AggregateExpression,
  CallExpression,
  Expression,
  PromQLValue,
  PromQLVectorSample,
  SelectorExpression,
  VectorMatching,
} from '../ast.js';
import { isNativeHistogramSample } from '../../model/sample.js';
import { removeMetricName, scalar, stringValue, vector } from './engine-label-matching.js';
import { scaleNativeHistogram, scaleNativeHistogramCooperatively } from './engine-histogram-operations.js';
import { sampleWithLabels } from './engine-function-helpers.js';
import { experimentalAggregationNames } from './engine-duration-hash.js';
import { hasDropMetricNameMarker, withDropMetricNameMarker } from './engine-query-context.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PromQLQueryContext } from './engine-query-cost.js';
import { binaryExpressionPosition } from '../expression-position.js';

type MaybePromise<T> = T | PromiseLike<T>;

export type PromQLExpressionEvaluationOperations = Readonly<{
  cooperative: boolean;
  enableDelayedNameRemoval: boolean;
  enableTypeAndUnitLabels: boolean;
  enablePromQLBinopFillModifiers: boolean;
  enableExperimentalFunctions: boolean;
  evaluateSelector: (
    expression: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ) => MaybePromise<PromQLValue>;
  evaluateSubquery: (
    expression: Extract<Expression, { kind: 'subquery' }>,
    timestamp: number,
    context: PromQLQueryContext,
  ) => MaybePromise<PromQLValue>;
  evaluateCall: (
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ) => MaybePromise<PromQLValue>;
  evaluateBinary: (
    operator: string,
    useBool: boolean,
    left: PromQLValue,
    right: PromQLValue,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching?: VectorMatching,
    position?: string,
  ) => MaybePromise<PromQLValue>;
  evaluateAggregate: (
    expression: AggregateExpression,
    input: PromQLValue,
    parameter: PromQLValue | undefined,
    timestamp: number,
    context: PromQLQueryContext,
    dropTypeAndUnitLabels: boolean,
  ) => MaybePromise<PromQLValue>;
}>;

export function evaluatePromQLExpression(
  expression: Expression,
  timestamp: number,
  context: PromQLQueryContext,
  operations: PromQLExpressionEvaluationOperations,
): PromQLValue | Promise<PromQLValue> {
  context.checkTimeout();
  let result: MaybePromise<PromQLValue>;
  switch (expression.kind) {
    case 'number':
      result = scalar(expression.value);
      break;
    case 'string':
      result = stringValue(expression.value);
      break;
    case 'selector':
      result = operations.evaluateSelector(expression, timestamp, context);
      break;
    case 'subquery':
      result = operations.evaluateSubquery(expression, timestamp, context);
      break;
    case 'call':
      result = operations.evaluateCall(expression, timestamp, context);
      break;
    case 'unary':
      result = mapMaybe(
        evaluatePromQLExpression(expression.expression, timestamp, context, operations),
        (input) => evaluateUnary(expression.operator, input, context, operations),
      );
      break;
    case 'binary':
      if (expression.vectorMatching?.fillValues !== undefined && !operations.enablePromQLBinopFillModifiers) {
        throw new TypeError('Fill modifiers require the promql-binop-fill-modifiers feature');
      }
      result = mapMaybe(
        evaluatePromQLExpression(expression.left, timestamp, context, operations),
        (left) => {
          context.checkTimeout();
          return mapMaybe(
            evaluatePromQLExpression(expression.right, timestamp, context, operations),
            (right) => operations.evaluateBinary(
              expression.operator,
              expression.bool,
              left,
              right,
              timestamp,
              context,
              expression.vectorMatching,
              binaryExpressionPosition(expression),
            ),
          );
        },
      );
      break;
    case 'aggregate':
      if (experimentalAggregationNames.has(expression.operator) && !operations.enableExperimentalFunctions) {
        throw new TypeError(`${expression.operator} requires the promql-experimental-functions feature`);
      }
      result = mapMaybe(
        evaluatePromQLExpression(expression.expression, timestamp, context, operations),
        (input) => {
          const evaluate = (parameter: PromQLValue | undefined): MaybePromise<PromQLValue> =>
            operations.evaluateAggregate(
              expression,
              input,
              parameter,
              timestamp,
              context,
              operations.enableTypeAndUnitLabels,
            );
          return expression.parameter
            ? mapMaybe(
              evaluatePromQLExpression(expression.parameter, timestamp, context, operations),
              evaluate,
            )
            : evaluate(undefined);
        },
      );
      break;
    default:
      throw new TypeError('Unsupported PromQL expression');
  }
  return mapMaybe(result, (value) => {
    context.checkTimeout(true);
    return value;
  }) as PromQLValue | Promise<PromQLValue>;
}

function evaluateUnary(
  operator: '+' | '-',
  input: PromQLValue,
  context: PromQLQueryContext,
  operations: PromQLExpressionEvaluationOperations,
): MaybePromise<PromQLValue> {
  if (input.kind === 'scalar') {return scalar(operator === '-' ? -input.value : input.value);}
  if (input.kind !== 'vector') {throw new TypeError('Unary operators require a scalar or instant vector');}
  const samples: PromQLVectorSample[] = [];
  let pending: Promise<void> | undefined;
  const appendSample = (index: number): MaybePromise<void> => {
    const checkpoint = operations.cooperative && index > 0 && index % 1_024 === 0
      ? cooperativeCheckpoint(context)
      : undefined;
    return mapMaybe(checkpoint, () => mapMaybe(
      transformUnarySample(input.samples[index]!, operator, context, operations),
      (sample) => {
        if (sample) {samples.push(sample);}
      },
    ));
  };
  for (let index = 0; index < input.samples.length; index += 1) {
    if (pending) {
      pending = pending.then(() => appendSample(index));
    } else {
      const next = appendSample(index);
      if (isPromiseLike(next)) {pending = Promise.resolve(next);}
    }
  }
  return pending ? pending.then(() => vector(samples)) : vector(samples);
}

function transformUnarySample(
  sample: PromQLVectorSample,
  operator: '+' | '-',
  context: PromQLQueryContext,
  operations: PromQLExpressionEvaluationOperations,
): MaybePromise<PromQLVectorSample | undefined> {
  if (isNativeHistogramSample(sample)) {
    if (operator === '+') {return sample;}
    const histogram = operations.cooperative
      ? scaleNativeHistogramCooperatively(sample.histogram, -1, context)
      : scaleNativeHistogram(sample.histogram, -1);
    return mapMaybe(histogram, (scaled) => {
      const labels = operations.enableDelayedNameRemoval
        ? sample.labels
        : removeMetricName(sample.labels, operations.enableTypeAndUnitLabels);
      return withDropMetricNameMarker({ ...sample, labels, histogram: scaled }, operations.enableDelayedNameRemoval);
    });
  }
  const removesName = operator === '-';
  const labels = removesName && !operations.enableDelayedNameRemoval
    ? removeMetricName(sample.labels, operations.enableTypeAndUnitLabels)
    : sample.labels;
  return withDropMetricNameMarker(
    sampleWithLabels(sample, labels, removesName ? -sample.value : sample.value),
    operations.enableDelayedNameRemoval && (removesName || hasDropMetricNameMarker(sample)),
  );
}

function cooperativeCheckpoint(context: PromQLQueryContext): Promise<void> {
  context.checkTimeout();
  return yieldToEventLoop().then(() => context.checkTimeout());
}

function isPromiseLike<T>(value: MaybePromise<T>): value is PromiseLike<T> {
  return (typeof value === 'object' && value !== null || typeof value === 'function')
    && typeof (value as PromiseLike<T>).then === 'function';
}

function mapMaybe<T, U>(value: MaybePromise<T>, map: (value: T) => MaybePromise<U>): MaybePromise<U> {
  return isPromiseLike(value) ? Promise.resolve(value).then(map) : map(value);
}
