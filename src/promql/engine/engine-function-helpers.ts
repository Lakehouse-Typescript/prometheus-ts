import { isNativeHistogramSample, type FloatSample } from '../../model/sample.js';
import type { PromQLValue, PromQLVectorSample } from '../ast.js';
import { formatPrometheusFloat, type Label } from '../../model/index.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import { vector, asScalar, removeMetricName } from './engine-label-matching.js';
import { addQueryAnnotation, type PromQLQueryContext } from './engine-query-cost.js';

export function sampleWithLabels(sample: FloatSample, labels = sample.labels, value = sample.value): PromQLVectorSample {
  return withDropMetricNameMarker({ labels, timestamp: sample.timestamp, value }, hasDropMetricNameMarker(sample));
}

export function instantSelectorSample(sample: FloatSample): PromQLVectorSample {
  const result = sampleWithLabels(sample);
  return sample.startTimestamp === undefined ? result
    : { ...result, startTimestamp: sample.startTimestamp };
}

export function isFloatVectorSample(sample: PromQLVectorSample): sample is FloatSample {
  return !isNativeHistogramSample(sample);
}

export function comparePrometheusFloatValues(
  left: number,
  right: number,
  descending = false,
): number {
  const leftIsNaN = Number.isNaN(left);
  const rightIsNaN = Number.isNaN(right);
  if (leftIsNaN || rightIsNaN) {
    if (leftIsNaN === rightIsNaN) {return 0;}
    return leftIsNaN ? 1 : -1;
  }
  if (left < right) {return descending ? 1 : -1;}
  if (left > right) {return descending ? -1 : 1;}
  return 0;
}

export function vectorSampleWithLabels(sample: PromQLVectorSample, labels: readonly Label[]): PromQLVectorSample {
  return isNativeHistogramSample(sample)
    ? { ...sample, labels }
    : sampleWithLabels(sample, labels);
}

export function applyFunctionToValue(
  value: PromQLValue,
  name: string,
  timestamp: number,
  extra?: readonly PromQLValue[],
  delayedNameRemoval = false,
  dropTypeAndUnitLabels = false,
  isInstantQuery = true,
): PromQLValue {
  if (value.kind !== 'vector') {throw new TypeError(`${name} expects an instant vector`);}
  const floatSamples = value.samples.filter(isFloatVectorSample);
  const unary: Record<string, (number: number) => number> = {
    abs: Math.abs,
    acos: Math.acos,
    acosh: Math.acosh,
    asin: Math.asin,
    asinh: Math.asinh,
    atan: Math.atan,
    atanh: Math.atanh,
    ceil: Math.ceil,
    cos: Math.cos,
    cosh: Math.cosh,
    deg: (value) => value * (180 / Math.PI),
    floor: Math.floor,
    round: (value) => value,
    sqrt: Math.sqrt,
    exp: Math.exp,
    ln: Math.log,
    log2: Math.log2,
    log10: Math.log10,
    rad: (value) => value * (Math.PI / 180),
    sgn: Math.sign,
    sin: Math.sin,
    sinh: Math.sinh,
    tan: Math.tan,
    tanh: Math.tanh,
  };
  if (name === 'sort' || name === 'sort_desc') {
    const descending = name === 'sort_desc';
    const samples = isInstantQuery
      ? [...floatSamples].sort((left, right) => (
        comparePrometheusFloatValues(left.value, right.value, descending)
      ))
      : floatSamples;
    return vector(samples);
  }
  if (name === 'clamp_min' || name === 'clamp_max' || name === 'clamp') {
    const lower = asScalar(extra![0]!, name);
    let upper = Infinity;
    if (name === 'clamp') {
      upper = asScalar(extra![1]!, name);
    } else if (name === 'clamp_max') {
      upper = lower;
    }
    if (name === 'clamp' && lower > upper) {return vector([]);}
    const minimum = name === 'clamp_min' || name === 'clamp' ? lower : -Infinity;
    return vector(floatSamples.map((sample) => withDropMetricNameMarker(sampleWithLabels(
      sample,
      delayedNameRemoval ? sample.labels : removeMetricName(sample.labels, dropTypeAndUnitLabels),
      Math.min(upper, Math.max(minimum, sample.value)),
    ), delayedNameRemoval || hasDropMetricNameMarker(sample))));
  }
  const transform = unary[name]!;
  return vector(floatSamples.map((sample) => {
    let result = transform(sample.value);
    if (name === 'round') {
      const nearest = extra?.[0]?.kind === 'scalar' ? extra[0].value : 1;
      const nearestInverse = 1 / nearest;
      result = Math.floor(sample.value * nearestInverse + 0.5) / nearestInverse;
    }
    return withDropMetricNameMarker(
      sampleWithLabels(sample, delayedNameRemoval ? sample.labels : removeMetricName(sample.labels, dropTypeAndUnitLabels), result),
      delayedNameRemoval || hasDropMetricNameMarker(sample),
    );
  }));
}

export const maxPromQLAggregationK = 9_223_372_036_854_774_784;

export function aggregationKCount(parameterValue: number, sampleCount: number): number {
  if (Number.isNaN(parameterValue)) {throw new TypeError('Parameter value is NaN');}
  if (parameterValue < 1) {return 0;}
  if (parameterValue >= maxPromQLAggregationK) {
    throw new RangeError(`Scalar value ${formatPrometheusFloat(parameterValue)} overflows int64`);
  }
  return Math.min(sampleCount, Math.trunc(parameterValue));
}

export function limitRatioParameter(
  parameterValue: number, context: PromQLQueryContext, position: string,
): number {
  if (Number.isNaN(parameterValue)) {throw new TypeError('Ratio value is NaN');}
  const ratio = Math.min(1, Math.max(-1, parameterValue));
  if (ratio !== parameterValue) {
    addQueryAnnotation(
      context,
      'warning',
      'PromQL warning: ratio value should be between -1 and 1, '
      + `got ${formatPrometheusFloat(parameterValue)}, `
      + `capping to ${formatPrometheusFloat(ratio)} (${position})`,
    );
  }
  return ratio;
}
