import type { DatabaseQueryPreparationContext } from '../runtime.js';
import { labelsFingerprint, type LabelMatcher } from '../../../model/labels.js';
import { lowerBound } from '../options.js';
import type { Sample } from '../../../model/sample.js';
import type { QueryCostEstimate, QueryExecutionContext, Queryable, QuerySelectorRange, TimeRange } from '../../../storage/interfaces.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { estimateQueryCostFromSeries } from '../query-cost.js';
import type { HeadSampleStore } from '../../head-sample-store.js';
import type { HeadSeries, MutableSeries } from '../early.js';
import {
  matcherKey,
  type PreparedQueryState,
} from './query-preparation-state.js';

const maxCachedPreparedQuerySamples = 262_144;

type CachedHeadPreparedQuery = Readonly<{
  selectorKey: string;
  walSamples: HeadSampleStore;
  walSampleCount: number;
  databaseSampleCount: number;
  minimumValidTimestamp: number;
  headSeriesCount: number;
  preparedByFingerprint: Map<string, MutableSeries>;
  preparedSeriesByMatcherKey: Map<string, readonly MutableSeries[]>;
  preparedSeriesAreLabelOrdered: boolean;
  preparedSampleUnits: number;
}>;

type HeadPreparedQuerySnapshot = Pick<
  CachedHeadPreparedQuery,
  | 'walSamples'
  | 'walSampleCount'
  | 'databaseSampleCount'
  | 'minimumValidTimestamp'
  | 'headSeriesCount'
>;

function preparedSelectorKey(selectors: readonly QuerySelectorRange[]): string {
  return JSON.stringify(
    selectors.map(({ start, end, latestSampleOnly, matchers }) => [
      start,
      end,
      latestSampleOnly ?? false,
      matchers.map(({ name, operator, value }) => [name, operator, value]),
    ]),
  );
}

// Non-agent heads only add series in place. Rebuilds replace the entire
// map, so a weak key also lets the old sample store be collected.
type HeadMatches = {
  size: number;
  byMatcher: Map<string, readonly HeadSeries[]>;
};

const maxCachedMatchers = 8;
const maxSeriesPerMatcher = 32_768;

export class DatabaseQueryPreparationService {
  private readonly headMatches = new WeakMap<
    Map<string, HeadSeries>, HeadMatches
  >();
  private cachedHeadPreparedQuery: CachedHeadPreparedQuery | undefined;

  constructor(private readonly runtime: DatabaseQueryPreparationContext) {}
  selectInstant(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context?: QueryExecutionContext,
  ): readonly Sample[] {
    if (!Number.isSafeInteger(timestamp)) {
      throw new RangeError('Query timestamp must be safe integer milliseconds');
    }
    if (!Number.isSafeInteger(lookbackMs) || lookbackMs < 0) {
      throw new RangeError('lookbackMs must be non-negative');
    }
    if (this.runtime.state.blocks.length === 0
      && this.runtime.state.deletions.length === 0) {
      const samples = this.runtime.headRead.latestHeadSamples(
        matchers,
        timestamp,
        lookbackMs,
        context,
      );
      if (context) {
        for (const sample of samples) {
          context.checkTimeout();
          context.onSeriesRead?.(sample.labels);
          context.onSampleRead?.(sample);
        }
        context.checkTimeout();
      }
      return samples;
    }
    const result: Sample[] = [];
    const range: TimeRange = {
      start: Math.max(Number.MIN_SAFE_INTEGER, timestamp - lookbackMs),
      end: timestamp,
    };
    for (const series of this.runtime.headRead.querySeries(
      matchers,
      range,
      context,
    )) {
      context?.checkTimeout();
      const position = lowerBound(series.samples, timestamp);
      const sample =
        series.samples[position]?.timestamp === timestamp
          ? series.samples[position]
          : series.samples[position - 1];
      if (
        sample &&
        !sample.stale &&
        timestamp - sample.timestamp < lookbackMs
      ) {
        context?.onSeriesRead?.(sample.labels);
        context?.onSampleRead?.(sample);
        result.push(sample);
      }
    }
    context?.checkTimeout();
    return result;
  }

  async prepareQuery(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): Promise<Queryable> {
    if (this.runtime.state.closed) {
      throw new Error('TSDB is closed');
    }
    if (selectors.length === 0) {
      return this.runtime.queryPreparationOutput.createDirectQueryable();
    }
    context.checkTimeout();
    const state = this.runtime.queryPreparationState.createPreparedQueryState(
      selectors,
      context,
    );
    const selectorKey = preparedSelectorKey(selectors);
    const cached = this.cachedHeadPreparedQuery;
    const canSnapshotHead =
      !this.runtime.state.agentMode &&
      this.runtime.state.blocks.length === 0 &&
      this.runtime.state.deletions.length === 0;
    const snapshot: HeadPreparedQuerySnapshot | undefined = canSnapshotHead
      ? {
          walSamples: this.runtime.state.walSamples,
          walSampleCount: this.runtime.state.walSamples.length,
          databaseSampleCount: this.runtime.state.sampleCount,
          minimumValidTimestamp: this.runtime.state.minimumValidTimestamp,
          headSeriesCount: this.runtime.state.series.size,
        }
      : undefined;
    if (
      snapshot &&
      cached &&
      cached.selectorKey === selectorKey &&
      this.sameHeadSnapshot(cached, snapshot)
    ) {
      state.preparedByFingerprint = cached.preparedByFingerprint;
      state.preparedSeriesByMatcherKey = new Map(
        cached.preparedSeriesByMatcherKey,
      );
      state.preparedSeriesAreLabelOrdered =
        cached.preparedSeriesAreLabelOrdered;
      await this.replayPreparedSampleReservations(
        state, cached.preparedSampleUnits,
      );
      context.checkTimeout(true);
      return this.runtime.queryPreparationOutput.createPreparedQueryable(state);
    }
    this.cachedHeadPreparedQuery = undefined;
    const head = this.runtime.state.series;
    const key = snapshot && selectors.length === 1
      ? matcherKey(selectors[0]!.matchers) : undefined;
    const cache = this.headMatches.get(head);
    const ordered = key !== undefined && cache?.size === head.size
      ? cache.byMatcher.get(key) : undefined;
    const visited = await this.runtime.queryPreparationState.prepareHeadSamples(
      state, ordered,
    );
    await this.runtime.queryPreparationState.prepareBlockSamples(state);
    this.runtime.queryPreparationState.flushPreparedSampleReservations(state);
    this.runtime.queryPreparationState.flushPreparedSeries(state);
    await this.runtime.queryPreparationState.normalizePreparedSeries(state);
    await this.runtime.queryPreparationState.indexPreparedSeriesByMatcher(
      state,
    );
    context.checkTimeout(true);
    if (
      (selectors.length === 1 || context.onPreparedSampleUnits !== undefined) &&
      snapshot &&
      state.processedSamples <= maxCachedPreparedQuerySamples &&
      !state.hasNativeHistograms &&
      this.isHeadSnapshotCurrent(snapshot)
    ) {
      if (!ordered && key !== undefined) {
        this.rememberHeadMatches(head, key, visited, state);
      }
      this.cachedHeadPreparedQuery = {
        selectorKey,
        ...snapshot,
        preparedByFingerprint: state.preparedByFingerprint,
        preparedSeriesByMatcherKey: state.preparedSeriesByMatcherKey,
        preparedSeriesAreLabelOrdered: state.preparedSeriesAreLabelOrdered,
        // Normalization work counts towards yields, never the sample budget.
        preparedSampleUnits: state.preparedSampleUnits,
      };
    }
    return this.runtime.queryPreparationOutput.createPreparedQueryable(state);
  }

  private rememberHeadMatches(
    head: Map<string, HeadSeries>,
    key: string,
    visited: number,
    state: PreparedQueryState,
  ): void {
    // A narrow time window can omit matching series. Only reuse the
    // ordering when every match contributed to this query.
    const matching = state.preparedSeriesByMatcherKey.get(key);
    if (
      !matching || matching.length !== visited ||
      visited > maxSeriesPerMatcher || key.length > 4_096
    ) {return;}
    const ordered: HeadSeries[] = [];
    for (const series of matching) {
      const entry = head.get(labelsFingerprint(series.labels));
      if (!entry) {return;}
      ordered.push(entry);
      if (ordered.length % 1_024 === 0) {state.context.checkTimeout();}
    }
    state.context.checkTimeout(true);
    let cache = this.headMatches.get(head);
    if (!cache || cache.size !== head.size) {
      cache = { size: head.size, byMatcher: new Map() };
      this.headMatches.set(head, cache);
    }
    if (cache.byMatcher.size >= maxCachedMatchers) {
      cache.byMatcher.delete(cache.byMatcher.keys().next().value!);
    }
    cache.byMatcher.set(key, ordered);
  }

  async replayPreparedSampleReservations(
    state: PreparedQueryState,
    preparedSampleUnits: number,
  ): Promise<void> {
    const { context } = state;
    if (context.onPreparedSeries) {
      // Label bytes round up per batch. Use the same boundaries on cache hits.
      let visited = 0;
      for (const series of state.preparedByFingerprint.values()) {
        this.runtime.queryPreparationState.recordPreparedSeries(
          state, series.labels,
        );
        visited += 1;
        if (visited % 4_096 === 0) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
      this.runtime.queryPreparationState.flushPreparedSeries(state);
    }
    if (!context.onSamplePrepared && !context.onPreparedSampleUnits) {
      return;
    }
    if (context.onPreparedSampleUnits) {
      if (preparedSampleUnits > 0) {
        context.onPreparedSampleUnits(preparedSampleUnits);
      }
      context.checkTimeout();
      return;
    }
    let processedSamples = 0;
    for (const series of state.preparedByFingerprint.values()) {
      context.checkTimeout();
      for (const sample of series.samples) {
        this.runtime.queryPreparationState.recordPreparedSample(state, sample);
        processedSamples += 1;
        if (processedSamples % 4_096 === 0) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
    }
    this.runtime.queryPreparationState.flushPreparedSampleReservations(state);
  }

  sameHeadSnapshot(
    left: HeadPreparedQuerySnapshot,
    right: HeadPreparedQuerySnapshot,
  ): boolean {
    return (
      left.walSamples === right.walSamples &&
      left.walSampleCount === right.walSampleCount &&
      left.databaseSampleCount === right.databaseSampleCount &&
      left.minimumValidTimestamp === right.minimumValidTimestamp &&
      left.headSeriesCount === right.headSeriesCount
    );
  }

  isHeadSnapshotCurrent(snapshot: HeadPreparedQuerySnapshot): boolean {
    return (
      !this.runtime.state.agentMode &&
      this.runtime.state.blocks.length === 0 &&
      this.runtime.state.deletions.length === 0 &&
      this.sameHeadSnapshot(snapshot, {
        walSamples: this.runtime.state.walSamples,
        walSampleCount: this.runtime.state.walSamples.length,
        databaseSampleCount: this.runtime.state.sampleCount,
        minimumValidTimestamp: this.runtime.state.minimumValidTimestamp,
        headSeriesCount: this.runtime.state.series.size,
      })
    );
  }

  estimateQueryCost(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): QueryCostEstimate {
    return estimateQueryCostFromSeries(
      selectors,
      context,
      (matchers, range, queryContext) =>
        this.runtime.headRead.querySeries(matchers, range, queryContext),
    );
  }
}
