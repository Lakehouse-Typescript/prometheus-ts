import type { DatabaseQueryPreparationContext } from '../runtime.js';
import { estimateLabelSetBytes } from '../../../storage/query-memory.js';
import { type LabelMatcher } from '../../../model/labels.js';
import { lowerBound } from '../options.js';
import type { Sample } from '../../../model/sample.js';
import type { QueryCostEstimate, QueryExecutionContext, Queryable, QuerySelectorRange, TimeRange } from '../../../storage/interfaces.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { estimateQueryCostFromSeries } from '../query-cost.js';
import type { HeadSampleStore } from '../../head-sample-store.js';
import type { MutableSeries } from '../early.js';
import type { PreparedQueryState } from './query-preparation-state.js';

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
  processedSamples: number;
  processedSeries: number;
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

export class DatabaseQueryPreparationService {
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
      state.processedSamples = cached.processedSamples;
      state.processedSeries = cached.processedSeries;
      await this.replayPreparedSampleReservations(state);
      context.checkTimeout(true);
      return this.runtime.queryPreparationOutput.createPreparedQueryable(state);
    }
    this.cachedHeadPreparedQuery = undefined;
    await this.runtime.queryPreparationState.prepareHeadSamples(state);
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
      this.cachedHeadPreparedQuery = {
        selectorKey,
        ...snapshot,
        preparedByFingerprint: state.preparedByFingerprint,
        preparedSeriesByMatcherKey: state.preparedSeriesByMatcherKey,
        preparedSeriesAreLabelOrdered: state.preparedSeriesAreLabelOrdered,
        processedSamples: state.processedSamples,
        processedSeries: state.processedSeries,
      };
    }
    return this.runtime.queryPreparationOutput.createPreparedQueryable(state);
  }

  async replayPreparedSampleReservations(
    state: PreparedQueryState,
  ): Promise<void> {
    const { context } = state;
    if (state.preparedByFingerprint.size > 0) {
      let bytes = 0;
      for (const series of state.preparedByFingerprint.values()) {
        bytes += estimateLabelSetBytes(series.labels);
      }
      context.onPreparedSeries?.(state.preparedByFingerprint.size, bytes);
    }
    if (!context.onSamplePrepared && !context.onPreparedSampleUnits) {
      return;
    }
    if (context.onPreparedSampleUnits) {
      if (state.processedSamples > 0) {
        context.onPreparedSampleUnits(state.processedSamples);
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
