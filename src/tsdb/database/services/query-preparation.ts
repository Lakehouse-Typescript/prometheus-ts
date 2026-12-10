import type { DatabaseQueryPreparationContext } from '../runtime.js';
import { compareLabelSets, type LabelMatcher } from '../../../model/labels.js';
import { lowerBound } from '../options.js';
import type { Sample } from '../../../model/sample.js';
import type { QueryCostEstimate, QueryExecutionContext, Queryable, QuerySelectorRange, TimeRange } from '../../../storage/interfaces.js';
import { estimateQueryCostFromSeries } from '../query-cost.js';

export class DatabaseQueryPreparationService {
  constructor(private readonly runtime: DatabaseQueryPreparationContext) {}
  selectInstant(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context?: QueryExecutionContext,
  ): readonly Sample[] {
    if (!Number.isSafeInteger(timestamp)) {throw new RangeError('Query timestamp must be safe integer milliseconds');}
    if (!Number.isSafeInteger(lookbackMs) || lookbackMs < 0) {throw new RangeError('lookbackMs must be non-negative');}
    const result: Sample[] = [];
    const range: TimeRange = {
      start: Math.max(Number.MIN_SAFE_INTEGER, timestamp - lookbackMs),
      end: timestamp,
    };
    for (const series of this.runtime.headRead.querySeries(matchers, range, context)) {
      context?.checkTimeout();
      const position = lowerBound(series.samples, timestamp);
      const sample = series.samples[position]?.timestamp === timestamp
        ? series.samples[position]
        : series.samples[position - 1];
      if (sample && !sample.stale && timestamp - sample.timestamp < lookbackMs) {
        context?.onSeriesRead?.(sample.labels);
        context?.onSampleRead?.(sample);
        result.push(sample);
      }
    }
    context?.checkTimeout();
    return result.sort((left, right) => compareLabelSets(left.labels, right.labels));
  }

  async prepareQuery(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): Promise<Queryable> {
    if (this.runtime.state.closed) {throw new Error('TSDB is closed');}
    if (selectors.length === 0) {return this.runtime.queryPreparationOutput.createDirectQueryable();}
    context.checkTimeout();
    const state = this.runtime.queryPreparationState.createPreparedQueryState(selectors, context);
    await this.runtime.queryPreparationState.prepareHeadSamples(state);
    await this.runtime.queryPreparationState.prepareBlockSamples(state);
    this.runtime.queryPreparationState.flushPreparedSampleReservations(state);
    await this.runtime.queryPreparationState.normalizePreparedSeries(state);
    await this.runtime.queryPreparationState.indexPreparedSeriesByMatcher(state);
    context.checkTimeout(true);
    return this.runtime.queryPreparationOutput.createPreparedQueryable(state);
  }

  estimateQueryCost(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): QueryCostEstimate {
    return estimateQueryCostFromSeries(selectors, context, (matchers, range, queryContext) =>
      this.runtime.headRead.querySeries(matchers, range, queryContext));
  }
}
