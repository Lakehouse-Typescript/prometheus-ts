import type { PromQLBinaryEvaluationContext } from './engine-runtime.js';
import type { PromQLValue, PromQLVectorSample, VectorMatching } from '../ast.js';
import { type Label } from '../../model/index.js';
import { isNativeHistogramSample } from '../../model/sample.js';
import { trimNativeHistogram } from '../../model/histogram.js';
import { addQueryAnnotation, queryMetricDescription, type PromQLQueryContext } from './engine-query-cost.js';
import { removeMetricName, isComparison, scalar, applyOperator, vector, compareValues, matchingKey, labelsForMatching } from './engine-label-matching.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import { divideNativeHistogramByScalar, scaleNativeHistogram } from './engine-histogram-operations.js';
import { sampleWithLabels } from './engine-function-helpers.js';

export class PromQLBinaryEvaluationService {
  constructor(private readonly runtime: PromQLBinaryEvaluationContext) {}

evaluateBinary(
    operator: string,
    useBool: boolean,
    left: PromQLValue,
    right: PromQLValue,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching?: VectorMatching,
  ): PromQLValue {
    if (vectorMatching && (left.kind !== 'vector' || right.kind !== 'vector')) {
      throw new TypeError('Vector matching modifiers require two instant vectors');
    }
    if (left.kind === 'scalar' && right.kind === 'scalar') {
      return this.evaluateScalarBinary(operator, useBool, left.value, right.value);
    }
    if (left.kind === 'vector' && right.kind === 'scalar') {
      return this.evaluateVectorScalarBinary(operator, useBool, left.samples, right.value, context);
    }
    if (left.kind === 'scalar' && right.kind === 'vector') {
      return this.evaluateScalarVectorBinary(operator, useBool, left.value, right.samples, context);
    }
    if (left.kind !== 'vector' || right.kind !== 'vector') {
      throw new TypeError('Binary operations cannot combine these PromQL value types');
    }
    return this.evaluateVectorVectorBinary(operator, useBool, left, right, timestamp, context, vectorMatching);
  }

evaluateScalarBinary(operator: string, useBool: boolean, left: number, right: number): PromQLValue {
    if (isComparison(operator) && !useBool) {
      throw new TypeError('comparisons between scalars must use BOOL modifier');
    }
    return scalar(applyOperator(operator, left, right));
  }

evaluateVectorScalarBinary(
    operator: string,
    useBool: boolean,
    samples: readonly PromQLVectorSample[],
    value: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const results: PromQLVectorSample[] = [];
    for (const sample of samples) {
      const result = this.evaluateVectorScalarSample(sample, operator, useBool, value, context);
      if (result) {results.push(result);}
    }
    return vector(results);
  }

evaluateScalarVectorBinary(
    operator: string,
    useBool: boolean,
    value: number,
    samples: readonly PromQLVectorSample[],
    context: PromQLQueryContext,
  ): PromQLValue {
    const results: PromQLVectorSample[] = [];
    for (const sample of samples) {
      const result = this.evaluateScalarVectorSample(sample, operator, useBool, value, context);
      if (result) {results.push(result);}
    }
    return vector(results);
  }

evaluateVectorScalarSample(
    sample: PromQLVectorSample,
    operator: string,
    useBool: boolean,
    value: number,
    context: PromQLQueryContext,
  ): PromQLVectorSample | undefined {
    if (isNativeHistogramSample(sample)) {return this.evaluateHistogramScalar(sample, operator, value, false, context);}
    return this.evaluateFloatScalarSample(sample, operator, useBool, sample.value, value);
  }

evaluateScalarVectorSample(
    sample: PromQLVectorSample,
    operator: string,
    useBool: boolean,
    value: number,
    context: PromQLQueryContext,
  ): PromQLVectorSample | undefined {
    if (isNativeHistogramSample(sample)) {return this.evaluateHistogramScalar(sample, operator, value, true, context);}
    return this.evaluateFloatScalarSample(sample, operator, useBool, value, sample.value);
  }

evaluateHistogramScalar(
    sample: Extract<PromQLVectorSample, { kind: 'histogram' }>,
    operator: string,
    value: number,
    scalarOnLeft: boolean,
    context: PromQLQueryContext,
  ): PromQLVectorSample | undefined {
    if (operator === '</' || operator === '>/') {
      if (scalarOnLeft) {
        this.annotateHistogramBinaryOmission(operator, sample, 'because this operation requires the histogram on the left side.', context);
        return undefined;
      }
      const trimmed = trimNativeHistogram(sample.histogram, value, operator === '</');
      return trimmed ? this.markBinaryOutput({ ...sample, labels: this.binaryOutputLabels(sample.labels, true), histogram: trimmed }, true, sample) : undefined;
    }
    if (scalarOnLeft && operator !== '*') {
      this.annotateHistogramBinaryOmission(operator, sample, 'because this operation requires the histogram on the left side.', context);
      return undefined;
    }
    const supported = operator === '*' || operator === '/';
    if (!supported) {
      this.annotateHistogramBinaryOmission(operator, sample, 'because this operation requires float samples.', context);
      return undefined;
    }
    const histogram = operator === '/' && !scalarOnLeft
      ? divideNativeHistogramByScalar(sample.histogram, value)
      : scaleNativeHistogram(sample.histogram, value);
    if (!histogram) {
      this.annotateHistogramBinaryOmission(operator, sample, 'because the scaled histogram exceeds the supported bucket population range.', context);
      return undefined;
    }
    return this.markBinaryOutput({ ...sample, labels: this.binaryOutputLabels(sample.labels, true), histogram }, true, sample);
  }

annotateHistogramBinaryOmission(
    operator: string,
    sample: PromQLVectorSample,
    reason: string,
    context: PromQLQueryContext,
  ): void {
    addQueryAnnotation(context, 'info', `PromQL ${operator} omitted ${queryMetricDescription(sample.labels)} ${reason}`);
  }

evaluateFloatScalarSample(
    sample: Extract<PromQLVectorSample, { value: number }>,
    operator: string,
    useBool: boolean,
    left: number,
    right: number,
  ): PromQLVectorSample | undefined {
    if (operator === '</' || operator === '>/') {return undefined;}
    if (isComparison(operator)) {
      const matches = compareValues(operator, left, right);
      if (!useBool && !matches) {return undefined;}
      const dropName = useBool;
      const result = useBool ? Number(matches) : sample.value;
      return this.makeFloatBinaryOutput(sample, dropName, result);
    }
    return this.makeFloatBinaryOutput(sample, true, applyOperator(operator, left, right));
  }

makeFloatBinaryOutput(
    sample: Extract<PromQLVectorSample, { value: number }>,
    dropName: boolean,
    value: number,
  ): PromQLVectorSample {
    return this.markBinaryOutput(sampleWithLabels(
      { ...sample, labels: sample.labels, timestamp: sample.timestamp },
      this.binaryOutputLabels(sample.labels, dropName),
      value,
    ), dropName, sample);
  }

evaluateVectorVectorBinary(
    operator: string,
    useBool: boolean,
    left: Extract<PromQLValue, { kind: 'vector' }>,
    right: Extract<PromQLValue, { kind: 'vector' }>,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching?: VectorMatching,
  ): PromQLValue {
    if (vectorMatching?.cardinality && isSetOperator(operator)) {
      throw new TypeError('Set operators do not accept group_left or group_right');
    }
    const matchKey = (labels: readonly Label[]): string => matchingKey(labels, vectorMatching, this.runtime.state.enableTypeAndUnitLabels);
    const cardinality = vectorMatching?.cardinality ?? 'one-to-one';
    if (!isSetOperator(operator)
      && cardinality !== 'many-to-one'
      && cardinality !== 'one-to-many'
      && vectorMatching?.fillValues === undefined
      && left.samples.length === right.samples.length) {
      const seen = new Set<string>();
      let positionallyMatched = true;
      for (let index = 0; index < left.samples.length; index += 1) {
        const leftSample = left.samples[index]!;
        const rightSample = right.samples[index]!;
        const key = matchKey(leftSample.labels);
        if (key !== matchKey(rightSample.labels) || seen.has(key)) {
          positionallyMatched = false;
          break;
        }
        seen.add(key);
      }
      if (positionallyMatched) {
        const results: PromQLVectorSample[] = [];
        const resultKeys = new Set<string>();
        for (let index = 0; index < left.samples.length; index += 1) {
          const sample = this.runtime.cooperativeVectorBinary.evaluateVectorBinaryPair(
            operator,
            useBool,
            { left: left.samples[index]!, right: right.samples[index]! },
            timestamp,
            context,
            vectorMatching,
            resultKeys,
          );
          if (sample) {results.push(sample);}
        }
        return vector(results);
      }
    }
    const leftByKey = groupSamplesByKey(left.samples, matchKey);
    const rightByKey = groupSamplesByKey(right.samples, matchKey);
    const setResult = this.evaluateSetOperator(operator, left, right, leftByKey, rightByKey, matchKey);
    if (setResult !== undefined) {return setResult;}
    this.validateVectorCardinality(leftByKey, rightByKey, cardinality);
    const pairs = buildBinaryPairs(left, right, leftByKey, rightByKey, matchKey, cardinality);
    appendFillPairs(pairs, left, right, leftByKey, rightByKey, matchKey, vectorMatching, timestamp, this.runtime.state.enableTypeAndUnitLabels);
    const results: PromQLVectorSample[] = [];
    const resultKeys = new Set<string>();
    for (const pair of pairs) {
      const sample = this.runtime.cooperativeVectorBinary.evaluateVectorBinaryPair(operator, useBool, pair, timestamp, context, vectorMatching, resultKeys);
      if (sample) {results.push(sample);}
    }
    return vector(results);
  }

evaluateSetOperator(
    operator: string,
    left: Extract<PromQLValue, { kind: 'vector' }>,
    right: Extract<PromQLValue, { kind: 'vector' }>,
    leftByKey: Map<string, PromQLVectorSample[]>,
    rightByKey: Map<string, PromQLVectorSample[]>,
    matchKey: (labels: readonly Label[]) => string,
  ): PromQLValue | undefined {
    if (operator === 'and') {return vector(left.samples.filter((sample) => rightByKey.has(matchKey(sample.labels))));}
    if (operator === 'unless') {return vector(left.samples.filter((sample) => !rightByKey.has(matchKey(sample.labels))));}
    if (operator !== 'or') {return undefined;}
    const leftKeys = new Set(leftByKey.keys());
    return vector([...left.samples, ...right.samples.filter((sample) => !leftKeys.has(matchKey(sample.labels)))]);
  }

validateVectorCardinality(
    leftByKey: Map<string, PromQLVectorSample[]>,
    rightByKey: Map<string, PromQLVectorSample[]>,
    cardinality: NonNullable<VectorMatching['cardinality']> | 'one-to-one',
  ): void {
    for (const [key, leftGroup] of leftByKey) {
      const rightGroup = rightByKey.get(key) ?? [];
      if (rightGroup.length === 0) {continue;}
      if (cardinality === 'one-to-one' && (leftGroup.length > 1 || rightGroup.length > 1)) {
        throw new TypeError('Many-to-many vector matching is not supported for this operation');
      }
      if (cardinality === 'many-to-one' && rightGroup.length > 1) {
        throw new TypeError('group_left requires the right side to have unique matching labels');
      }
      if (cardinality === 'one-to-many' && leftGroup.length > 1) {
        throw new TypeError('group_right requires the left side to have unique matching labels');
      }
    }
  }

binaryOutputLabels(labels: readonly Label[], dropName: boolean): readonly Label[] {
    return dropName && !this.runtime.state.enableDelayedNameRemoval ? removeMetricName(labels, this.runtime.state.enableTypeAndUnitLabels) : labels;
  }

markBinaryOutput<T extends object>(sample: T, dropName: boolean, source: PromQLVectorSample): T {
    return withDropMetricNameMarker(sample, this.runtime.state.enableDelayedNameRemoval && (dropName || hasDropMetricNameMarker(source)));
  }
}

type VectorBinaryPair = Readonly<{ left: PromQLVectorSample; right: PromQLVectorSample }>;

function isSetOperator(operator: string): boolean {
  return operator === 'and' || operator === 'or' || operator === 'unless';
}

function groupSamplesByKey(
  samples: readonly PromQLVectorSample[],
  matchKey: (labels: readonly Label[]) => string,
): Map<string, PromQLVectorSample[]> {
  const groups = new Map<string, PromQLVectorSample[]>();
  for (const sample of samples) {
    const key = matchKey(sample.labels);
    const group = groups.get(key) ?? [];
    group.push(sample);
    groups.set(key, group);
  }
  return groups;
}

function buildBinaryPairs(
  left: Extract<PromQLValue, { kind: 'vector' }>,
  right: Extract<PromQLValue, { kind: 'vector' }>,
  leftByKey: Map<string, PromQLVectorSample[]>,
  rightByKey: Map<string, PromQLVectorSample[]>,
  matchKey: (labels: readonly Label[]) => string,
  cardinality: NonNullable<VectorMatching['cardinality']> | 'one-to-one',
): VectorBinaryPair[] {
  if (cardinality === 'one-to-many') {
    return right.samples.flatMap((rightSample) => {
      const leftSample = leftByKey.get(matchKey(rightSample.labels))?.[0];
      return leftSample ? [{ left: leftSample, right: rightSample }] : [];
    });
  }
  return left.samples.flatMap((leftSample) => {
    const matches = rightByKey.get(matchKey(leftSample.labels)) ?? [];
    return matches.map((rightSample) => ({ left: leftSample, right: rightSample }));
  });
}

function appendFillPairs(
  pairs: VectorBinaryPair[],
  left: Extract<PromQLValue, { kind: 'vector' }>,
  right: Extract<PromQLValue, { kind: 'vector' }>,
  leftByKey: Map<string, PromQLVectorSample[]>,
  rightByKey: Map<string, PromQLVectorSample[]>,
  matchKey: (labels: readonly Label[]) => string,
  vectorMatching: VectorMatching | undefined,
  timestamp: number,
  enableTypeAndUnitLabels: boolean,
): void {
  const fillValues = vectorMatching?.fillValues;
  if (fillValues?.right !== undefined) {
    for (const leftSample of left.samples) {
      if (!rightByKey.has(matchKey(leftSample.labels))) {pairs.push({
        left: leftSample,
        right: { labels: labelsForMatching(leftSample.labels, vectorMatching, enableTypeAndUnitLabels), timestamp, value: fillValues.right },
      });}
    }
  }
  if (fillValues?.left !== undefined) {
    for (const rightSample of right.samples) {
      if (!leftByKey.has(matchKey(rightSample.labels))) {pairs.push({
        left: { labels: labelsForMatching(rightSample.labels, vectorMatching, enableTypeAndUnitLabels), timestamp, value: fillValues.left },
        right: rightSample,
      });}
    }
  }
}
