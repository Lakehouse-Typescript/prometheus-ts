import type { PromQLRangeEvaluationContext } from './engine-runtime.js';
import type { Expression, PromQLValue, PromQLVectorSample } from '../ast.js';
import type { Queryable } from '../../storage/interfaces.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import { isNativeHistogramSample, type Sample, type TimeSeries } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { finalizedVectorSample, hasDropMetricNameMarker, promQLExecutionError, type PromQLQueryCostTracker, type PromQLQueryEvaluationOptions, type PromQLResolvedEvaluationOptions } from './engine-query-context.js';
import { type PromQLRangeResult, type PromQLQueryContext } from './engine-query-cost.js';
import { resolveExpressionDurations } from './engine-duration-hash.js';
import { sampleRangeAtTimestamp } from './engine-histogram-interpolation.js';

type RangeSeriesMap = Map<string, { labels: readonly Label[]; samples: Sample[] }>;

type RangeEvaluationState = Readonly<{
  context: PromQLQueryContext;
  tracker: PromQLQueryCostTracker | undefined;
}>;

function validateRangeBounds(start: number, end: number, step: number): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
    throw new RangeError('Range query requires safe timestamps with start <= end');
  }
  if (!Number.isSafeInteger(step) || step <= 0) {throw new RangeError('Range query step must be a positive millisecond integer');}
  const stepCount = Math.floor((end - start) / step);
  if (stepCount > 11_000) {throw new RangeError('Range query exceeds the 11000 step limit');}
}

function appendRangeSample(
  sample: PromQLVectorSample,
  timestamp: number,
  forceDrop: boolean,
  enableTypeAndUnitLabels: boolean,
  outputKeysAtTimestamp: Set<string>,
  series: RangeSeriesMap,
): void {
  const finalized = finalizedVectorSample(sample, forceDrop, enableTypeAndUnitLabels);
  const key = labelsFingerprint(finalized.labels);
  if (outputKeysAtTimestamp.has(key)) {throw new TypeError('vector cannot contain metrics with the same labelset');}
  outputKeysAtTimestamp.add(key);
  const target = series.get(key) ?? { labels: finalized.labels, samples: [] };
  target.samples.push(isNativeHistogramSample(finalized)
    ? { ...finalized, timestamp }
    : { labels: finalized.labels, timestamp, value: finalized.value });
  series.set(key, target);
}

function appendScalarSample(series: RangeSeriesMap, timestamp: number, value: number): void {
  const labels: readonly Label[] = [];
  const target = series.get('[]') ?? { labels, samples: [] };
  target.samples.push({ labels, timestamp, value });
  series.set('[]', target);
}

export class PromQLRangeEvaluationService {
  constructor(private readonly runtime: PromQLRangeEvaluationContext) {}

createRangeEvaluationState(
  start: number,
  end: number,
  step: number,
  options: PromQLQueryEvaluationOptions,
  storage: Queryable,
  resolved: PromQLResolvedEvaluationOptions,
  timeoutReason?: 'timeout' | 'max_duration',
): RangeEvaluationState {
  const checkTimeout = this.runtime.queryCost.createTimeoutCheck(resolved.timeoutMs, timeoutReason ?? resolved.timeoutReason, options.signal);
  checkTimeout(true);
  const tracker = this.runtime.options.createCostTracker(resolved, options);
  const queryStorage = tracker ? this.runtime.options.trackQueryable(storage, tracker) : storage;
  const context: PromQLQueryContext = {
    start,
    end,
    step,
    queryStart: start,
    queryEnd: end,
    checkTimeout,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    storage: queryStorage,
    lookbackDeltaMs: this.runtime.options.resolveLookbackDeltaMs(options),
    useStartTimestamps: options.useStartTimestamps ?? this.runtime.state.useStartTimestamps,
    annotations: new Set(),
    ...(options.onAnnotation === undefined ? {} : { onAnnotation: options.onAnnotation }),
    budget: { samples: 0, peakSamples: 0, subqueryEvaluations: 0 },
    rangeEvaluation: tracker === undefined ? {} : { costTracker: tracker },
  };
  return { context, tracker };
}

attachAggregateRateCall(
  expression: Expression,
  cachedRateCalls: ReadonlyMap<import('../ast.js').CallExpression, import('./engine-query-cost.js').CachedRateRangeCall>,
  context: PromQLQueryContext,
): void {
  if (expression.kind !== 'aggregate' || cachedRateCalls.size !== 1) {return;}
  for (const [call, cachedRateCall] of cachedRateCalls) {
    if (expression.expression === call && cachedRateCall.aggregate) {
      context.rangeEvaluation!.rateCall = cachedRateCall;
    }
  }
}

prepareRangeCaches(
  expression: Expression,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
  storage: Queryable,
  tracker: PromQLQueryCostTracker | undefined,
): void {
  const cachedRateCalls = this.runtime.cachedRateCache.createCachedRateRangeCalls(expression, start, end, step, context, storage);
  if (cachedRateCalls) {
    context.rangeEvaluation!.rateCalls = cachedRateCalls;
    this.attachAggregateRateCall(expression, cachedRateCalls, context);
  }
  if (tracker) {return;}
  const rateSelectors = cachedRateCalls === undefined
    ? undefined
    : new Set([...cachedRateCalls.values()].map((call) => call.selector));
  const cachedRangeSelectors = this.runtime.rangeCachePreparation.createCachedRangeSelectors(
    expression,
    start,
    end,
    step,
    context,
    storage,
    rateSelectors,
  );
  if (!cachedRangeSelectors) {return;}
  context.rangeEvaluation!.rangeSelectors = cachedRangeSelectors;
  const simpleRangeCall = this.runtime.cachedRateBounds.createCachedSimpleRangeCall(expression, context);
  if (simpleRangeCall) {context.rangeEvaluation!.simpleRangeCall = simpleRangeCall;}
}

async prepareRangeCachesCooperatively(
  expression: Expression,
  start: number,
  end: number,
  step: number,
  context: PromQLQueryContext,
  storage: Queryable,
  tracker: PromQLQueryCostTracker | undefined,
): Promise<void> {
  const cachedRateCalls = await this.runtime.cachedRateCache.createCachedRateRangeCallsCooperatively(
    expression,
    start,
    end,
    step,
    context,
    storage,
  );
  if (cachedRateCalls) {
    context.rangeEvaluation!.rateCalls = cachedRateCalls;
    this.attachAggregateRateCall(expression, cachedRateCalls, context);
  }
  if (tracker) {return;}
  const rateSelectors = cachedRateCalls === undefined
    ? undefined
    : new Set([...cachedRateCalls.values()].map((call) => call.selector));
  const cachedRangeSelectors = await this.runtime.cachedRangeSelectorWindow.createCachedRangeSelectorsCooperatively(
    expression,
    start,
    end,
    step,
    context,
    storage,
    rateSelectors,
  );
  if (!cachedRangeSelectors) {return;}
  context.rangeEvaluation!.rangeSelectors = cachedRangeSelectors;
  const simpleRangeCall = this.runtime.cachedRateBounds.createCachedSimpleRangeCall(expression, context);
  if (simpleRangeCall) {context.rangeEvaluation!.simpleRangeCall = simpleRangeCall;}
}

appendRangeValue(
  value: PromQLValue,
  timestamp: number,
  checkTimeout: () => void,
  context: PromQLQueryContext,
  outputKeysAtTimestamp: Set<string>,
  series: RangeSeriesMap,
): void {
  if (value.kind === 'vector') {
    for (const sample of value.samples) {
      checkTimeout();
      appendRangeSample(sample, timestamp, false, this.runtime.state.enableTypeAndUnitLabels, outputKeysAtTimestamp, series);
    }
    this.runtime.subqueries.consumeSamples(context, value.samples.length);
    return;
  }
  if (value.kind === 'scalar') {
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
        appendRangeSample(
          sample as PromQLVectorSample,
          timestamp,
          hasDropMetricNameMarker(item),
          this.runtime.state.enableTypeAndUnitLabels,
          outputKeysAtTimestamp,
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
  outputKeysAtTimestamp: Set<string>,
  series: RangeSeriesMap,
  reserveRangeResultSample: (sample: Sample) => void,
  ): void | Promise<void> {
  if (value.kind === 'vector') {
    if (value.samples.length > 1_024) {
      return this.appendLargeVectorRangeValueCooperatively(
        value,
        timestamp,
        context,
        outputKeysAtTimestamp,
        series,
        reserveRangeResultSample,
      );
    }
    this.runtime.subqueries.consumeSamples(context, value.samples.length);
    for (let sampleIndex = 0; sampleIndex < value.samples.length; sampleIndex += 1) {
      context.checkTimeout();
      const sample = value.samples[sampleIndex]!;
      const finalized = finalizedVectorSample(sample, false, this.runtime.state.enableTypeAndUnitLabels);
      const outputSample: Sample = isNativeHistogramSample(finalized)
        ? { ...finalized, timestamp }
        : { labels: finalized.labels, timestamp, value: finalized.value };
      appendRangeSample(sample, timestamp, false, this.runtime.state.enableTypeAndUnitLabels, outputKeysAtTimestamp, series);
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
    return this.appendMatrixRangeValueCooperatively(value, timestamp, context, outputKeysAtTimestamp, series, reserveRangeResultSample);
  }
  throw new TypeError('A string expression cannot be used in a range query');
}

async appendLargeVectorRangeValueCooperatively(
  value: Extract<PromQLValue, { kind: 'vector' }>,
  timestamp: number,
  context: PromQLQueryContext,
  outputKeysAtTimestamp: Set<string>,
  series: RangeSeriesMap,
  reserveRangeResultSample: (sample: Sample) => void,
): Promise<void> {
  this.runtime.subqueries.consumeSamples(context, value.samples.length);
  for (let sampleIndex = 0; sampleIndex < value.samples.length; sampleIndex += 1) {
    if (sampleIndex > 0 && sampleIndex % 1_024 === 0) {await yieldToEventLoop();}
    context.checkTimeout();
    const sample = value.samples[sampleIndex]!;
    const finalized = finalizedVectorSample(sample, false, this.runtime.state.enableTypeAndUnitLabels);
    const outputSample: Sample = isNativeHistogramSample(finalized)
      ? { ...finalized, timestamp }
      : { labels: finalized.labels, timestamp, value: finalized.value };
    appendRangeSample(sample, timestamp, false, this.runtime.state.enableTypeAndUnitLabels, outputKeysAtTimestamp, series);
    reserveRangeResultSample(outputSample);
  }
}

async appendMatrixRangeValueCooperatively(
  value: Extract<PromQLValue, { kind: 'matrix' }>,
  timestamp: number,
  context: PromQLQueryContext,
  outputKeysAtTimestamp: Set<string>,
  series: RangeSeriesMap,
  reserveRangeResultSample: (sample: Sample) => void,
): Promise<void> {
  let outputSamples = 0;
  let processedMatrixSamples = 0;
  for (let itemIndex = 0; itemIndex < value.series.length; itemIndex += 1) {
    if (itemIndex > 0 && itemIndex % 1_024 === 0) {await yieldToEventLoop();}
    context.checkTimeout();
    const item = value.series[itemIndex]!;
    const { start, end } = sampleRangeAtTimestamp(item.samples, timestamp);
    for (let sampleIndex = start; sampleIndex < end; sampleIndex += 1) {
      if (processedMatrixSamples > 0 && processedMatrixSamples % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const sample = item.samples[sampleIndex]!;
      const forceDrop = hasDropMetricNameMarker(item);
      const finalized = finalizedVectorSample(sample as PromQLVectorSample, forceDrop, this.runtime.state.enableTypeAndUnitLabels);
      const outputSample: Sample = isNativeHistogramSample(finalized)
        ? { ...finalized, timestamp }
        : { labels: finalized.labels, timestamp, value: finalized.value };
      appendRangeSample(sample as PromQLVectorSample, timestamp, forceDrop, this.runtime.state.enableTypeAndUnitLabels, outputKeysAtTimestamp, series);
      this.runtime.subqueries.consumeSamples(context, 1);
      outputSamples += 1;
      reserveRangeResultSample(outputSample);
      processedMatrixSamples += 1;
    }
  }
  context.budget.peakSamples = Math.max(context.budget.peakSamples, outputSamples);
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
  const outputKeysAtTimestamp = new Set<string>();
  for (let stepIndex = 0, timestamp = start; timestamp <= end; stepIndex += 1, timestamp += step) {
    tracker?.setStep(stepIndex);
    context.checkTimeout();
    outputKeysAtTimestamp.clear();
    const value = this.runtime.rangeStepEvaluation.evaluateRangeStep(expression, timestamp, context);
    this.appendRangeValue(value, timestamp, context.checkTimeout, context, outputKeysAtTimestamp, series);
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
): Promise<void> {
  const outputKeysAtTimestamp = new Set<string>();
  for (let stepIndex = 0, timestamp = start; timestamp <= end; stepIndex += 1, timestamp += step) {
    if (stepIndex > 0 && stepIndex % 32 === 0) {await yieldToEventLoop();}
    tracker?.setStep(stepIndex);
    context.checkTimeout();
    outputKeysAtTimestamp.clear();
    const stepValue = this.runtime.rangeStepEvaluation.evaluateRangeStepCooperatively(expression, timestamp, context);
    const value = stepValue instanceof Promise ? await stepValue : stepValue;
    const appendResult = this.appendRangeValueCooperatively(
      value,
      timestamp,
      context,
      outputKeysAtTimestamp,
      series,
      reserveRangeResultSample,
    );
    if (appendResult instanceof Promise) {await appendResult;}
  }
}

collectRangeOutputSeries(series: RangeSeriesMap, context: PromQLQueryContext): TimeSeries[] {
  const outputSeries: TimeSeries[] = [];
  for (const item of series.values()) {
    context.checkTimeout();
    outputSeries.push({ labels: item.labels, samples: item.samples });
  }
  return outputSeries;
}

async collectRangeOutputSeriesCooperatively(
  series: RangeSeriesMap,
  context: PromQLQueryContext,
): Promise<TimeSeries[]> {
  const outputSeries: TimeSeries[] = [];
  let seriesIndex = 0;
  for (const item of series.values()) {
    if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {await yieldToEventLoop();}
    seriesIndex += 1;
    context.checkTimeout();
    outputSeries.push({ labels: item.labels, samples: item.samples });
  }
  return outputSeries;
}

finishRangeEvaluation(
  succeeded: boolean,
  context: PromQLQueryContext,
  tracker: PromQLQueryCostTracker | undefined,
  options: PromQLQueryEvaluationOptions,
): void {
  tracker?.setPeakSamples(context.budget.peakSamples);
  if (!tracker) {return;}
  const cost = tracker.snapshot();
  if (this.runtime.state.enableQueryCost) {this.runtime.options.recordQueryCost(cost);}
  if (this.runtime.state.enablePerStepStats || options.includeQueryStats) {
    const stats = tracker.statisticsSnapshot();
    if (this.runtime.state.enablePerStepStats) {this.runtime.options.recordQuerySamples(stats.totalQueryableSamples, stats.samplesRead);}
    if (succeeded && options.includeQueryStats) {options.onQueryStats?.(stats);}
  }
  if (succeeded) {options.onCost?.(cost);}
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
    const { context, tracker } = this.createRangeEvaluationState(start, end, step, options, storage, resolved, timeoutReason);
    context.checkTimeout(true);
    const parsedExpression = this.runtime.queryCost.parseQuery(query);
    const expression = resolveExpressionDurations(parsedExpression, {
      start,
      end,
      step,
      enableExperimentalFunctions: this.runtime.state.enableExperimentalFunctions,
    });
    context.checkTimeout(true);
    const series: RangeSeriesMap = new Map();
    let succeeded = false;
    try {
      this.prepareRangeCaches(expression, start, end, step, context, storage, tracker);
      this.appendRangeSteps(expression, start, end, step, context, tracker, series);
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
    timeoutReason?: 'timeout' | 'max_duration',
  ): Promise<PromQLRangeResult> {
    validateRangeBounds(start, end, step);
    const resolved = this.runtime.options.resolveEvaluationOptions(options);
    const { context, tracker } = this.createRangeEvaluationState(start, end, step, options, storage, resolved, timeoutReason);
    context.checkTimeout(true);
    const series: RangeSeriesMap = new Map();
    let succeeded = false;
    try {
      await this.prepareRangeCachesCooperatively(expression, start, end, step, context, storage, tracker);
      await this.appendRangeStepsCooperatively(
        expression,
        start,
        end,
        step,
        context,
        tracker,
        series,
        reserveRangeResultSample,
      );
      context.checkTimeout(true);
      const outputSeries = await this.collectRangeOutputSeriesCooperatively(series, context);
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
