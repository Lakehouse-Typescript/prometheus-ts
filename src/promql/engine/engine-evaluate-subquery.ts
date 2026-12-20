import type { PromQLSubqueryContext } from './engine-runtime.js';
import type {
  AtModifier,
  Expression,
  PromQLMatrix,
  PromQLValue,
  PromQLVectorSample,
  SelectorExpression,
} from '../ast.js';
import {
  compareLabelSets,
  labelsFingerprint,
  type Label,
  type LabelMatcher,
} from '../../model/index.js';
import {
  isNativeHistogramSample,
  sampleReadUnits,
  type Sample,
  type TimeSeries,
} from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Queryable } from '../../storage/interfaces.js';
import { sortCooperatively } from '../../util/sort.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import {
  hasDropMetricNameMarker,
  withDropMetricNameMarker,
  PromQLQuerySampleLimitError,
} from './engine-query-context.js';
import { matrix, vector } from './engine-label-matching.js';
import {
  interpolateFloatPoints,
  interpolateNativeHistogramAt,
} from './engine-histogram-interpolation.js';
import {
  findSmoothedSamples, singleSmoothedSample, smoothedHistogramIsCounter,
} from './engine-smoothed-selector.js';
import { instantSelectorSample } from './engine-function-helpers.js';
import {
  histogramStatsInstantSamples, histogramStatsRangeSamples,
} from './engine-histogram-stats-hints.js';

const maximumSubqueryEvaluations = 1_000_000;

function subquerySample(sample: PromQLVectorSample, timestamp: number): Sample {
  const { startTimestamp: _startTimestamp, ...value } = sample;
  if (isNativeHistogramSample(sample)
    && (sample.histogram.counterResetHint === 'reset'
      || sample.histogram.counterResetHint === 'no-reset')) {
    return {
      ...value,
      kind: 'histogram',
      timestamp,
      histogram: { ...sample.histogram, counterResetHint: 'unknown' },
    };
  }
  return { ...value, timestamp };
}

function checkSubqueryEvaluations(count: number): void {
  if (count > maximumSubqueryEvaluations) {
    throw new RangeError(
      'Query exceeded the configured subquery evaluation limit',
    );
  }
}

function smoothedSelectorSample(
  item: TimeSeries,
  expression: SelectorExpression,
  selectorTimestamp: number,
  timestamp: number,
  context: PromQLQueryContext,
): PromQLVectorSample | undefined {
  const work = findSmoothedSamples(
    item, expression, selectorTimestamp, context,
  );
  let step = work.next();
  while (!step.done) {
    context.checkTimeout();
    step = work.next();
  }
  const selection = step.value;
  if (!selection) {return undefined;}
  if (selection.kind === 'single') {
    return singleSmoothedSample(selection.sample, timestamp, selection.carried);
  }
  if (selection.kind === 'float') {
    return {
      labels: item.labels,
      timestamp,
      value: interpolateFloatPoints(selection.previous, selection.next,
        selectorTimestamp, false),
    };
  }
  const histogram = interpolateNativeHistogramAt(selection.previous,
    selection.next, selectorTimestamp,
    smoothedHistogramIsCounter(selection.previous, selection.next), false);
  return histogram
    ? { kind: 'histogram', labels: item.labels, timestamp, histogram }
    : undefined;
}

export class PromQLSubqueryService {
  constructor(private readonly runtime: PromQLSubqueryContext) {}

  evaluateSubquery(
    expression: Extract<Expression, { kind: 'subquery' }>,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLMatrix {
    const stepMs =
      expression.stepMs ?? this.runtime.state.defaultSubqueryStepMs;
    if (!Number.isSafeInteger(expression.rangeMs) || expression.rangeMs <= 0) {
      throw new RangeError(
        'Subquery range must be a positive millisecond integer',
      );
    }
    if (!Number.isSafeInteger(stepMs) || stepMs <= 0) {
      throw new RangeError(
        'Subquery resolution must be a positive millisecond integer',
      );
    }
    const rangeEnd =
      this.resolveAtTimestamp(expression.at, timestamp, context) -
      expression.offsetMs;
    const rangeStart = rangeEnd - expression.rangeMs;
    if (!Number.isSafeInteger(rangeStart) || !Number.isSafeInteger(rangeEnd)) {
      throw new RangeError('Subquery window exceeds the safe timestamp range');
    }

    // Prometheus aligns subquery timestamps to the Unix epoch, independently of
    // the enclosing query's evaluation grid. Range windows are left-open.
    const firstTimestamp = Math.floor(rangeStart / stepMs) * stepMs + stepMs;
    const lastTimestamp = Math.floor(rangeEnd / stepMs) * stepMs;
    const evaluationCount =
      firstTimestamp > lastTimestamp
        ? 0
        : Math.floor((lastTimestamp - firstTimestamp) / stepMs) + 1;
    checkSubqueryEvaluations(evaluationCount);
    let outputUnits = 0;
    const series = new Map<
      string,
      { labels: readonly Label[]; samples: Sample[] }
    >();
    const subqueryContext: PromQLQueryContext = {
      ...context,
      start: rangeStart,
      end: rangeEnd,
      step: stepMs,
    };

    for (
      let index = 0, evaluationTimestamp = firstTimestamp;
      index < evaluationCount;
      index += 1, evaluationTimestamp += stepMs
    ) {
      context.checkTimeout();
      context.budget.subqueryEvaluations += 1;
      checkSubqueryEvaluations(context.budget.subqueryEvaluations);
      const value = this.runtime.metricNameFinalization.evaluateExpression(
        expression.expression,
        evaluationTimestamp,
        subqueryContext,
      );
      if (value.kind !== 'vector') {
        throw new TypeError('A subquery requires an instant vector expression');
      }
      this.consumeSamples(context, value.samples.length);
      for (const sample of value.samples) {
        outputUnits += sampleReadUnits(sample);
        this.reserveSubquerySample(context, sample);
        context.checkTimeout();
        const key = labelsFingerprint(sample.labels);
        let target = series.get(key) ?? { labels: sample.labels, samples: [] };
        target.samples.push(subquerySample(sample, evaluationTimestamp));
        if (hasDropMetricNameMarker(sample)) {
          target = withDropMetricNameMarker(target, true);
        }
        series.set(key, target);
      }
    }
    const result: TimeSeries[] = [];
    context.budget.peakSamples = Math.max(
      context.budget.peakSamples,
      outputUnits,
    );
    for (const item of series.values()) {
      context.checkTimeout();
      result.push({ labels: item.labels, samples: item.samples });
    }
    context.checkTimeout(true);
    return matrix(result);
  }

  async evaluateSubqueryCooperatively(
    expression: Extract<Expression, { kind: 'subquery' }>,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLMatrix> {
    const stepMs =
      expression.stepMs ?? this.runtime.state.defaultSubqueryStepMs;
    if (!Number.isSafeInteger(expression.rangeMs) || expression.rangeMs <= 0) {
      throw new RangeError(
        'Subquery range must be a positive millisecond integer',
      );
    }
    if (!Number.isSafeInteger(stepMs) || stepMs <= 0) {
      throw new RangeError(
        'Subquery resolution must be a positive millisecond integer',
      );
    }
    const rangeEnd =
      this.resolveAtTimestamp(expression.at, timestamp, context) -
      expression.offsetMs;
    const rangeStart = rangeEnd - expression.rangeMs;
    if (!Number.isSafeInteger(rangeStart) || !Number.isSafeInteger(rangeEnd)) {
      throw new RangeError('Subquery window exceeds the safe timestamp range');
    }

    // Prometheus aligns subquery timestamps to the Unix epoch, independently of
    // the enclosing query's evaluation grid. Range windows are left-open.
    const firstTimestamp = Math.floor(rangeStart / stepMs) * stepMs + stepMs;
    const lastTimestamp = Math.floor(rangeEnd / stepMs) * stepMs;
    const evaluationCount =
      firstTimestamp > lastTimestamp
        ? 0
        : Math.floor((lastTimestamp - firstTimestamp) / stepMs) + 1;
    checkSubqueryEvaluations(evaluationCount);
    let outputUnits = 0;
    const series = new Map<
      string,
      { labels: readonly Label[]; samples: Sample[] }
    >();
    const subqueryContext: PromQLQueryContext = {
      ...context,
      start: rangeStart,
      end: rangeEnd,
      step: stepMs,
    };
    let processedSamples = 0;

    for (
      let index = 0, evaluationTimestamp = firstTimestamp;
      index < evaluationCount;
      index += 1, evaluationTimestamp += stepMs
    ) {
      if (index > 0 && index % 32 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      context.checkTimeout();
      context.budget.subqueryEvaluations += 1;
      checkSubqueryEvaluations(context.budget.subqueryEvaluations);
      const value =
        await this.runtime.metricNameFinalization.evaluateExpressionAsync(
          expression.expression,
          evaluationTimestamp,
          subqueryContext,
        );
      if (value.kind !== 'vector') {
        throw new TypeError('A subquery requires an instant vector expression');
      }
      this.consumeSamples(context, value.samples.length);
      for (const sample of value.samples) {
        outputUnits += sampleReadUnits(sample);
        this.reserveSubquerySample(context, sample);
        processedSamples += 1;
        if (processedSamples % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const key = labelsFingerprint(sample.labels);
        let target = series.get(key) ?? { labels: sample.labels, samples: [] };
        target.samples.push(subquerySample(sample, evaluationTimestamp));
        if (hasDropMetricNameMarker(sample)) {
          target = withDropMetricNameMarker(target, true);
        }
        series.set(key, target);
      }
    }
    const result: TimeSeries[] = [];
    context.budget.peakSamples = Math.max(
      context.budget.peakSamples,
      outputUnits,
    );
    let processedSeries = 0;
    for (const item of series.values()) {
      processedSeries += 1;
      if (processedSeries % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      result.push({ labels: item.labels, samples: item.samples });
    }
    context.checkTimeout(true);
    return matrix(result);
  }

  consumeSamples(context: PromQLQueryContext, count: number): void {
    context.checkTimeout();
    context.budget.samples += count;
  }

  private reserveSubquerySample(
    context: PromQLQueryContext,
    sample: Sample,
  ): void {
    const units = sampleReadUnits(sample);
    const total = context.budget.subquerySamples + units;
    const limit = Math.min(
      this.runtime.state.maxSamplesPerQuery,
      this.runtime.state.queryPreparationLimiter.unitsLimit,
    );
    if (total > limit) {
      throw new PromQLQuerySampleLimitError();
    }
    this.runtime.state.queryPreparationLimiter.reserve(units);
    context.budget.subquerySamples = total;
  }

  releaseSubquerySamples(context: PromQLQueryContext): void {
    this.runtime.state.queryPreparationLimiter.release(
      context.budget.subquerySamples,
    );
    context.budget.subquerySamples = 0;
  }

  reserveResultSamples(context: PromQLQueryContext, units: number): void {
    const total = context.budget.resultSamples + units;
    if (total > this.runtime.state.maxSamplesPerQuery) {
      throw new PromQLQuerySampleLimitError();
    }
    context.budget.resultSamples = total;
    context.budget.peakSamples = Math.max(context.budget.peakSamples, total);
  }

  resolveAtTimestamp(
    at: AtModifier | undefined,
    timestamp: number,
    context: PromQLQueryContext,
  ): number {
    if (!at) {
      return timestamp;
    }
    if (at.kind === 'timestamp') {
      return at.timestampMs;
    }
    return at.kind === 'start' ? context.queryStart : context.queryEnd;
  }

  evaluateSelector(
    expression: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    context.checkTimeout();
    const selectorTimestamp =
      this.resolveAtTimestamp(expression.at, timestamp, context) -
      expression.offsetMs;
    if (expression.rangeMs !== undefined) {
      return this.evaluateRangeSelector(
        expression,
        timestamp,
        selectorTimestamp,
        context,
      );
    }
    if (expression.rangeModifier === 'smoothed') {
      return this.evaluateSmoothedSelector(
        expression,
        timestamp,
        selectorTimestamp,
        context,
      );
    }
    return this.evaluateInstantSelector(expression, selectorTimestamp, context);
  }

  evaluateRangeSelector(
    expression: SelectorExpression,
    timestamp: number,
    selectorTimestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const start = selectorTimestamp - expression.rangeMs!;
    const selectStart =
      start -
      (expression.rangeModifier === undefined ? 0 : context.lookbackDeltaMs);
    const selectEnd =
      selectorTimestamp +
      (expression.rangeModifier === 'smoothed' ? context.lookbackDeltaMs : 0);
    const cached =
      this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorWindow(
        expression,
        timestamp,
        context,
      );
    if (cached !== undefined) {
      context.checkTimeout(true);
      return matrix(cached);
    }
    const series = (context.storage ?? this.runtime.state.storage).selectRange(
      expression.matchers,
      { start: selectStart, end: selectEnd },
      context,
    );
    context.checkTimeout(true);
    const filtered: TimeSeries[] = [];
    let selectedCount = 0;
    for (const item of series) {
      context.checkTimeout();
      const samples: Sample[] = [];
      const source = context.histogramStatsSelectors?.has(expression)
        ? histogramStatsRangeSamples(item.samples, context) : item.samples;
      for (const sample of source) {
        context.checkTimeout();
        if (sample.timestamp > selectStart && sample.timestamp <= selectEnd) {
          samples.push(sample);
          selectedCount += 1;
        }
      }
      if (samples.length > 0) {
        filtered.push({ labels: item.labels, samples });
      }
    }
    this.consumeSamples(context, selectedCount);
    context.checkTimeout(true);
    return matrix(filtered);
  }

  evaluateSmoothedSelector(
    expression: SelectorExpression,
    timestamp: number,
    selectorTimestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const start = selectorTimestamp - context.lookbackDeltaMs;
    const end = selectorTimestamp + context.lookbackDeltaMs;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      throw new RangeError(
        'Smoothed selector time window exceeds the safe timestamp range',
      );
    }
    const series = (context.storage ?? this.runtime.state.storage).selectRange(
      expression.matchers,
      { start, end },
      context,
    );
    context.checkTimeout(true);
    let selectedCount = 0;
    const samples: PromQLVectorSample[] = [];
    for (const item of series) {
      context.checkTimeout();
      selectedCount += item.samples.length;
      const sample = smoothedSelectorSample(item, expression,
        selectorTimestamp, timestamp, context);
      if (sample) {
        samples.push(sample);
      }
    }
    this.consumeSamples(context, selectedCount);
    context.checkTimeout(true);
    return vector(samples);
  }

  evaluateInstantSelector(
    expression: SelectorExpression,
    selectorTimestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const storage = context.storage ?? this.runtime.state.storage;
    let selected = storage.selectInstant(
      expression.matchers,
      selectorTimestamp,
      context.lookbackDeltaMs,
      context,
    );
    context.checkTimeout(true);
    const needsHistory = context.histogramStatsSelectors?.has(expression)
      && selected.some((sample) => isNativeHistogramSample(sample)
        && sample.histogram.counterResetHint === 'unknown');
    if (needsHistory) {
      const history = storage.selectRange(expression.matchers, {
        start: Math.max(
          Number.MIN_SAFE_INTEGER, selectorTimestamp - context.lookbackDeltaMs,
        ),
        end: selectorTimestamp,
      }, context);
      selected = histogramStatsInstantSamples(selected, history, context);
    }
    const samples: PromQLVectorSample[] = [];
    for (const sample of selected) {
      context.checkTimeout();
      samples.push(
        isNativeHistogramSample(sample) ? sample
          : instantSelectorSample(sample),
      );
    }
    context.checkTimeout(true);
    return vector(samples);
  }

  async selectRangeCooperatively(
    storage: Queryable,
    matchers: readonly LabelMatcher[],
    range: Readonly<{ start: number; end: number }>,
    context: PromQLQueryContext,
  ): Promise<readonly TimeSeries[]> {
    if (!storage.iterateRawRange) {
      return storage.selectRange(matchers, range, context);
    }
    const selected: TimeSeries[] = [];
    let processed = 0;
    for await (const item of storage.iterateRawRange(
      matchers,
      range,
      context,
    )) {
      const samples: Sample[] = [];
      for (const sample of item.samples) {
        if (!sample.stale) {
          samples.push(sample);
        }
        processed += 1;
        if (processed % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
      if (samples.length > 0) {
        selected.push(
          Object.freeze({
            labels: item.labels,
            samples: Object.freeze(samples),
          }),
        );
      }
    }
    await sortCooperatively(
      selected,
      (left, right) => compareLabelSets(left.labels, right.labels),
      context.checkTimeout,
    );
    context.checkTimeout(true);
    return Object.freeze(selected);
  }

  async selectInstantCooperatively(
    storage: Queryable,
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context: PromQLQueryContext,
  ): Promise<readonly Sample[]> {
    const smallPreparedSelection =
      storage.instantSeriesAreLabelOrdered === true &&
      storage.instantSeriesCountHint !== undefined &&
      storage.instantSeriesCountHint <= 4_096;
    if (!storage.iterateInstant || smallPreparedSelection) {
      const selected = storage.selectInstant(
        matchers,
        timestamp,
        lookbackMs,
        context,
      );
      context.checkTimeout(true);
      return selected;
    }
    const selected: Sample[] = [];
    let processed = 0;
    for await (const sample of storage.iterateInstant(
      matchers,
      timestamp,
      lookbackMs,
      context,
    )) {
      selected.push(sample);
      processed += 1;
      if (processed % 512 === 0) {
        context.checkTimeout();
        if (!storage.instantSeriesAreLabelOrdered) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
    }
    if (!storage.instantSeriesAreLabelOrdered) {
      await sortCooperatively(
        selected,
        (left, right) => compareLabelSets(left.labels, right.labels),
        context.checkTimeout,
      );
    }
    context.checkTimeout(true);
    return Object.freeze(selected);
  }
}
