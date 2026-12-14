import type { PromQLCooperativeSelectorContext } from './engine-runtime.js';
import type { PromQLValue, PromQLVector, PromQLVectorSample, SelectorExpression, VectorMatching } from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isNativeHistogramSample, type Sample, type TimeSeries } from '../../model/sample.js';
import { trimNativeHistogramAsync, type NativeHistogram } from '../../model/histogram.js';
import { addQueryAnnotation, queryMetricDescription, type PromQLQueryContext } from './engine-query-cost.js';
import { matrix, vector, removeMetricName } from './engine-label-matching.js';
import { sampleIndexAtOrBefore, sampleIndexAtOrAfter, interpolateFloatPoints } from './engine-histogram-interpolation.js';
import { interpolateNativeHistogramCooperatively } from './engine-histogram-counter.js';
import { sampleWithLabels } from './engine-function-helpers.js';
import { divideNativeHistogramByScalarCooperatively, scaleNativeHistogramCooperatively } from './engine-histogram-operations.js';
import { withDropMetricNameMarker } from './engine-query-context.js';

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
  const labels = delayedNameRemoval ? sample.labels : removeMetricName(sample.labels, enableTypeAndUnitLabels);
  return withDropMetricNameMarker({ ...sample, labels, histogram }, delayedNameRemoval);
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
  const histogram = histogramOnLeft && operator === '/'
    ? await divideNativeHistogramByScalarCooperatively(sample.histogram, (right as Extract<PromQLValue, { kind: 'scalar' }>).value, context)
    : await scaleSupportedHistogram(left, right, sample, histogramOnLeft, context);
  if (!histogram) {
    addQueryAnnotation(
      context,
      'info',
      `PromQL ${operator} omitted ${queryMetricDescription(sample.labels)} because the scaled histogram exceeds the supported bucket population range.`,
    );
  }
  return histogram;
}

function scaleSupportedHistogram(
  left: PromQLValue,
  right: PromQLValue,
  sample: Extract<PromQLVectorSample, { kind: 'histogram' }>,
  histogramOnLeft: boolean,
  context: PromQLQueryContext,
): Promise<NativeHistogram | undefined> {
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
      for (const sample of item.samples) {
        if (this.selectorWorkNeedsYield(context, progress)) {
          await yieldToEventLoop();
          context.checkTimeout();
        }
        if (expression.rangeModifier !== undefined
          || (sample.timestamp > start && sample.timestamp <= selectorTimestamp)) {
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
      const sample = await this.smoothedSelectorSample(item, selectorTimestamp, timestamp, context);
      if (sample) {samples.push(sample);}
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    context.checkTimeout(true);
    return vector(samples);
  }

async smoothedSelectorSample(
  item: TimeSeries,
  selectorTimestamp: number,
  timestamp: number,
  context: PromQLQueryContext,
): Promise<PromQLVectorSample | undefined> {
  const previousIndex = sampleIndexAtOrBefore(item.samples, selectorTimestamp);
  const nextIndex = sampleIndexAtOrAfter(item.samples, selectorTimestamp);
  const previous = item.samples[previousIndex];
  const next = item.samples[nextIndex];
  if (!previous || !next) {return undefined;}
  if (previous.timestamp === next.timestamp) {
    return isNativeHistogramSample(previous)
      ? { ...previous, timestamp }
      : { labels: item.labels, timestamp, value: previous.value };
  }
  if (!isNativeHistogramSample(previous) && !isNativeHistogramSample(next)) {
    return { labels: item.labels, timestamp, value: interpolateFloatPoints(previous, next, selectorTimestamp, false) };
  }
  if (isNativeHistogramSample(previous) && isNativeHistogramSample(next)) {
    const histogram = await interpolateNativeHistogramCooperatively(
      previous,
      next,
      (selectorTimestamp - previous.timestamp) / (next.timestamp - previous.timestamp),
      false,
      false,
      context,
    );
    return histogram ? { kind: 'histogram', labels: item.labels, timestamp, histogram } : undefined;
  }
  return isNativeHistogramSample(previous)
    ? { ...previous, timestamp }
    : { labels: item.labels, timestamp, value: previous.value };
}

async evaluateInstantSelectorCooperatively(
  expression: SelectorExpression,
  selectorTimestamp: number,
  context: PromQLQueryContext,
  progress: SelectorProgress,
): Promise<PromQLValue> {
    const selected = await this.runtime.subqueries.selectInstantCooperatively(
      context.storage ?? this.runtime.state.storage,
      expression.matchers,
      selectorTimestamp,
      context.lookbackDeltaMs,
      context,
    );
    context.checkTimeout(true);
    const samples: PromQLVectorSample[] = [];
    for (const sample of selected) {
      if (this.selectorWorkNeedsYield(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      samples.push(isNativeHistogramSample(sample) ? sample : sampleWithLabels(sample));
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
      );
    }
    if (vectorMatching === undefined
      && ((left.kind === 'vector' && right.kind === 'scalar')
        || (left.kind === 'scalar' && right.kind === 'vector'))) {
      return this.evaluateScalarVectorBinaryCooperatively(operator, useBool, left, right, timestamp, context);
    }
    if (vectorMatching !== undefined) {
      return this.runtime.binaryEvaluation.evaluateBinary(operator, useBool, left, right, timestamp, context, vectorMatching);
    }
    let vectorInput: PromQLVector | undefined;
    if (left.kind === 'vector') {
      vectorInput = left;
    } else if (right.kind === 'vector') {
      vectorInput = right;
    }
    if (!vectorInput) {return this.runtime.binaryEvaluation.evaluateBinary(operator, useBool, left, right, timestamp, context, vectorMatching);}

    const result: PromQLVectorSample[] = [];
    const batchSize = 1_024;
    for (let start = 0; start < vectorInput.samples.length; start += batchSize) {
      if (start > 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const batch = vector(vectorInput.samples.slice(start, start + batchSize));
      const evaluated = left.kind === 'vector'
        ? this.runtime.binaryEvaluation.evaluateBinary(operator, useBool, batch, right, timestamp, context)
        : this.runtime.binaryEvaluation.evaluateBinary(operator, useBool, left, batch, timestamp, context);
      if (evaluated.kind !== 'vector') {
        throw new TypeError('Vector and scalar operations must produce an instant vector');
      }
      result.push(...evaluated.samples);
    }
    return vector(result);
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
        if (result) {results.push(result);}
      } else {
        const sampleVector = vector([sample]);
        const evaluated = left.kind === 'vector'
          ? this.runtime.binaryEvaluation.evaluateBinary(operator, useBool, sampleVector, right, timestamp, context)
          : this.runtime.binaryEvaluation.evaluateBinary(operator, useBool, left, sampleVector, timestamp, context);
        if (evaluated.kind === 'vector') {results.push(...evaluated.samples);}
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
