import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { Expression, PromQLValue, PromQLVectorSample } from '../ast.js';
import type { Label } from '../../model/index.js';
import { sampleReadUnits, type Sample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  hasDropMetricNameMarker,
  type PromQLQueryCostTracker,
} from './engine-query-context.js';
import type { PromQLQueryContext } from './engine-query-cost.js';
import { sampleRangeAtTimestamp } from './engine-histogram-interpolation.js';
import {
  appendRangeSample,
  appendScalarSample,
  type RangeSeriesMap,
} from './engine-range-storage-common.js';
import { PromQLRangeCacheSetupService } from './engine-range-cache-setup.js';
import {
  PromQLCachedRateRangeFastPathService,
} from './engine-range-cached-rate-fast-path.js';
import {
  PromQLSimpleRangeFastPathService,
} from './engine-range-simple-fast-path.js';
import {
  PromQLQuantileRangeFastPathService,
} from './engine-range-quantile-fast-path.js';
import {
  PromQLRangeLabelFastPathService,
} from './engine-range-selector-label-binary-fast-path.js';
import {
  PromQLRangeSelectorBinaryFastPathService,
} from './engine-range-selector-binary-fast-path.js';
import {
  PromQLRangeSelectorAggregateFastPathService,
} from './engine-range-selector-aggregate-fast-path.js';
import {
  PromQLSelectorRangeFastPathService,
} from './engine-range-selector-fast-path.js';

export class PromQLRangeOutputService {
  protected readonly rangeCacheSetup: PromQLRangeCacheSetupService;
  private readonly cachedRateFastPath: PromQLCachedRateRangeFastPathService;
  private readonly simpleRangeFastPath: PromQLSimpleRangeFastPathService;
  private readonly quantileRangeFastPath: PromQLQuantileRangeFastPathService;
  private readonly labelFastPath: PromQLRangeLabelFastPathService;
  private readonly binaryFastPath: PromQLRangeSelectorBinaryFastPathService;
  private readonly selectorAggregateFastPath:
    PromQLRangeSelectorAggregateFastPathService;
  private readonly selectorRangeFastPath: PromQLSelectorRangeFastPathService;

  constructor(protected readonly runtime: PromQLRangeEvaluationContext) {
    this.rangeCacheSetup = new PromQLRangeCacheSetupService(runtime);
    this.cachedRateFastPath = new PromQLCachedRateRangeFastPathService(runtime);
    this.simpleRangeFastPath = new PromQLSimpleRangeFastPathService(runtime);
    this.quantileRangeFastPath = new PromQLQuantileRangeFastPathService(
      runtime,
    );
    this.labelFastPath = new PromQLRangeLabelFastPathService(runtime);
    this.binaryFastPath = new PromQLRangeSelectorBinaryFastPathService(runtime);
    this.selectorAggregateFastPath =
      new PromQLRangeSelectorAggregateFastPathService(
        runtime,
        (value, timestamp, context, series, reserveRangeResultSample) =>
          this.appendRangeValueCooperatively(
            value,
            timestamp,
            context,
            series,
            reserveRangeResultSample,
          ),
      );
    this.selectorRangeFastPath = new PromQLSelectorRangeFastPathService(
      runtime,
    );
  }

  appendRangeValue(
    value: PromQLValue,
    timestamp: number,
    checkTimeout: () => void,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
  ): void {
    if (value.kind === 'vector') {
      for (const sample of value.samples) {
        checkTimeout();
        this.runtime.subqueries.reserveResultSamples(
          context,
          sampleReadUnits(sample),
        );
        appendRangeSample(
          sample,
          timestamp,
          false,
          this.runtime.state.enableTypeAndUnitLabels,
          series,
        );
      }
      this.runtime.subqueries.consumeSamples(context, value.samples.length);
      return;
    }
    if (value.kind === 'scalar') {
      this.runtime.subqueries.reserveResultSamples(context, 1);
      appendScalarSample(series, timestamp, value.value);
      this.runtime.subqueries.consumeSamples(context, 1);
      return;
    }
    if (value.kind === 'matrix') {
      let outputSamples = 0;
      for (const item of value.series) {
        checkTimeout();
        const { start, end } = sampleRangeAtTimestamp(item.samples, timestamp);
        for (let sampleIndex = start; sampleIndex < end; sampleIndex += 1) {
          const sample = item.samples[sampleIndex]!;
          this.runtime.subqueries.reserveResultSamples(
            context,
            sampleReadUnits(sample),
          );
          appendRangeSample(
            sample as PromQLVectorSample,
            timestamp,
            hasDropMetricNameMarker(item),
            this.runtime.state.enableTypeAndUnitLabels,
            series,
          );
          outputSamples += 1;
        }
      }
      this.runtime.subqueries.consumeSamples(context, outputSamples);
      return;
    }
    throw new TypeError('A string expression cannot be used in a range query');
  }

  appendRangeValueCooperatively(
    value: PromQLValue,
    timestamp: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
  ): void | Promise<void> {
    if (value.kind === 'vector') {
      if (value.samples.length > 1_024) {
        return this.appendLargeVectorRangeValueCooperatively(
          value,
          timestamp,
          context,
          series,
          reserveRangeResultSample,
        );
      }
      this.runtime.subqueries.consumeSamples(context, value.samples.length);
      for (
        let sampleIndex = 0;
        sampleIndex < value.samples.length;
        sampleIndex += 1
      ) {
        context.checkTimeout();
        const sample = value.samples[sampleIndex]!;
        const outputSample = appendRangeSample(
          sample,
          timestamp,
          false,
          this.runtime.state.enableTypeAndUnitLabels,
          series,
        );
        reserveRangeResultSample(outputSample);
      }
      return;
    }
    if (value.kind === 'scalar') {
      this.runtime.subqueries.consumeSamples(context, 1);
      const labels: readonly Label[] = [];
      const outputSample: Sample = { labels, timestamp, value: value.value };
      reserveRangeResultSample(outputSample);
      appendScalarSample(series, timestamp, value.value);
      return;
    }
    if (value.kind === 'matrix') {
      return this.appendMatrixRangeValueCooperatively(
        value,
        timestamp,
        context,
        series,
        reserveRangeResultSample,
      );
    }
    throw new TypeError('A string expression cannot be used in a range query');
  }

  async appendLargeVectorRangeValueCooperatively(
    value: Extract<PromQLValue, { kind: 'vector' }>,
    timestamp: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
  ): Promise<void> {
    this.runtime.subqueries.consumeSamples(context, value.samples.length);
    for (
      let sampleIndex = 0;
      sampleIndex < value.samples.length;
      sampleIndex += 1
    ) {
      if (sampleIndex > 0 && sampleIndex % 1_024 === 0) {
        await yieldToEventLoop();
      }
      context.checkTimeout();
      const sample = value.samples[sampleIndex]!;
      const outputSample = appendRangeSample(
        sample,
        timestamp,
        false,
        this.runtime.state.enableTypeAndUnitLabels,
        series,
      );
      reserveRangeResultSample(outputSample);
    }
  }

  async appendMatrixRangeValueCooperatively(
    value: Extract<PromQLValue, { kind: 'matrix' }>,
    timestamp: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
  ): Promise<void> {
    let outputSamples = 0;
    let processedMatrixSamples = 0;
    for (let itemIndex = 0; itemIndex < value.series.length; itemIndex += 1) {
      if (itemIndex > 0 && itemIndex % 1_024 === 0) {
        await yieldToEventLoop();
      }
      context.checkTimeout();
      const item = value.series[itemIndex]!;
      const { start, end } = sampleRangeAtTimestamp(item.samples, timestamp);
      for (let sampleIndex = start; sampleIndex < end; sampleIndex += 1) {
        if (
          processedMatrixSamples > 0 &&
          processedMatrixSamples % 1_024 === 0
        ) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const sample = item.samples[sampleIndex]!;
        const forceDrop = hasDropMetricNameMarker(item);
        const outputSample = appendRangeSample(
          sample as PromQLVectorSample,
          timestamp,
          forceDrop,
          this.runtime.state.enableTypeAndUnitLabels,
          series,
        );
        this.runtime.subqueries.consumeSamples(context, 1);
        outputSamples += 1;
        reserveRangeResultSample(outputSample);
        processedMatrixSamples += 1;
      }
    }
    context.budget.peakSamples = Math.max(
      context.budget.peakSamples,
      outputSamples,
    );
  }

  appendRangeSteps(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    tracker: PromQLQueryCostTracker | undefined,
    series: RangeSeriesMap,
  ): void {
    for (
      let stepIndex = 0, timestamp = start;
      timestamp <= end;
      stepIndex += 1, timestamp += step
    ) {
      tracker?.setStep(stepIndex);
      context.checkTimeout();
      const value = this.runtime.rangeStepEvaluation.evaluateRangeStep(
        expression,
        timestamp,
        context,
      );
      this.appendRangeValue(
        value,
        timestamp,
        context.checkTimeout,
        context,
        series,
      );
    }
  }

  async appendRangeStepsCooperatively(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    tracker: PromQLQueryCostTracker | undefined,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
    reserveRangeResultUnits: (units: number) => void,
  ): Promise<void> {
    if (
      await this.tryAppendDirectRangeCooperatively(
        expression,
        start,
        end,
        step,
        context,
        tracker,
        series,
        reserveRangeResultSample,
        reserveRangeResultUnits,
      )
    ) {
      return;
    }
    for (
      let stepIndex = 0, timestamp = start;
      timestamp <= end;
      stepIndex += 1, timestamp += step
    ) {
      if (stepIndex > 0 && stepIndex % 32 === 0) {
        await yieldToEventLoop();
      }
      tracker?.setStep(stepIndex);
      context.checkTimeout();
      const stepValue =
        this.runtime.rangeStepEvaluation.evaluateRangeStepCooperatively(
          expression,
          timestamp,
          context,
        );
      const value = stepValue instanceof Promise ? await stepValue : stepValue;
      const appendResult = this.appendRangeValueCooperatively(
        value,
        timestamp,
        context,
        series,
        reserveRangeResultSample,
      );
      if (appendResult instanceof Promise) {
        await appendResult;
      }
    }
  }

  async tryAppendDirectRangeCooperatively(
    expression: Expression,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    tracker: PromQLQueryCostTracker | undefined,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
    reserveRangeResultUnits: (units: number) => void,
  ): Promise<boolean> {
    if (tracker) {
      return false;
    }
    if (
      await this.cachedRateFastPath.appendDirectCachedRateRangeCooperatively(
        expression,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultUnits,
      )
    ) {
      return true;
    }
    if (
      expression.kind === 'call' &&
      (await this.tryAppendDirectCallRangeCooperatively(
        expression,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultSample,
        reserveRangeResultUnits,
      ))
    ) {
      return true;
    }
    if (
      expression.kind === 'binary' &&
      (await this.binaryFastPath.appendDirectSelectorBinaryRangeCooperatively(
        expression,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultSample,
      ))
    ) {
      return true;
    }
    if (
      expression.kind === 'aggregate' &&
      expression.expression.kind === 'selector' &&
      expression.parameter === undefined &&
      (await this.selectorAggregateFastPath
        .appendDirectSelectorAggregateRangeCooperatively(
        expression,
        expression.expression,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultSample,
      ))
    ) {
      return true;
    }
    if (
      expression.kind === 'selector' &&
      (await this.selectorRangeFastPath.appendDirectSelectorRangeCooperatively(
        expression,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultUnits,
      ))
    ) {
      return true;
    }
    return false;
  }

  async tryAppendDirectCallRangeCooperatively(
    expression: Extract<Expression, { kind: 'call' }>,
    start: number,
    end: number,
    step: number,
    context: PromQLQueryContext,
    series: RangeSeriesMap,
    reserveRangeResultSample: (sample: Sample) => void,
    reserveRangeResultUnits: (units: number) => void,
  ): Promise<boolean> {
    if (
      await this.simpleRangeFastPath.appendDirectSimpleRangeCooperatively(
        expression,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultUnits,
      )
    ) {
      return true;
    }
    if (
      await this.quantileRangeFastPath.appendDirectQuantileRangeCooperatively(
        expression,
        start,
        end,
        step,
        context,
        series,
        reserveRangeResultSample,
      )
    ) {
      return true;
    }
    return this.labelFastPath.appendDirectSelectorLabelCallRangeCooperatively(
      expression,
      start,
      end,
      step,
      context,
      series,
      reserveRangeResultUnits,
    );
  }
}
