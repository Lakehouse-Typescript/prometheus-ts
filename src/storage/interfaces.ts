import type { Label, LabelMatcher } from '../model/labels.js';
import type { Exemplar } from '../model/exemplar.js';
import type { MetricMetadata, MetricMetadataSource } from '../model/metadata.js';
import type { Sample, TimeSeries } from '../model/sample.js';

export type TimeRange = Readonly<{
  start: number;
  end: number;
}>;

export type PreparedQueryByteLease = Readonly<{
  reserve: (byteLength: number) => void;
  release: () => void;
}>;

export type QueryExecutionContext = Readonly<{
  checkTimeout: (force?: boolean) => void;
  signal?: AbortSignal;
  onSeriesRead?: (labels: readonly Label[]) => void;
  onSampleRead?: (sample: Sample) => void;
  onSamplePrepared?: (sample: Sample) => void;
  onPreparedSampleUnits?: (units: number) => void;
  onPreparedSeries?: (count: number, estimatedBytes?: number) => void;
  onWarning?: (message: string) => void;
  reservePreparedQueryBytes?: (byteLength: number) => () => void;
  createPreparedQueryByteLease?: () => PreparedQueryByteLease;
}>;

export type QuerySelectorRange = Readonly<{
  start: number;
  end: number;
  matchers: readonly LabelMatcher[];
  estimatedEvaluations?: number;
  sampleWindowMs?: number;
  instantSamplesPerEvaluation?: number;
  latestSampleOnly?: boolean;
}>;

export type QueryCostEstimate = Readonly<{
  seriesTouched: number;
  samplesRead: number;
}>;

export interface Appendable {
  append(samples: readonly Sample[]): Promise<void>;
  appendWithMetadata?(
    samples: readonly Sample[],
    metadata: readonly MetricMetadata[],
    metadataSource?: MetricMetadataSource,
  ): Promise<void>;
  appendWithExemplars?(samples: readonly Sample[], exemplars: readonly Exemplar[]): Promise<number>;
  appendWithData?(
    samples: readonly Sample[],
    exemplars?: readonly Exemplar[],
    metadata?: readonly MetricMetadata[],
    metadataSource?: MetricMetadataSource,
  ): Promise<number>;
}

export interface Queryable {
  instantSeriesAreLabelOrdered?: boolean;
  instantSeriesCountHint?: number;
  prepareQuery?(selectors: readonly QuerySelectorRange[], context: QueryExecutionContext): Promise<Queryable>;
  estimateQueryCost?(selectors: readonly QuerySelectorRange[], context: QueryExecutionContext): QueryCostEstimate;
  estimateQueryCostAsync?(selectors: readonly QuerySelectorRange[], context: QueryExecutionContext): Promise<QueryCostEstimate>;
  iterateInstant?(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context?: QueryExecutionContext,
  ): AsyncIterable<Sample>;
  iterateRawRange?(matchers: readonly LabelMatcher[], range: TimeRange, context?: QueryExecutionContext): AsyncIterable<TimeSeries>;
  selectRawRange?(matchers: readonly LabelMatcher[], range: TimeRange, context?: QueryExecutionContext): readonly TimeSeries[];
  selectInstant(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context?: QueryExecutionContext,
  ): readonly Sample[];
  selectRange(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): readonly TimeSeries[];
  selectSeries(matchers: readonly LabelMatcher[], range?: TimeRange): readonly TimeSeries[];
  labelNames(matchers?: readonly LabelMatcher[]): readonly string[];
  labelValues(name: string, matchers?: readonly LabelMatcher[]): readonly string[];
}

export interface Storage extends Appendable, Queryable {
  close(): Promise<void>;
}
