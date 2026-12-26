import type { DatabaseQueryPreparationCacheContext } from '../runtime.js';
import type { PreparedQueryState } from './query-preparation-state.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareLabelSets, matchesLabels, type LabelMatcher } from '../../../model/labels.js';
import type { Sample, TimeSeries } from '../../../model/sample.js';
import type { QueryExecutionContext, TimeRange } from '../../../storage/interfaces.js';
import type { MutableSeries } from '../early.js';
import { lowerBound } from '../options.js';
import { sortCooperatively } from '../../../util/sort.js';

export class DatabaseQueryPreparationCacheService {
  constructor(private readonly runtime: DatabaseQueryPreparationCacheContext) {}
  matcherKey(matchers: readonly LabelMatcher[]): string {
    return JSON.stringify(matchers.map(({ name, operator, value }) => [name, operator, value]));
  }

  matchingPreparedSeries(
    state: PreparedQueryState,
    matchers: readonly LabelMatcher[],
    context?: QueryExecutionContext,
  ): readonly MutableSeries[] {
    const key = this.matcherKey(matchers);
    const cached = state.preparedSeriesByMatcherKey.get(key);
    if (cached) {return cached;}
    const matching: MutableSeries[] = [];
    const candidates = state.singleBlockSeries ??
      state.preparedByFingerprint.values();
    for (const series of candidates) {
      context?.checkTimeout();
      if (matchesLabels(series.labels, matchers)) {matching.push(series);}
    }
    if (!state.preparedSeriesAreLabelOrdered) {matching.sort((left, right) => comparePreparedLabels(left, right));}
    const result = Object.freeze(matching);
    state.preparedSeriesByMatcherKey.set(key, result);
    return result;
  }

  async matchingPreparedSeriesAsync(
    state: PreparedQueryState,
    matchers: readonly LabelMatcher[],
    context: QueryExecutionContext,
  ): Promise<readonly MutableSeries[]> {
    const key = this.matcherKey(matchers);
    const cached = state.preparedSeriesByMatcherKey.get(key);
    if (cached) {return cached;}
    const matching: MutableSeries[] = [];
    let scanned = 0;
    const candidates = state.singleBlockSeries ??
      state.preparedByFingerprint.values();
    for (const series of candidates) {
      context.checkTimeout();
      if (matchesLabels(series.labels, matchers)) {matching.push(series);}
      scanned += 1;
      if (scanned % 4_096 === 0) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    if (!state.preparedSeriesAreLabelOrdered) {
      await sortCooperatively(matching, (left, right) => comparePreparedLabels(left, right), context.checkTimeout);
    }
    context.checkTimeout(true);
    const result = Object.freeze(matching);
    state.preparedSeriesByMatcherKey.set(key, result);
    return result;
  }

  queryPreparedSeries(
    state: PreparedQueryState,
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
    includeStale = true,
  ): MutableSeries[] {
    this.runtime.storageState.validateRange(range);
    const result: MutableSeries[] = [];
    for (const series of this.matchingPreparedSeries(state, matchers, context)) {
      const first = lowerBound(series.samples, range.start);
      const lastSample = series.samples.at(-1);
      if (first === 0 && lastSample && lastSample.timestamp <= range.end
        && (includeStale || !series.samples.some((sample) => sample.stale))) {
        result.push(series);
        continue;
      }
      const samples: Sample[] = [];
      for (let index = first; index < series.samples.length; index += 1) {
        context?.checkTimeout();
        const sample = series.samples[index]!;
        if (sample.timestamp > range.end) {break;}
        if (includeStale || !sample.stale) {samples.push(sample);}
      }
      if (samples.length > 0) {result.push({ labels: series.labels, samples });}
    }
    return result;
  }

  instantPositionAtOrBefore(
    state: PreparedQueryState,
    series: MutableSeries,
    timestamp: number,
  ): number {
    const samples = series.samples;
    if (samples.length === 1) {return samples[0]!.timestamp <= timestamp ? 0 : -1;}
    const cached = state.instantSampleCursors.get(series);
    if (cached !== undefined && timestamp >= cached.timestamp) {
      let index = cached.index;
      let advanced = 0;
      while (index + 1 < samples.length && samples[index + 1]!.timestamp <= timestamp && advanced < 64) {
        index += 1;
        advanced += 1;
      }
      if (index + 1 >= samples.length || samples[index + 1]!.timestamp > timestamp) {
        state.instantSampleCursors.set(series, { timestamp, index });
        return index;
      }
    }
    const insertion = lowerBound(samples, timestamp);
    const index = samples[insertion]?.timestamp === timestamp ? insertion : insertion - 1;
    state.instantSampleCursors.set(series, { timestamp, index });
    return index;
  }

  createPreparedRangeSeries(
    state: PreparedQueryState,
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
    includeStale = false,
  ): readonly TimeSeries[] {
    return Object.freeze(this.queryPreparedSeries(
      state, matchers, range, context, includeStale,
    )
      .map((series) => Object.freeze({ labels: series.labels, samples: Object.freeze(series.samples) })));
  }
}

function comparePreparedLabels(left: MutableSeries, right: MutableSeries): number {
  return compareLabelSets(left.labels, right.labels);
}
