import type { Expression } from '../ast.js';
import type { Queryable } from '../../storage/interfaces.js';
import type { Sample, TimeSeries } from '../../model/sample.js';
import { compareLabelSets } from '../../model/labels.js';
import { sortCooperatively } from '../../util/sort.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  promQLExecutionError,
  type PromQLQueryCostTracker,
  type PromQLQueryEvaluationOptions,
} from './engine-query-context.js';
import {
  type PromQLRangeResult,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import { resolveExpressionDurations } from './engine-duration-hash.js';
import type { RangeSeriesMap } from './engine-range-storage-common.js';
import { PromQLRangeOutputService } from './engine-range-output-service.js';
import { annotateRangeSortCalls } from './engine-range-annotations.js';
import {
  withHistogramStatsSelectors,
} from './engine-histogram-stats-selectors.js';

function validateRangeBounds(start: number, end: number, step: number): void {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end
  ) {
    throw new RangeError(
      'Range query requires safe timestamps with start <= end',
    );
  }
  if (!Number.isSafeInteger(step) || step <= 0) {
    throw new RangeError(
      'Range query step must be a positive millisecond integer',
    );
  }
  const stepCount = Math.floor((end - start) / step);
  if (stepCount > 11_000) {
    throw new RangeError('Range query exceeds the 11000 step limit');
  }
}

export class PromQLRangeEvaluationService extends PromQLRangeOutputService {
  collectRangeOutputSeries(
    series: RangeSeriesMap,
    context: PromQLQueryContext,
  ): TimeSeries[] {
    const outputSeries: TimeSeries[] = [];
    for (const item of series.values()) {
      context.checkTimeout();
      outputSeries.push({ labels: item.labels, samples: item.samples });
    }
    outputSeries.sort((left, right) =>
      compareLabelSets(left.labels, right.labels));
    return outputSeries;
  }

  async collectRangeOutputSeriesCooperatively(
    series: RangeSeriesMap,
    context: PromQLQueryContext,
  ): Promise<TimeSeries[]> {
    const outputSeries: TimeSeries[] = [];
    let seriesIndex = 0;
    for (const item of series.values()) {
      if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
        await yieldToEventLoop();
      }
      seriesIndex += 1;
      context.checkTimeout();
      outputSeries.push({ labels: item.labels, samples: item.samples });
    }
    await sortCooperatively(outputSeries,
      (left, right) => compareLabelSets(left.labels, right.labels),
      () => context.checkTimeout(true));
    return outputSeries;
  }

  finishRangeEvaluation(
    succeeded: boolean,
    context: PromQLQueryContext,
    tracker: PromQLQueryCostTracker | undefined,
    options: PromQLQueryEvaluationOptions,
  ): void {
    this.runtime.subqueries.releaseSubquerySamples(context);
    tracker?.setPeakSamples(context.budget.peakSamples);
    if (!tracker) {
      return;
    }
    const cost = tracker.snapshot();
    if (this.runtime.state.enableQueryCost) {
      this.runtime.options.recordQueryCost(cost);
    }
    if (this.runtime.state.enablePerStepStats || options.includeQueryStats) {
      const stats = tracker.statisticsSnapshot();
      if (this.runtime.state.enablePerStepStats) {
        this.runtime.options.recordQuerySamples(
          stats.totalQueryableSamples,
          stats.samplesRead,
        );
      }
      if (succeeded && options.includeQueryStats) {
        options.onQueryStats?.(stats);
      }
    }
    if (succeeded) {
      options.onCost?.(cost);
    }
  }

  evaluateRangeWithStorage(
    query: string | Expression,
    start: number,
    end: number,
    step: number,
    options: PromQLQueryEvaluationOptions,
    storage: Queryable,
    timeoutReason?: 'timeout' | 'max_duration',
  ): PromQLRangeResult {
    validateRangeBounds(start, end, step);
    const resolved = this.runtime.options.resolveEvaluationOptions(options);
    const { context: baseContext, tracker } =
      this.rangeCacheSetup.createRangeEvaluationState(
        start,
        end,
        step,
        options,
        storage,
        resolved,
        timeoutReason,
      );
    baseContext.checkTimeout(true);
    const parsedExpression = this.runtime.queryCost.parseQuery(query);
    const expression = resolveExpressionDurations(parsedExpression, {
      start,
      end,
      step,
      enableExperimentalFunctions:
        this.runtime.state.enableExperimentalFunctions,
    });
    const context = withHistogramStatsSelectors(baseContext, expression);
    context.checkTimeout(true);
    const series: RangeSeriesMap = new Map();
    let succeeded = false;
    try {
      annotateRangeSortCalls(expression, context);
      this.rangeCacheSetup.prepareRangeCaches(
        expression,
        start,
        end,
        step,
        context,
        storage,
        tracker,
      );
      this.appendRangeSteps(
        expression,
        start,
        end,
        step,
        context,
        tracker,
        series,
      );
      context.checkTimeout(true);
      const outputSeries = this.collectRangeOutputSeries(series, context);
      context.checkTimeout(true);
      const result = {
        start,
        end,
        step,
        series: outputSeries,
      };
      succeeded = true;
      return result;
    } catch (error) {
      throw promQLExecutionError(error);
    } finally {
      this.finishRangeEvaluation(succeeded, context, tracker, options);
    }
  }

  async evaluateRangeWithStorageAsync(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    options: PromQLQueryEvaluationOptions,
    storage: Queryable,
    reserveRangeResultSample: (sample: Sample) => void,
    reserveRangeResultUnits: (units: number) => void,
    timeoutReason?: 'timeout' | 'max_duration',
  ): Promise<PromQLRangeResult> {
    validateRangeBounds(start, end, step);
    const resolved = this.runtime.options.resolveEvaluationOptions(options);
    const { context: baseContext, tracker } =
      this.rangeCacheSetup.createRangeEvaluationState(
        start,
        end,
        step,
        options,
        storage,
        resolved,
        timeoutReason,
      );
    const context = withHistogramStatsSelectors(baseContext, expression);
    context.checkTimeout(true);
    const series: RangeSeriesMap = new Map();
    let succeeded = false;
    try {
      annotateRangeSortCalls(expression, context);
      await this.rangeCacheSetup.prepareRangeCachesCooperatively(
        expression,
        start,
        end,
        step,
        context,
        storage,
        tracker,
      );
      await this.appendRangeStepsCooperatively(
        expression,
        start,
        end,
        step,
        context,
        tracker,
        series,
        reserveRangeResultSample,
        reserveRangeResultUnits,
      );
      context.checkTimeout(true);
      const outputSeries = await this.collectRangeOutputSeriesCooperatively(
        series,
        context,
      );
      context.checkTimeout(true);
      const result = { start, end, step, series: outputSeries };
      succeeded = true;
      return result;
    } catch (error) {
      throw promQLExecutionError(error);
    } finally {
      this.finishRangeEvaluation(succeeded, context, tracker, options);
    }
  }
}
