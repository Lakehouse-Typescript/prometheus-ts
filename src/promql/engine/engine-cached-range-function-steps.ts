import type {
  PromQLCachedRangeFunctionStepsContext,
} from './engine-runtime.js';
import type {
  PromQLVector,
  PromQLVectorSample,
  SelectorExpression,
} from '../ast.js';
import {
  isNativeHistogramSample,
  type FloatSample,
  type Sample,
} from '../../model/sample.js';
import {
  type PromQLQueryContext,
  type CachedRangeSelectorSeries,
  type CachedSimpleRangeFunctionName,
  type CachedSimpleRangeAggregatePlan,
} from './engine-query-cost.js';
import {
  incrementCompensatedSum,
  incrementCompensatedMean,
  compensatedMeanValue,
  type CompensatedSum,
  type CompensatedMean,
} from './engine-statistics.js';
import { withDropMetricNameMarker } from './engine-query-context.js';
import { removeMetricName, vector } from './engine-label-matching.js';
import {
  advanceCachedSimpleRangeSeries,
  cachedRollingAverageValue,
  cachedRollingSumValue,
  cachedSimpleAggregateVector,
  cachedSimpleRangeAggregateWindowState,
  cachedSmallSimpleRangeValue,
  resetCachedSimpleRangeAggregate,
  updateCachedSimpleRangeAggregate,
} from './engine-cached-range-series.js';

export class PromQLCachedRangeFunctionStepsService {
  constructor(
    private readonly runtime: PromQLCachedRangeFunctionStepsContext,
  ) {}

  cachedSimpleRangeFastValue(
    name: CachedSimpleRangeFunctionName,
    series: CachedRangeSelectorSeries,
    sampleCount: number,
    context: PromQLQueryContext,
  ): number | undefined {
    if (name === 'min_over_time' || name === 'max_over_time') {
      return this.runtime.cachedRegressionRange.cachedRollingExtremeValue(
        name,
        series,
        context,
      );
    }
    if (name === 'count_over_time') {
      return sampleCount;
    }
    if (name === 'present_over_time') {
      return 1;
    }
    if (name === 'sum_over_time' && sampleCount > 1) {
      const rolling = cachedRollingSumValue(series);
      if (rolling !== undefined) {
        return rolling;
      }
    } else if (name === 'avg_over_time' && sampleCount > 1) {
      const rolling = cachedRollingAverageValue(series, sampleCount);
      if (rolling !== undefined) {
        return rolling;
      }
      if (sampleCount <= 32) {
        return cachedSmallSimpleRangeValue(
          name,
          series.samples,
          series.startIndex,
          series.endIndex,
        );
      }
    } else if (
      (name === 'sum_over_time' || name === 'avg_over_time') &&
      sampleCount <= 32
    ) {
      return cachedSmallSimpleRangeValue(
        name,
        series.samples,
        series.startIndex,
        series.endIndex,
      );
    }
    return undefined;
  }

  *evaluateCachedSimpleRangeFunctionSteps(
    name: CachedSimpleRangeFunctionName,
    selector: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
    aggregate?: CachedSimpleRangeAggregatePlan,
  ): Generator<'checkpoint', PromQLVector | undefined> {
    const cached = context.rangeEvaluation?.rangeSelectors?.get(selector);
    if (!cached) {
      return undefined;
    }
    if (
      cached.containsHistograms &&
      name !== 'count_over_time' &&
      name !== 'present_over_time'
    ) {
      return undefined;
    }
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(
      selector,
      timestamp,
      context,
    );
    if (!bounds || selector.rangeModifier !== undefined) {
      return undefined;
    }
    const aggregateWindowState = aggregate
      ? cachedSimpleRangeAggregateWindowState(aggregate, cached.series)
      : undefined;
    const cachedAggregate =
      this.runtime.cachedRangeAggregate.cachedAggregateVectorForWindow(
        aggregate,
        aggregateWindowState,
        bounds.rangeStart,
        bounds.rangeEnd,
        timestamp,
        context,
      );
    if (cachedAggregate) {
      return cachedAggregate;
    }
    if (aggregate && aggregateWindowState && aggregate.aligned) {
      const alignedResult =
        this.runtime.cachedRangeAggregate
          .evaluateAlignedCachedSimpleRangeAggregate(
          name,
          aggregate,
          bounds.rangeStart,
          bounds.rangeEnd,
          timestamp,
          context,
          aggregateWindowState,
        );
      if (alignedResult !== undefined) {
        return alignedResult;
      }
    }
    return yield* this.evaluateCachedSimpleRangeSeriesSteps(
      name,
      cached.series,
      bounds.rangeStart,
      bounds.rangeEnd,
      timestamp,
      context,
      aggregate,
      aggregateWindowState,
    );
  }

  *evaluateCachedSimpleRangeSeriesSteps(
    name: CachedSimpleRangeFunctionName,
    seriesList: readonly CachedRangeSelectorSeries[],
    rangeStart: number,
    rangeEnd: number,
    timestamp: number,
    context: PromQLQueryContext,
    aggregate?: CachedSimpleRangeAggregatePlan,
    aggregateWindowState?: ReturnType<
      typeof cachedSimpleRangeAggregateWindowState
    >,
  ): Generator<'checkpoint', PromQLVector | undefined> {
    const result: PromQLVectorSample[] = [];
    const activeGroupIndexes: number[] = [];
    if (aggregate) {
      resetCachedSimpleRangeAggregate(aggregate);
    }
    let totalSamplesRead = 0;
    for (
      let seriesIndex = 0;
      seriesIndex < seriesList.length;
      seriesIndex += 1
    ) {
      if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
        context.checkTimeout();
      }
      if (seriesIndex > 0 && seriesIndex % 8_192 === 0) {
        yield 'checkpoint';
      }
      const series = seriesList[seriesIndex]!;
      const sampleCount = advanceCachedSimpleRangeSeries(
        series,
        rangeStart,
        rangeEnd,
      );
      totalSamplesRead += sampleCount;
      if (sampleCount === 0) {
        continue;
      }
      let value = this.cachedSimpleRangeFastValue(
        name,
        series,
        sampleCount,
        context,
      );
      if (value === undefined) {
        value = yield* this.cachedSimpleRangeValueSteps(
          name,
          series.samples,
          series.startIndex,
          series.endIndex,
          context,
        );
      }
      if (value === undefined) {
        return undefined;
      }

      if (aggregate) {
        updateCachedSimpleRangeAggregate(
          aggregate,
          seriesIndex,
          value,
          activeGroupIndexes,
          this.runtime.state.enableDelayedNameRemoval,
        );
      } else {
        result.push(
          withDropMetricNameMarker(
            {
              labels: this.runtime.state.enableDelayedNameRemoval
                ? series.labels
                : removeMetricName(
                    series.labels,
                    this.runtime.state.enableTypeAndUnitLabels,
                  ),
              timestamp,
              value,
            },
            this.runtime.state.enableDelayedNameRemoval,
          ),
        );
      }
    }
    this.runtime.subqueries.consumeSamples(context, totalSamplesRead);
    context.checkTimeout(true);
    if (aggregate) {
      if (aggregateWindowState) {
        aggregateWindowState.lastRangeStart = rangeStart;
        aggregateWindowState.lastRangeEnd = rangeEnd;
        aggregateWindowState.lastSamplesRead = totalSamplesRead;
        aggregateWindowState.activeGroupIndexes = activeGroupIndexes;
      }
      return cachedSimpleAggregateVector(
        aggregate,
        activeGroupIndexes,
        timestamp,
      );
    }
    return vector(result);
  }

  *cachedSimpleRangeValueSteps(
    name: CachedSimpleRangeFunctionName,
    samples: readonly Sample[],
    startIndex: number,
    endIndex: number,
    context: PromQLQueryContext,
  ): Generator<'checkpoint', number | undefined> {
    const count = endIndex - startIndex;
    if (name === 'count_over_time') {
      return count;
    }
    if (name === 'present_over_time') {
      return 1;
    }
    if (name === 'sum_over_time') {
      return yield* this.cachedSumOverTimeSteps(
        samples,
        startIndex,
        endIndex,
        context,
      );
    }
    if (name === 'avg_over_time') {
      return yield* this.cachedAvgOverTimeSteps(
        samples,
        startIndex,
        endIndex,
        context,
      );
    }
    if (name === 'min_over_time' || name === 'max_over_time') {
      return yield* this.cachedExtremeOverTimeSteps(
        name,
        samples,
        startIndex,
        endIndex,
        context,
      );
    }
    return yield* this.cachedTimestampExtremeSteps(
      name,
      samples,
      startIndex,
      endIndex,
      context,
    );
  }

  *cachedSumOverTimeSteps(
    samples: readonly Sample[],
    startIndex: number,
    endIndex: number,
    context: PromQLQueryContext,
  ): Generator<'checkpoint', number | undefined> {
    const sum: CompensatedSum = { value: 0, correction: 0 };
    for (let index = startIndex; index < endIndex; index += 1) {
      if (index > startIndex && (index - startIndex) % 8_192 === 0) {
        yield 'checkpoint';
        context.checkTimeout();
      }
      const sample = samples[index]!;
      if (isNativeHistogramSample(sample)) {
        return undefined;
      }
      incrementCompensatedSum(sum, sample.value);
    }
    return sum.value === Infinity || sum.value === -Infinity
      ? sum.value
      : sum.value + sum.correction;
  }

  *cachedAvgOverTimeSteps(
    samples: readonly Sample[],
    startIndex: number,
    endIndex: number,
    context: PromQLQueryContext,
  ): Generator<'checkpoint', number | undefined> {
    let mean: CompensatedMean | undefined;
    for (let index = startIndex; index < endIndex; index += 1) {
      if (index > startIndex && (index - startIndex) % 8_192 === 0) {
        yield 'checkpoint';
        context.checkTimeout();
      }
      const sample = samples[index]!;
      if (isNativeHistogramSample(sample)) {
        return undefined;
      }
      if (mean === undefined) {
        mean = { value: sample.value, correction: 0, incrementalMean: false };
      } else {
        incrementCompensatedMean(mean, sample.value, index - startIndex + 1);
      }
    }
    return compensatedMeanValue(mean!, endIndex - startIndex);
  }

  *cachedExtremeOverTimeSteps(
    name: 'min_over_time' | 'max_over_time',
    samples: readonly Sample[],
    startIndex: number,
    endIndex: number,
    context: PromQLQueryContext,
  ): Generator<'checkpoint', number | undefined> {
    let extreme = Number.NaN;
    for (let index = startIndex; index < endIndex; index += 1) {
      if (index > startIndex && (index - startIndex) % 8_192 === 0) {
        yield 'checkpoint';
        context.checkTimeout();
      }
      const sample = samples[index]!;
      if (isNativeHistogramSample(sample)) {
        return undefined;
      }
      if (!Number.isNaN(sample.value)) {
        if (Number.isNaN(extreme)) {
          extreme = sample.value;
        } else if (name === 'min_over_time') {
          extreme = Math.min(extreme, sample.value);
        } else {
          extreme = Math.max(extreme, sample.value);
        }
      }
    }
    return extreme;
  }

  *cachedTimestampExtremeSteps(
    name: 'ts_of_min_over_time' | 'ts_of_max_over_time',
    samples: readonly Sample[],
    startIndex: number,
    endIndex: number,
    context: PromQLQueryContext,
  ): Generator<'checkpoint', number | undefined> {
    let selected: FloatSample | undefined;
    for (let index = startIndex; index < endIndex; index += 1) {
      if (index > startIndex && (index - startIndex) % 8_192 === 0) {
        yield 'checkpoint';
        context.checkTimeout();
      }
      const sample = samples[index]!;
      if (isNativeHistogramSample(sample)) {
        return undefined;
      }
      if (selected === undefined) {
        selected = sample;
        continue;
      }
      const isBetter =
        name === 'ts_of_max_over_time'
          ? sample.value >= selected.value || Number.isNaN(selected.value)
          : sample.value <= selected.value || Number.isNaN(selected.value);
      if (isBetter) {
        selected = sample;
      }
    }
    return selected!.timestamp / 1_000;
  }
}
