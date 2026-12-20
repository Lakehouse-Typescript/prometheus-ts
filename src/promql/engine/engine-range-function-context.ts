import type { PromQLMatrix } from '../ast.js';
import type { FloatSample } from '../../model/sample.js';
import type { NativeHistogram, NativeHistogramSample } from '../../model/histogram.js';
import type { PromQLQueryContext } from './engine-query-cost.js';
import type { RangeFunctionArguments } from './engine-range-types.js';
import type { SelectorRangeModifier } from './engine-histogram-interpolation.js';

export type RangeFunctionOptions = Readonly<{
  name: string;
  outputTimestamp: number;
  rangeEnd: number;
  rangeStart: number;
  rangeMs: number;
  context: PromQLQueryContext;
  functionParameters: readonly number[];
  useStartTimestamps: boolean;
  checkTimeout: () => void;
  rangeModifier: SelectorRangeModifier | undefined;
  lookbackDeltaMs: number;
  delayedNameRemoval: boolean;
  dropTypeAndUnitLabels: boolean;
  enableTypeAndUnitLabels: boolean;
  rangePosition: string;
}>;

export type RangeFunctionSeries = PromQLMatrix['series'][number];

export type RangeFunctionSeriesData = Readonly<{
  series: RangeFunctionSeries;
  samples: RangeFunctionSeries['samples'];
  sampleStart: number;
  sampleEnd: number;
  sampleCount: number;
  hasHistograms: boolean;
  hasFloats: boolean;
  hasSampleDropMetricNameMarker: boolean;
  hasStartTimeOverlap: boolean;
  histogramSamples: NativeHistogramSample[];
  histogramValues: NativeHistogram[];
  floatSamples: FloatSample[];
  values: number[];
}>;

export type RangeFunctionProgress = { processedSamples: number };

export function rangeFunctionOptionsFromArguments(
  args: RangeFunctionArguments,
  enableTypeAndUnitLabels: boolean,
): RangeFunctionOptions {
  const [
    name,
    ,
    outputTimestamp,
    rangeEnd,
    rangeMs,
    context,
    functionParameters = [],
    useStartTimestamps = false,
    checkTimeout = () => undefined,
    rangeModifier,
    lookbackDeltaMs = 0,
    delayedNameRemoval = false,
    dropTypeAndUnitLabels = false,
    rangePosition = 'unknown position',
  ] = args;
  return {
    name,
    outputTimestamp,
    rangeEnd,
    rangeStart: rangeEnd - rangeMs,
    rangeMs,
    context,
    functionParameters,
    useStartTimestamps,
    checkTimeout,
    rangeModifier,
    lookbackDeltaMs,
    delayedNameRemoval,
    dropTypeAndUnitLabels,
    enableTypeAndUnitLabels,
    rangePosition,
  };
}
