import type { PromQLVectorSample, VectorMatching } from '../ast.js';
import { labelsFingerprint } from '../../model/index.js';
import { isNativeHistogramSample, type FloatSample } from '../../model/sample.js';
import {
  CUSTOM_BUCKET_SCHEMA, trimNativeHistogram, trimNativeHistogramAsync,
  type NativeHistogramSample,
} from '../../model/histogram.js';
import { addQueryAnnotation, queryMetricDescription, type PromQLQueryContext } from './engine-query-cost.js';
import { applyOperator, compareValues, isComparison, resultLabels } from './engine-label-matching.js';
import { hasDropMetricNameMarker, withDropMetricNameMarker } from './engine-query-context.js';
import { combineNativeHistograms, divideNativeHistogramByScalar, nativeHistogramsEqual, scaleNativeHistogram, nativeHistogramsEqualCooperatively, divideNativeHistogramByScalarCooperatively, scaleNativeHistogramCooperatively } from './engine-histogram-operations.js';
import { nativeHistogramDifference, nativeHistogramDifferenceCooperatively } from './engine-histogram-counter.js';
import { combineNativeHistogramsCooperatively } from './engine-histogram-cooperative.js';
import { customBoundsMatch } from './engine-histogram-custom-bounds.js';
import {
  annotateHistogramResetCollision,
} from './engine-histogram-reset-hints.js';

export type VectorBinaryPairOptions = Readonly<{
  operator: string;
  useBool: boolean;
  pair: Readonly<{ left: PromQLVectorSample; right: PromQLVectorSample }>;
  timestamp: number;
  context: PromQLQueryContext;
  vectorMatching: VectorMatching | undefined;
  resultKeys: Set<string>;
  delayedNameRemoval: boolean;
  enableTypeAndUnitLabels: boolean;
  position?: string | undefined;
}>;

type PairOutput = Readonly<{
  labels: ReturnType<typeof resultLabels>;
  addResult: (sample: PromQLVectorSample) => PromQLVectorSample;
}>;

type HistogramPair = Readonly<{ left: NativeHistogramSample; right: NativeHistogramSample }>;
type HistogramFloatPair = Readonly<{ left: NativeHistogramSample; right: FloatSample }>;
type FloatHistogramPair = Readonly<{ left: FloatSample; right: NativeHistogramSample }>;
type FloatPair = Readonly<{ left: FloatSample; right: FloatSample }>;

function annotateHistogramArithmetic(
  options: VectorBinaryPairOptions, pair: HistogramPair,
): void {
  const { operator, context, position = 'unknown position' } = options;
  const operation = operator === '+' ? 'addition' : 'subtraction';
  const left = pair.left.histogram;
  const right = pair.right.histogram;
  annotateHistogramResetCollision([left, right], context, position, operation);
  if (left.schema === CUSTOM_BUCKET_SCHEMA
    && !customBoundsMatch(left.customValues, right.customValues)) {
    addQueryAnnotation(context, 'info',
      'PromQL info: mismatched custom buckets were reconciled during ' +
      `${operation} (${position})`);
  }
}

function createPairOutput(options: VectorBinaryPairOptions): PairOutput {
  const { pair, operator, useBool, vectorMatching, resultKeys } = options;
  const nameSource = vectorMatching?.cardinality === 'one-to-many' ? pair.right : pair.left;
  const trimming = operator === '</' || operator === '>/';
  const preserveName = (isComparison(operator) || trimming) && !useBool
    && (vectorMatching?.mode !== 'on'
      || vectorMatching?.cardinality !== undefined);
  const labels = resultLabels(
    pair.left,
    pair.right,
    vectorMatching,
    operator,
    useBool,
    options.delayedNameRemoval,
    options.enableTypeAndUnitLabels,
  );
  const resultKey = labelsFingerprint(labels);
  if (resultKeys.has(resultKey)) {throw new TypeError('Vector matching produced duplicate result labels');}
  resultKeys.add(resultKey);
  return {
    labels,
    addResult: (sample) => withDropMetricNameMarker(
      sample,
      options.delayedNameRemoval && (!preserveName || hasDropMetricNameMarker(nameSource)),
    ),
  };
}

export function evaluateVectorBinaryPair(options: VectorBinaryPairOptions): PromQLVectorSample | undefined {
  const { operator, timestamp } = options;
  const { left, right } = options.pair;
  const output = createPairOutput(options);
  if (operator === '</' || operator === '>/') {return evaluateTrimPair(options, output);}
  if (isNativeHistogramSample(left)) {
    if (isNativeHistogramSample(right)) {return evaluateHistogramPair(options, output, { left, right });}
    return evaluateLeftHistogramFloatPair(options, output, { left, right });
  }
  if (isNativeHistogramSample(right)) {return evaluateRightHistogramFloatPair(options, output, { left, right });}
  return evaluateFloatPair(options, output, { left, right }, timestamp);
}

function evaluateTrimPair(options: VectorBinaryPairOptions, output: PairOutput): PromQLVectorSample | undefined {
  const { operator, timestamp, context, pair } = options;
  const { left, right } = pair;
  if (isNativeHistogramSample(left) && !isNativeHistogramSample(right)) {
    const histogram = trimNativeHistogram(left.histogram, right.value, operator === '</');
    return histogram ? output.addResult({ kind: 'histogram', labels: output.labels, timestamp, histogram }) : undefined;
  }
  if (isNativeHistogramSample(pair.left) !== isNativeHistogramSample(pair.right)) {
    addQueryAnnotation(
      context,
      'info',
      `PromQL ${operator} omitted a match for ${queryMetricDescription(pair.right.labels)} because native histogram trimming requires the histogram on the left and a float threshold on the right.`,
    );
  }
  return undefined;
}

function evaluateHistogramPair(
  options: VectorBinaryPairOptions,
  output: PairOutput,
  pair: HistogramPair,
): PromQLVectorSample | undefined {
  const { operator, useBool, timestamp, context } = options;
  const { left, right } = pair;
  if (operator === '==' || operator === '!=') {
    const equal = nativeHistogramsEqual(left.histogram, right.histogram);
    const matches = operator === '==' ? equal : !equal;
    if (!useBool && !matches) {return undefined;}
    return useBool
      ? output.addResult({ labels: output.labels, timestamp, value: Number(matches) })
      : output.addResult({ ...left, labels: output.labels, timestamp });
  }
  if (operator === '+' || operator === '-') {
    const histogram = operator === '+'
      ? combineNativeHistograms([left.histogram, right.histogram])
      : nativeHistogramDifference(right.histogram, left.histogram);
    if (histogram) {
      annotateHistogramArithmetic(options, pair);
      return output.addResult({
        kind: 'histogram', labels: output.labels, timestamp, histogram,
      });
    }
    addQueryAnnotation(
      context,
      'warning',
      `PromQL ${operator} omitted ${queryMetricDescription(left.labels)} because the native histogram bucket layouts are incompatible.`,
    );
    return undefined;
  }
  addQueryAnnotation(
    context,
    'info',
    `PromQL ${operator} omitted ${queryMetricDescription(left.labels)} because this operation is not available for native histogram samples.`,
  );
  return undefined;
}

function evaluateLeftHistogramFloatPair(options: VectorBinaryPairOptions, output: PairOutput, pair: HistogramFloatPair): PromQLVectorSample | undefined {
  const { operator, timestamp, context } = options;
  const { left, right } = pair;
  if (operator === '*' || operator === '/') {
    const histogram = operator === '*'
      ? scaleNativeHistogram(left.histogram, right.value)
      : divideNativeHistogramByScalar(left.histogram, right.value);
    return output.addResult({
      kind: 'histogram', labels: output.labels, timestamp, histogram,
    });
  }
  addQueryAnnotation(
    context,
    'info',
    `PromQL ${operator} omitted a match for `
      + `${queryMetricDescription(left.labels)} because it contains both `
      + 'a native histogram and a float sample.',
  );
  return undefined;
}

function evaluateRightHistogramFloatPair(options: VectorBinaryPairOptions, output: PairOutput, pair: FloatHistogramPair): PromQLVectorSample | undefined {
  const { operator, timestamp, context } = options;
  const { left, right } = pair;
  if (operator === '*') {
    const histogram = scaleNativeHistogram(right.histogram, left.value);
    return output.addResult({
      kind: 'histogram', labels: output.labels, timestamp, histogram,
    });
  }
  addQueryAnnotation(
    context,
    'info',
    `PromQL ${operator} omitted a match for ${queryMetricDescription(right.labels)} because it contains both a float and a native histogram sample.`,
  );
  return undefined;
}

function evaluateFloatPair(
  options: VectorBinaryPairOptions,
  output: PairOutput,
  pair: FloatPair,
  timestamp: number,
): PromQLVectorSample | undefined {
  const { operator, useBool } = options;
  const { left, right } = pair;
  if (isComparison(operator)) {
    const matches = compareValues(operator, left.value, right.value);
    if (!useBool && !matches) {return undefined;}
    return output.addResult({
      labels: output.labels,
      timestamp,
      value: useBool ? Number(matches) : left.value,
    });
  }
  return output.addResult({
    labels: output.labels,
    timestamp,
    value: applyOperator(operator, left.value, right.value),
  });
}

export async function evaluateVectorBinaryPairCooperatively(
  options: VectorBinaryPairOptions,
): Promise<PromQLVectorSample | undefined> {
  if (!isCooperativeHistogramOperation(options)) {return evaluateVectorBinaryPair(options);}
  const output = createPairOutput(options);
  const { operator, pair, timestamp, context } = options;
  const { left, right } = pair;
  if ((operator === '</' || operator === '>/') && isNativeHistogramSample(left) && !isNativeHistogramSample(right)) {
    const histogram = await trimNativeHistogramAsync(left.histogram, right.value, operator === '</', context.checkTimeout);
    return histogram ? output.addResult({ kind: 'histogram', labels: output.labels, timestamp, histogram }) : undefined;
  }
  if (isNativeHistogramSample(left) && isNativeHistogramSample(right)) {
    return evaluateHistogramPairCooperatively(options, output, { left, right });
  }
  if (isNativeHistogramSample(left)) {
    return evaluateLeftHistogramScaleCooperatively(options, output, { left, right: right as FloatSample });
  }
  if (isNativeHistogramSample(right)) {
    return evaluateRightHistogramScaleCooperatively(options, output, { left: left as FloatSample, right });
  }
  return undefined;
}

function isCooperativeHistogramOperation(options: VectorBinaryPairOptions): boolean {
  const { operator, pair } = options;
  const leftHistogram = isNativeHistogramSample(pair.left);
  const rightHistogram = isNativeHistogramSample(pair.right);
  if ((operator === '</' || operator === '>/') && leftHistogram && !rightHistogram) {return true;}
  if (leftHistogram && rightHistogram
    && (operator === '==' || operator === '!=' || operator === '+' || operator === '-')) {return true;}
  if (leftHistogram && !rightHistogram && (operator === '*' || operator === '/')) {return true;}
  return !leftHistogram && rightHistogram && operator === '*';
}

async function evaluateHistogramPairCooperatively(
  options: VectorBinaryPairOptions,
  output: PairOutput,
  pair: HistogramPair,
): Promise<PromQLVectorSample | undefined> {
  const { operator, useBool, timestamp, context } = options;
  const { left, right } = pair;
  if (operator === '==' || operator === '!=') {
    const equal = await nativeHistogramsEqualCooperatively(left.histogram, right.histogram, context);
    const matches = operator === '==' ? equal : !equal;
    if (!useBool && !matches) {return undefined;}
    return useBool
      ? output.addResult({ labels: output.labels, timestamp, value: Number(matches) })
      : output.addResult({ ...left, labels: output.labels, timestamp });
  }
  const histogram = operator === '+'
    ? await combineNativeHistogramsCooperatively([left.histogram, right.histogram], false, context)
    : await nativeHistogramDifferenceCooperatively(right.histogram, left.histogram, context);
  if (histogram) {
    annotateHistogramArithmetic(options, pair);
    return output.addResult({
      kind: 'histogram', labels: output.labels, timestamp, histogram,
    });
  }
  addQueryAnnotation(
    context,
    'warning',
    `PromQL ${operator} omitted ${queryMetricDescription(left.labels)} because the native histogram bucket layouts are incompatible.`,
  );
  return undefined;
}

async function evaluateLeftHistogramScaleCooperatively(
  options: VectorBinaryPairOptions,
  output: PairOutput,
  pair: HistogramFloatPair,
): Promise<PromQLVectorSample | undefined> {
  const { operator, timestamp, context } = options;
  const histogram = operator === '/'
    ? await divideNativeHistogramByScalarCooperatively(pair.left.histogram, pair.right.value, context)
    : await scaleNativeHistogramCooperatively(pair.left.histogram, pair.right.value, context);
  return output.addResult({
    kind: 'histogram', labels: output.labels, timestamp, histogram,
  });
}

async function evaluateRightHistogramScaleCooperatively(
  options: VectorBinaryPairOptions,
  output: PairOutput,
  pair: FloatHistogramPair,
): Promise<PromQLVectorSample | undefined> {
  const { timestamp, context } = options;
  const histogram = await scaleNativeHistogramCooperatively(pair.right.histogram, pair.left.value, context);
  return output.addResult({
    kind: 'histogram', labels: output.labels, timestamp, histogram,
  });
}
