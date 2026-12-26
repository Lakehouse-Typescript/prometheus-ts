import type { DatabaseQueryPreparationOutputContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { LabelMatcher } from '../../../model/labels.js';
import type { Sample, TimeSeries } from '../../../model/sample.js';
import type { QueryExecutionContext, Queryable, TimeRange } from '../../../storage/interfaces.js';
import type { PreparedQueryState } from './query-preparation-state.js';
import { lowerBound } from '../options.js';
import { estimateQueryCostFromSeries } from '../query-cost.js';

type CostOperations = Pick<Queryable, 'estimateQueryCost' | 'estimateQueryCostAsync'>;
type IterationOperations = Pick<Queryable, 'iterateInstant' | 'iterateRawRange'>;
type SelectionOperations = Pick<Queryable, 'selectRawRange' | 'selectInstant' | 'selectRange' | 'selectSeries' | 'labelNames' | 'labelValues'>;

export class DatabaseQueryPreparationOutputService {
  constructor(private readonly runtime: DatabaseQueryPreparationOutputContext) {}
  createDirectQueryable(): Queryable {
    const runtime = this.runtime;
    return {
      selectInstant: (...args) => runtime.queryPreparation.selectInstant(...args),
      selectRange: (...args) => runtime.rangeQuery.selectRange(...args),
      selectSeries: (...args) => runtime.rangeQuery.selectSeries(...args),
      labelNames: (...args) => runtime.labelQuery.labelNames(...args),
      labelValues: (...args) => runtime.labelQuery.labelValues(...args),
      selectRawRange: (...args) => runtime.rangeQuery.selectRawRange(...args),
      prepareQuery: (...args) => runtime.queryPreparation.prepareQuery(...args),
      estimateQueryCost: (...args) => runtime.queryPreparation.estimateQueryCost(...args),
    };
  }

  createPreparedQueryable(state: PreparedQueryState): Queryable {
    return Object.assign(
      {
        instantSeriesAreLabelOrdered: true,
        instantSeriesCountHint: state.singleBlockSeries?.length ??
          state.preparedByFingerprint.size,
      } as Queryable,
      this.createPreparedCostOperations(state),
      this.createPreparedIterationOperations(state),
      this.createPreparedSelectionOperations(state),
    );
  }

  createPreparedCostOperations(state: PreparedQueryState): CostOperations {
    return {
      estimateQueryCost: (selectors, context) => estimateQueryCostFromSeries(
        selectors,
        context,
        (matchers, range, queryContext) => this.runtime.queryPreparationCache.queryPreparedSeries(state, matchers, range, queryContext),
      ),
      estimateQueryCostAsync: (selectors, context) => this.runtime.queryPreparationCost.estimatePreparedQueryCostAsync(state, selectors, context),
    };
  }

  createPreparedIterationOperations(state: PreparedQueryState): IterationOperations {
    const database = this;
    const storageState = this.runtime.storageState;
    const preparedQueryCache = this.runtime.queryPreparationCache;
    return {
      iterateInstant: async function* (matchers, timestamp, lookbackMs, context) {
        database.validateInstantRange(timestamp, lookbackMs);
        const range = { start: Math.max(Number.MIN_SAFE_INTEGER, timestamp - lookbackMs), end: timestamp };
        storageState.validateRange(range);
        let processedSeries = 0;
        for (const series of preparedQueryCache.matchingPreparedSeries(state, matchers, context)) {
          context?.checkTimeout();
          const sample = series.samples[preparedQueryCache.instantPositionAtOrBefore(state, series, timestamp)];
          if (sample && !sample.stale && timestamp - sample.timestamp < lookbackMs) {
            context?.onSeriesRead?.(sample.labels);
            context?.onSampleRead?.(sample);
            yield sample;
          }
          processedSeries += 1;
          if (processedSeries % 4_096 === 0) {
            await yieldToEventLoop();
            context?.checkTimeout();
          }
        }
        context?.checkTimeout(true);
      },
      iterateRawRange: async function* (matchers, range, context) {
        storageState.validateRange(range);
        let processedSamples = 0;
        let nextSampleCheck = 4_096;
        let nextSampleYield = 16_384;
        let processedSeries = 0;
        for (const series of preparedQueryCache.matchingPreparedSeries(state, matchers, context)) {
          context?.checkTimeout();
          const samples = series.samples;
          const firstIndex = lowerBound(samples, range.start);
          const lastSample = samples.at(-1);
          if (firstIndex === 0 && lastSample && lastSample.timestamp <= range.end) {
            processedSamples += samples.length;
            while (processedSamples >= nextSampleCheck) {
              context?.checkTimeout();
              nextSampleCheck += 4_096;
            }
            while (processedSamples >= nextSampleYield) {
              context?.checkTimeout();
              nextSampleYield += 16_384;
              await yieldToEventLoop();
              context?.checkTimeout();
            }
            yield Object.freeze({ labels: series.labels, samples: Object.freeze(samples) });
          } else {
            const selected: Sample[] = [];
            for (let index = firstIndex; index < samples.length; index += 1) {
              const sample = samples[index]!;
              if (sample.timestamp > range.end) {break;}
              selected.push(sample);
              processedSamples += 1;
              if (processedSamples >= nextSampleCheck) {
                nextSampleCheck += 4_096;
                context?.checkTimeout();
              }
              if (processedSamples >= nextSampleYield) {
                nextSampleYield += 16_384;
                context?.checkTimeout();
                await yieldToEventLoop();
                context?.checkTimeout();
              }
            }
            if (selected.length > 0) {
              yield Object.freeze({ labels: series.labels, samples: Object.freeze(selected) });
            }
          }
          processedSeries += 1;
          if (processedSeries % 4_096 === 0) {
            await yieldToEventLoop();
            context?.checkTimeout();
          }
        }
        context?.checkTimeout(true);
      },
    };
  }

  createPreparedSelectionOperations(state: PreparedQueryState): SelectionOperations {
    const database = this;
    const preparedQueryCache = this.runtime.queryPreparationCache;
    const rangeQuery = this.runtime.rangeQuery;
    const labelQuery = this.runtime.labelQuery;
    return {
      selectRawRange: (matchers, range, context) =>
        preparedQueryCache.createPreparedRangeSeries(
          state, matchers, range, context, true,
        ),
      selectInstant: (matchers, timestamp, lookbackMs, context) => {
        database.validateInstantRange(timestamp, lookbackMs);
        const range = { start: Math.max(Number.MIN_SAFE_INTEGER, timestamp - lookbackMs), end: timestamp };
        this.runtime.storageState.validateRange(range);
        const result: Sample[] = [];
        for (const series of preparedQueryCache.matchingPreparedSeries(state, matchers, context)) {
          context?.checkTimeout();
          const sample = series.samples[preparedQueryCache.instantPositionAtOrBefore(state, series, range.end)];
          if (sample && !sample.stale && timestamp - sample.timestamp < lookbackMs) {
            context?.onSeriesRead?.(sample.labels);
            context?.onSampleRead?.(sample);
            result.push(sample);
          }
        }
        return Object.freeze(result);
      },
      selectRange: (matchers, range, context) => database.selectPreparedRange(state, matchers, range, context),
      selectSeries: (matchers, range) => range
        ? preparedQueryCache.createPreparedRangeSeries(state, matchers, range)
        : rangeQuery.selectSeries(matchers),
      labelNames: (matchers) => labelQuery.labelNames(matchers),
      labelValues: (name, matchers) => labelQuery.labelValues(name, matchers),
    };
  }

  selectPreparedRange(
    state: PreparedQueryState,
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): readonly TimeSeries[] {
    const result: TimeSeries[] = [];
    for (const series of this.runtime.queryPreparationCache.queryPreparedSeries(state, matchers, range, context, false)) {
      context?.onSeriesRead?.(series.labels);
      for (const sample of series.samples) {context?.onSampleRead?.(sample);}
      result.push(Object.freeze({ labels: series.labels, samples: Object.freeze(series.samples) }));
    }
    return Object.freeze(result);
  }

  validateInstantRange(timestamp: number, lookbackMs: number): void {
    if (!Number.isSafeInteger(timestamp)) {throw new RangeError('Query timestamp must be safe integer milliseconds');}
    if (!Number.isSafeInteger(lookbackMs) || lookbackMs < 0) {throw new RangeError('lookbackMs must be non-negative');}
  }
}
