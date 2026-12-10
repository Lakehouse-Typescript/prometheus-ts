import type { DatabaseCardinalityStatsContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isNativeHistogramSample, type Sample } from '../../../model/sample.js';
import type { QueryExecutionContext } from '../../../storage/interfaces.js';
import {
  type DatabaseTsdbStatus,
  tsdbStatusDefaultLimit,
  tsdbStatusMaximumLimit,
  limitTsdbStatus,
  rankTsdbStatistics,
  rankTsdbStatisticsAsync,
  tsdbStatusCacheTtlMs,
} from '../options.js';
import { PROMETHEUS_MAX_CHUNK_SAMPLES } from '../../prometheus-block.js';
import type { HeadSeries } from '../early.js';

type CardinalityState = {
  minTime: number | undefined;
  maxTime: number | undefined;
  metricNameCounts: Map<string, number>;
  labelValues: Map<string, Set<string>>;
  labelPairCounts: Map<string, number>;
  labelPairNames: Map<string, string>;
  numLabelPairs: number;
  chunkCount: number;
  processed: number;
};

export class DatabaseCardinalityStatsService {
  constructor(private readonly runtime: DatabaseCardinalityStatsContext) {}
  cardinalityStats(limit = tsdbStatusDefaultLimit): DatabaseTsdbStatus {
    this.validateStatusLimit(limit);
    const now = Date.now();
    const cached = this.runtime.state.cachedTsdbStatus;
    if (cached && now < cached.expiresAt) {return limitTsdbStatus(cached.status, limit);}
    const state = createCardinalityState();
    for (const series of this.runtime.state.series.values()) {this.recordCardinalitySeries(state, series);}
    const status = this.createCardinalityStatus(state, this.runtime.state.series.size);
    this.runtime.state.cachedTsdbStatus = Object.freeze({ expiresAt: now + tsdbStatusCacheTtlMs, status });
    return limitTsdbStatus(status, limit);
  }

  async cardinalityStatsAsync(
    limit = tsdbStatusDefaultLimit,
    context?: QueryExecutionContext,
  ): Promise<DatabaseTsdbStatus> {
    context?.checkTimeout();
    this.validateStatusLimit(limit);
    const now = Date.now();
    const cached = this.runtime.state.cachedTsdbStatus;
    if (cached && now < cached.expiresAt) {return limitTsdbStatus(cached.status, limit);}
    const revision = this.runtime.state.tsdbStatusRevision;
    const series = [...this.runtime.state.series.values()];
    context?.checkTimeout();
    const state = createCardinalityState();
    for (const item of series) {
      context?.checkTimeout();
      await this.recordCardinalitySeriesAsync(state, item, context);
    }
    const memoryBytes = await this.collectLabelMemoryBytes(state, context);
    const status = await this.rankCardinalityStatus(state, memoryBytes, series.length, context);
    context?.checkTimeout(true);
    if (revision === this.runtime.state.tsdbStatusRevision) {
      this.runtime.state.cachedTsdbStatus = Object.freeze({ expiresAt: Date.now() + tsdbStatusCacheTtlMs, status });
    }
    return limitTsdbStatus(status, limit);
  }

  validateStatusLimit(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > tsdbStatusMaximumLimit) {
      throw new RangeError(`TSDB status limit must be between 0 and ${tsdbStatusMaximumLimit}`);
    }
  }

  recordCardinalitySeries(state: CardinalityState, series: HeadSeries): void {
    const sampleCount = this.runtime.headState.headSeriesSampleCount(series);
    let floatChunkSamples = 0;
    for (let index = 0; index < sampleCount; index += 1) {
      const sample = this.runtime.headState.headSeriesSampleAt(series, index)!;
      this.recordCardinalitySample(state, sample);
      floatChunkSamples = this.nextFloatChunkCount(state, sample, floatChunkSamples);
    }
    if (floatChunkSamples > 0) {state.chunkCount += 1;}
    this.recordCardinalityLabels(state, series.labels);
  }

  async recordCardinalitySeriesAsync(
    state: CardinalityState,
    series: HeadSeries,
    context: QueryExecutionContext | undefined,
  ): Promise<void> {
    const sampleCount = this.runtime.headState.headSeriesSampleCount(series);
    let floatChunkSamples = 0;
    for (let index = 0; index < sampleCount; index += 1) {
      const sample = this.runtime.headState.headSeriesSampleAt(series, index)!;
      this.recordCardinalitySample(state, sample);
      floatChunkSamples = this.nextFloatChunkCount(state, sample, floatChunkSamples);
      await this.advanceCardinalityWork(state, context);
    }
    if (floatChunkSamples > 0) {state.chunkCount += 1;}
    await this.recordCardinalityLabelsAsync(state, series.labels, context);
  }

  recordCardinalitySample(state: CardinalityState, sample: Sample): void {
    if (state.minTime === undefined || sample.timestamp < state.minTime) {state.minTime = sample.timestamp;}
    if (state.maxTime === undefined || sample.timestamp > state.maxTime) {state.maxTime = sample.timestamp;}
  }

  nextFloatChunkCount(state: CardinalityState, sample: Sample, floatChunkSamples: number): number {
    if (isNativeHistogramSample(sample)) {
      if (floatChunkSamples > 0) {state.chunkCount += 1;}
      state.chunkCount += 1;
      return 0;
    }
    const next = floatChunkSamples + 1;
    if (next === PROMETHEUS_MAX_CHUNK_SAMPLES) {
      state.chunkCount += 1;
      return 0;
    }
    return next;
  }

  recordCardinalityLabels(state: CardinalityState, labels: readonly Readonly<{ name: string; value: string }>[]): void {
    const metricName = labels.find((label) => label.name === '__name__')?.value;
    if (metricName !== undefined) {state.metricNameCounts.set(metricName, (state.metricNameCounts.get(metricName) ?? 0) + 1);}
    for (const label of labels) {this.recordCardinalityLabel(state, label.name, label.value);}
  }

  async recordCardinalityLabelsAsync(
    state: CardinalityState,
    labels: readonly Readonly<{ name: string; value: string }>[],
    context: QueryExecutionContext | undefined,
  ): Promise<void> {
    const metricName = labels.find((label) => label.name === '__name__')?.value;
    if (metricName !== undefined) {state.metricNameCounts.set(metricName, (state.metricNameCounts.get(metricName) ?? 0) + 1);}
    for (const label of labels) {
      this.recordCardinalityLabel(state, label.name, label.value);
      await this.advanceCardinalityWork(state, context);
    }
  }

  recordCardinalityLabel(state: CardinalityState, name: string, value: string): void {
    const values = state.labelValues.get(name) ?? new Set<string>();
    if (!values.has(value)) {
      values.add(value);
      state.numLabelPairs += 1;
    }
    state.labelValues.set(name, values);
    const pairKey = JSON.stringify([name, value]);
    state.labelPairNames.set(pairKey, `${name}=${value}`);
    state.labelPairCounts.set(pairKey, (state.labelPairCounts.get(pairKey) ?? 0) + 1);
  }

  async advanceCardinalityWork(
    state: CardinalityState,
    context: QueryExecutionContext | undefined,
    increment = 1,
  ): Promise<void> {
    state.processed += increment;
    if (state.processed % 4_096 !== 0) {return;}
    context?.checkTimeout();
    await yieldToEventLoop();
    context?.checkTimeout();
  }

  async collectLabelMemoryBytes(
    state: CardinalityState,
    context: QueryExecutionContext | undefined,
  ): Promise<Map<string, number>> {
    const bytesByName = new Map<string, number>();
    for (const [name, values] of state.labelValues) {
      let bytes = 0;
      for (const value of values) {
        bytes += Buffer.byteLength(value, 'utf8');
        await this.advanceCardinalityWork(state, context);
      }
      bytesByName.set(name, bytes);
    }
    return bytesByName;
  }

  createCardinalityStatus(state: CardinalityState, seriesCount: number): DatabaseTsdbStatus {
    return Object.freeze({
      headStats: Object.freeze({
        numSeries: seriesCount,
        numLabelPairs: state.numLabelPairs,
        chunkCount: state.chunkCount,
        minTime: state.minTime ?? 0,
        maxTime: state.maxTime ?? 0,
      }),
      seriesCountByMetricName: rankTsdbStatistics(state.metricNameCounts),
      labelValueCountByLabelName: rankTsdbStatistics(new Map(
        [...state.labelValues].map(([name, values]) => [name, values.size]),
      )),
      memoryInBytesByLabelName: rankTsdbStatistics(this.labelMemoryBytes(state)),
      seriesCountByLabelValuePair: rankTsdbStatistics(state.labelPairCounts, state.labelPairNames),
    });
  }

  labelMemoryBytes(state: CardinalityState): Map<string, number> {
    const result = new Map<string, number>();
    for (const [name, values] of state.labelValues) {
      let bytes = 0;
      for (const value of values) {bytes += Buffer.byteLength(value, 'utf8');}
      result.set(name, bytes);
    }
    return result;
  }

  async rankCardinalityStatus(
    state: CardinalityState,
    memoryBytes: Map<string, number>,
    seriesCount: number,
    context: QueryExecutionContext | undefined,
  ): Promise<DatabaseTsdbStatus> {
    return Object.freeze({
      headStats: Object.freeze({
        numSeries: seriesCount,
        numLabelPairs: state.numLabelPairs,
        chunkCount: state.chunkCount,
        minTime: state.minTime ?? 0,
        maxTime: state.maxTime ?? 0,
      }),
      seriesCountByMetricName: await rankTsdbStatisticsAsync(state.metricNameCounts, undefined, context),
      labelValueCountByLabelName: await rankTsdbStatisticsAsync(new Map(
        [...state.labelValues].map(([name, values]) => [name, values.size]),
      ), undefined, context),
      memoryInBytesByLabelName: await rankTsdbStatisticsAsync(memoryBytes, undefined, context),
      seriesCountByLabelValuePair: await rankTsdbStatisticsAsync(state.labelPairCounts, state.labelPairNames, context),
    });
  }
}

function createCardinalityState(): CardinalityState {
  return {
    minTime: undefined,
    maxTime: undefined,
    metricNameCounts: new Map(),
    labelValues: new Map(),
    labelPairCounts: new Map(),
    labelPairNames: new Map(),
    numLabelPairs: 0,
    chunkCount: 0,
    processed: 0,
  };
}
