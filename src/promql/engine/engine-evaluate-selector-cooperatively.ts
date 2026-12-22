import type { PromQLCooperativeSelectorContext } from './engine-runtime.js';
import type { PromQLValue, PromQLVector, PromQLVectorSample, SelectorExpression, VectorMatching } from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isNativeHistogramSample, type Sample, type TimeSeries } from '../../model/sample.js';
import { trimNativeHistogramAsync, type NativeHistogram } from '../../model/histogram.js';
import { addQueryAnnotation, queryMetricDescription, type PromQLQueryContext } from './engine-query-cost.js';
import { matrix, vector, removeMetricName } from './engine-label-matching.js';
import { interpolateFloatPoints } from './engine-histogram-interpolation.js';
import { interpolateNativeHistogramCooperatively } from './engine-histogram-counter.js';
import {
  findSmoothedSamples, singleSmoothedSample, smoothedHistogramIsCounter,
} from './engine-smoothed-selector.js';
import { instantSelectorSample } from './engine-function-helpers.js';
import {
  histogramStatsInstantSamplesCooperatively,
  histogramStatsRangeSamplesCooperatively,
} from './engine-histogram-stats-hints.js';
import { divideNativeHistogramByScalarCooperatively, scaleNativeHistogramCooperatively } from './engine-histogram-operations.js';
import {
  hasDropMetricNameMarker, withDropMetricNameMarker,
} from './engine-query-context.js';
import { appendUniqueBinaryResult } from './engine-binary-results.js';

type SelectorProgress = { processed: number };

async function applyHistogramScalarOperation(
  operator: string,
  left: PromQLValue,
  right: PromQLValue,
  sample: Extract<PromQLVectorSample, { kind: 'histogram' }>,
  context: PromQLQueryContext,
  delayedNameRemoval: boolean,
  enableTypeAndUnitLabels: boolean,
): Promise<PromQLVectorSample | undefined> {
  const histogram = operator === '</' || operator === '>/'
    ? await trimHistogramScalar(operator, left, right, sample, context)
    : await scaleHistogramScalar(operator, left, right, sample, context);
  if (!histogram) {return undefined;}
  const dropName = operator !== '</' && operator !== '>/';
  const labels = !dropName || delayedNameRemoval ? sample.labels
    : removeMetricName(sample.labels, enableTypeAndUnitLabels);
  return withDropMetricNameMarker(
    { ...sample, labels, histogram },
    delayedNameRemoval && (dropName || hasDropMetricNameMarker(sample)),
  );
}

async function trimHistogramScalar(
  operator: string,
  left: PromQLValue,
  right: PromQLValue,
  sample: Extract<PromQLVectorSample, { kind: 'histogram' }>,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
  if (left.kind !== 'vector' || right.kind !== 'scalar') {
    addQueryAnnotation(
      context,
      'info',
      `PromQL ${operator} omitted ${queryMetricDescription(sample.labels)} because this operation requires the histogram on the left side.`,
    );
    return undefined;
  }
  return trimNativeHistogramAsync(sample.histogram, right.value, operator === '</', context.checkTimeout);
}

async function scaleHistogramScalar(
  operator: string,
  left: PromQLValue,
  right: PromQLValue,
  sample: Extract<PromQLVectorSample, { kind: 'histogram' }>,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
  const histogramOnLeft = left.kind === 'vector' && right.kind === 'scalar';
  const supported = histogramOnLeft
    ? operator === '*' || operator === '/'
    : operator === '*' && left.kind === 'scalar';
  if (!supported) {
    const reason = left.kind === 'scalar'
      ? 'this operation requires the histogram on the left side'
      : 'this operation requires float samples';
    addQueryAnnotation(context, 'info', `PromQL ${operator} omitted ${queryMetricDescription(sample.labels)} because ${reason}.`);
    return undefined;
  }
  return histogramOnLeft && operator === '/'
    ? await divideNativeHistogramByScalarCooperatively(sample.histogram, (right as Extract<PromQLValue, { kind: 'scalar' }>).value, context)
    : await scaleSupportedHistogram(left, right, sample, histogramOnLeft, context);
}

function scaleSupportedHistogram(
  left: PromQLValue,
  right: PromQLValue,
  sample: Extract<PromQLVectorSample, { kind: 'histogram' }>,
  histogramOnLeft: boolean,
  context: PromQLQueryContext,
): Promise<NativeHistogram> {
  let factor = Number.NaN;
  if (histogramOnLeft && right.kind === 'scalar') {factor = right.value;}
  else if (left.kind === 'scalar') {factor = left.value;}
  return scaleNativeHistogramCooperatively(sample.histogram, factor, context);
}

export class PromQLCooperativeSelectorService {
  constructor(private readonly runtime: PromQLCooperativeSelectorContext) {}

async evaluateSelectorCooperatively(
    expression: SelectorExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    context.checkTimeout();
    const selectorTimestamp = this.runtime.subqueries.resolveAtTimestamp(expression.at, timestamp, context) - expression.offsetMs;
    const progress: SelectorProgress = { processed: 0 };
    if (expression.rangeMs !== undefined) {
      return this.evaluateRangeSelectorCooperatively(expression, timestamp, selectorTimestamp, context, progress);
    }
    if (expression.rangeModifier === 'smoothed') {
      return this.evaluateSmoothedSelectorCooperatively(expression, timestamp, selectorTimestamp, context, progress);
    }
    return this.evaluateInstantSelectorCooperatively(expression, selectorTimestamp, context, progress);
  }

selectorWorkNeedsYield(context: PromQLQueryContext, progress: SelectorProgress): boolean {
  progress.processed += 1;
  if ((progress.processed & 1_023) !== 0) {return false;}
  context.checkTimeout();
  return true;
}

async evaluateRangeSelectorCooperatively(
  expression: SelectorExpression,
  timestamp: number,
  selectorTimestamp: number,
  context: PromQLQueryContext,
  progress: SelectorProgress,
): Promise<PromQLValue> {
    const start = selectorTimestamp - expression.rangeMs!;
    const selectStart = start - (expression.rangeModifier === undefined ? 0 : context.lookbackDeltaMs);
    const selectEnd = selectorTimestamp
      + (expression.rangeModifier === 'smoothed' ? context.lookbackDeltaMs : 0);
    const cached = this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorWindow(expression, timestamp, context);
    if (cached !== undefined) {
      context.checkTimeout(true);
      return matrix(cached);
    }
    const selected = await this.runtime.subqueries.selectRangeCooperatively(
      context.storage ?? this.runtime.state.storage,
      expression.matchers,
      { start: selectStart, end: selectEnd },
      context,
    );
    context.checkTimeout(true);
    const filtered: TimeSeries[] = [];
    let selectedCount = 0;
    for (const item of selected) {
      const samples: Sample[] = [];
      const source = context.histogramStatsSelectors?.has(expression)
        ? await histogramStatsRangeSamplesCooperatively(item.samples, context)
        : item.samples;
      for (const sample of source) {
        if (this.selectorWorkNeedsYield(context, progress)) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        if (sample.timestamp > selectStart && sample.timestamp <= selectEnd) {
          samples.push(sample);
          selectedCount += 1;
        }
      }
      if (samples.length > 0) {filtered.push({ labels: item.labels, samples });}
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    context.checkTimeout(true);
    return matrix(filtered);
  }

async evaluateSmoothedSelectorCooperatively(
  expression: SelectorExpression,
  timestamp: number,
  selectorTimestamp: number,
  context: PromQLQueryContext,
  progress: SelectorProgress,
): Promise<PromQLValue> {
    const start = selectorTimestamp - context.lookbackDeltaMs;
    const end = selectorTimestamp + context.lookbackDeltaMs;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      throw new RangeError('Smoothed selector time window exceeds the safe timestamp range');
    }
    const selected = await this.runtime.subqueries.selectRangeCooperatively(
      context.storage ?? this.runtime.state.storage,
      expression.matchers,
      { start, end },
      context,
    );
    context.checkTimeout(true);
    let selectedCount = 0;
    const samples: PromQLVectorSample[] = [];
    for (const item of selected) {
      if (this.selectorWorkNeedsYield(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      selectedCount += item.samples.length;
      const sample = await this.smoothedSelectorSample(item, expression,
        selectorTimestamp, timestamp, context);
      if (sample) {samples.push(sample);}
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    context.checkTimeout(true);
    return vector(samples);
  }

async smoothedSelectorSample(
  item: TimeSeries,
  expression: SelectorExpression,
  selectorTimestamp: number,
  timestamp: number,
  context: PromQLQueryContext,
): Promise<PromQLVectorSample | undefined> {
  const work = findSmoothedSamples(
    item, expression, selectorTimestamp, context,
  );
  let step = work.next();
  while (!step.done) {
    await yieldToEventLoop();
    context.checkTimeout();
    step = work.next();
  }
  const selection = step.value;
  if (!selection) {return undefined;}
  if (selection.kind === 'single') {
    return singleSmoothedSample(selection.sample, timestamp, selection.carried);
  }
  const { previous, next } = selection;
  if (selection.kind === 'float') {
    return {
      labels: item.labels, timestamp,
      value: interpolateFloatPoints(
        selection.previous, selection.next, selectorTimestamp, false,
      ),
    };
  }
  const histogram = await interpolateNativeHistogramCooperatively(
    selection.previous, selection.next,
    (selectorTimestamp - previous.timestamp)
      / (next.timestamp - previous.timestamp),
    smoothedHistogramIsCounter(selection.previous, selection.next),
    false, context);
  return histogram
    ? { kind: 'histogram', labels: item.labels, timestamp, histogram }
    : undefined;
}

async evaluateInstantSelectorCooperatively(
  expression: SelectorExpression,
  selectorTimestamp: number,
  context: PromQLQueryContext,
  progress: SelectorProgress,
): Promise<PromQLValue> {
    const storage = context.storage ?? this.runtime.state.storage;
    let selected = await this.runtime.subqueries.selectInstantCooperatively(
      storage,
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
      const history = await this.runtime.subqueries.selectRangeCooperatively(
        storage, expression.matchers, {
          start: Math.max(
            Number.MIN_SAFE_INTEGER,
            selectorTimestamp - context.lookbackDeltaMs,
          ),
          end: selectorTimestamp,
        }, context,
      );
      selected = await histogramStatsInstantSamplesCooperatively(
        selected, history, context,
      );
    }
    const samples: PromQLVectorSample[] = [];
    for (const sample of selected) {
      if (this.selectorWorkNeedsYield(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      samples.push(isNativeHistogramSample(sample) ? sample
        : instantSelectorSample(sample));
    }
    context.checkTimeout(true);
    return vector(samples);
  }

async evaluateBinaryCooperatively(
    operator: string,
    useBool: boolean,
    left: PromQLValue,
    right: PromQLValue,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching?: VectorMatching,
    position?: string,
  ): Promise<PromQLValue> {
    if (left.kind === 'vector' && right.kind === 'vector') {
      return this.runtime.cooperativeVectorBinary.evaluateVectorVectorBinaryCooperatively(
        operator,
        useBool,
        left,
        right,
        timestamp,
        context,
        vectorMatching,
        position,
      );
    }
    if (vectorMatching === undefined
      && ((left.kind === 'vector' && right.kind === 'scalar')
        || (left.kind === 'scalar' && right.kind === 'vector'))) {
      return this.evaluateScalarVectorBinaryCooperatively(operator, useBool, left, right, timestamp, context);
    }
    return this.runtime.binaryEvaluation.evaluateBinary(
      operator, useBool, left, right, timestamp, context, vectorMatching,
      position,
    );
  }

async evaluateScalarVectorBinaryCooperatively(
    operator: string,
    useBool: boolean,
    left: PromQLValue,
    right: PromQLValue,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLVector> {
    let vectorInput: PromQLVector | undefined;
    if (left.kind === 'vector') {
      vectorInput = left;
    } else if (right.kind === 'vector') {
      vectorInput = right;
    }
    if (!vectorInput) {throw new TypeError('Expected one vector and one scalar');}
    const results: PromQLVectorSample[] = [];
    const keys = new Set<string>();
    for (let index = 0; index < vectorInput.samples.length; index += 1) {
      const sample = vectorInput.samples[index]!;
      if (isNativeHistogramSample(sample)) {
        const result = await applyHistogramScalarOperation(
          operator,
          left,
          right,
          sample,
          context,
          this.runtime.state.enableDelayedNameRemoval,
          this.runtime.state.enableTypeAndUnitLabels,
        );
        appendUniqueBinaryResult(results, keys, result);
      } else {
        const sampleVector = vector([sample]);
        const evaluated = left.kind === 'vector'
          ? this.runtime.binaryEvaluation.evaluateBinary(operator, useBool, sampleVector, right, timestamp, context)
          : this.runtime.binaryEvaluation.evaluateBinary(operator, useBool, left, sampleVector, timestamp, context);
        if (evaluated.kind === 'vector') {
          for (const result of evaluated.samples) {
            appendUniqueBinaryResult(results, keys, result);
          }
        }
      }
      if ((index + 1) % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    return vector(results);
  }
}
