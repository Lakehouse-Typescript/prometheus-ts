import type { PromQLMatrix } from '../ast.js';
import { type FloatSample } from '../../model/sample.js';
import { type NativeHistogram, type NativeHistogramSample } from '../../model/histogram.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { type SelectorRangeModifier } from './engine-histogram-interpolation.js';

export type RangeFunctionArguments = [
  name: string,
  input: PromQLMatrix,
  outputTimestamp: number,
  rangeEnd: number,
  rangeMs: number,
  context: PromQLQueryContext,
  functionParameters?: readonly number[],
  useStartTimestamps?: boolean,
  checkTimeout?: () => void,
  rangeModifier?: SelectorRangeModifier,
  lookbackDeltaMs?: number,
  delayedNameRemoval?: boolean,
  dropTypeAndUnitLabels?: boolean,
  rangePosition?: string,
];

export type RangeFunctionYield =
  | { kind: 'checkpoint' }
  | { kind: 'mean'; values: number[] }
  | { kind: 'quantile'; q: number; values: number[] }
  | { kind: 'variance'; values: number[] }
  | { kind: 'regression'; samples: readonly FloatSample[]; interceptTimestamp: number }
  | { kind: 'histogram-equal'; left: NativeHistogram; right: NativeHistogram }
  | { kind: 'histogram-reset'; previous: NativeHistogramSample; current: NativeHistogramSample; useStartTimestamps: boolean }
  | { kind: 'histogram-combine'; histograms: readonly NativeHistogram[]; average: boolean }
  | { kind: 'histogram-reconcile'; histograms: readonly NativeHistogram[] }
  | { kind: 'histogram-compact'; histogram: NativeHistogram }
  | { kind: 'histogram-difference'; previous: NativeHistogram; current: NativeHistogram }
  | { kind: 'histogram-counter-increase'; samples: readonly NativeHistogramSample[]; useStartTimestamps: boolean; rangeStart?: number }
  | { kind: 'histogram-scale'; histogram: NativeHistogram; factor: number }
  | { kind: 'histogram-interpolate'; left: NativeHistogramSample; right: NativeHistogramSample; fraction: number; isCounter: boolean; useStartTimestamps: boolean };

export type RangeFunctionResume =
  | number
  | boolean
  | { slope: number; intercept: number }
  | NativeHistogram
  | NativeHistogram[]
  | undefined;
