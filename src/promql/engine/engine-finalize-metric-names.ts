import type { PromQLMetricNameFinalizationContext } from './engine-runtime.js';
import type { Expression, PromQLValue, PromQLVector, PromQLVectorSample } from '../ast.js';
import { labelsFingerprint, type Label } from '../../model/index.js';
import { type Sample, type TimeSeries } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sortCooperatively } from '../../util/sort.js';
import { finalizedVectorSample, hasDropMetricNameMarker } from './engine-query-context.js';
import { vector, removeMetricName, matrix } from './engine-label-matching.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { evaluateAggregateCooperatively } from './engine-aggregation-cooperative.js';
import { evaluateAggregate } from './engine-aggregation.js';
import { evaluatePromQLExpression } from './engine-expression-evaluator.js';

export class PromQLMetricNameFinalizationService {
  constructor(private readonly runtime: PromQLMetricNameFinalizationContext) {}

finalizeMetricNames(value: PromQLValue): PromQLValue {
    if (value.kind === 'vector') {
      const samples = value.samples.map((sample) => finalizedVectorSample(sample, false, this.runtime.state.enableTypeAndUnitLabels));
      const keys = new Set<string>();
      for (const sample of samples) {
        const key = labelsFingerprint(sample.labels);
        if (keys.has(key)) {throw new TypeError('vector cannot contain metrics with the same labelset');}
        keys.add(key);
      }
      return vector(samples);
    }
    if (value.kind !== 'matrix') {return value;}

    const merged = new Map<string, { labels: readonly Label[]; samples: Sample[] }>();
    for (const item of value.series) {
      const drop = hasDropMetricNameMarker(item) || item.samples.some(hasDropMetricNameMarker);
      const labels = drop ? removeMetricName(item.labels, this.runtime.state.enableTypeAndUnitLabels) : item.labels;
      const key = labelsFingerprint(labels);
      const target = merged.get(key) ?? { labels, samples: [] };
      for (const sample of item.samples) {
        target.samples.push(finalizedVectorSample(sample as PromQLVectorSample, drop, this.runtime.state.enableTypeAndUnitLabels));
      }
      merged.set(key, target);
    }
    const series: TimeSeries[] = [];
    for (const item of merged.values()) {
      item.samples.sort((left, right) => left.timestamp - right.timestamp);
      for (let index = 1; index < item.samples.length; index += 1) {
        if (item.samples[index]?.timestamp === item.samples[index - 1]?.timestamp) {
          throw new TypeError('vector cannot contain metrics with the same labelset');
        }
      }
      series.push({ labels: item.labels, samples: item.samples });
    }
    return matrix(series);
  }

async finalizeMetricNamesCooperatively(
    value: PromQLValue,
    context: PromQLQueryContext,
    reserveResultSample?: (sample: Sample) => void,
  ): Promise<PromQLValue> {
    if (value.kind === 'vector') {return this.finalizeVectorCooperatively(value, context, reserveResultSample);}
    if (value.kind === 'matrix') {return this.finalizeMatrixCooperatively(value.series, context, reserveResultSample);}
    return value;
  }

async finalizeVectorCooperatively(
    value: PromQLVector,
    context: PromQLQueryContext,
    reserveResultSample?: (sample: Sample) => void,
  ): Promise<PromQLVector> {
    const samples: PromQLVectorSample[] = [];
    const keys = new Set<string>();
    for (let index = 0; index < value.samples.length; index += 1) {
      if (index > 0 && index % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const sample = finalizedVectorSample(value.samples[index]!, false, this.runtime.state.enableTypeAndUnitLabels);
      const key = labelsFingerprint(sample.labels);
      if (keys.has(key)) {throw new TypeError('vector cannot contain metrics with the same labelset');}
      keys.add(key);
      reserveResultSample?.(sample);
      samples.push(sample);
    }
    context.checkTimeout(true);
    return vector(samples);
  }

async finalizeMatrixCooperatively(
    source: readonly TimeSeries[],
    context: PromQLQueryContext,
    reserveResultSample?: (sample: Sample) => void,
  ): Promise<PromQLValue> {
    const merged = new Map<string, { labels: readonly Label[]; samples: Sample[] }>();
    const progress = { processedSamples: 0 };
    for (let seriesIndex = 0; seriesIndex < source.length; seriesIndex += 1) {
      if (seriesIndex > 0 && seriesIndex % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      await this.mergeFinalizedSeries(source[seriesIndex]!, merged, context, reserveResultSample, progress);
    }

    const series: TimeSeries[] = [];
    let processedSeries = 0;
    for (const item of merged.values()) {
      if (processedSeries > 0 && processedSeries % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      await this.sortAndValidateFinalizedSeries(item.samples, context);
      series.push({ labels: item.labels, samples: item.samples });
      processedSeries += 1;
    }
    context.checkTimeout(true);
    return matrix(series);
  }

async mergeFinalizedSeries(
    item: TimeSeries,
    merged: Map<string, { labels: readonly Label[]; samples: Sample[] }>,
    context: PromQLQueryContext,
    reserveResultSample: ((sample: Sample) => void) | undefined,
    progress: { processedSamples: number },
  ): Promise<void> {
    const drop = await this.seriesDropsMetricName(item, context, progress);
    const labels = drop ? removeMetricName(item.labels, this.runtime.state.enableTypeAndUnitLabels) : item.labels;
    const key = labelsFingerprint(labels);
    const target = merged.get(key) ?? { labels, samples: [] };
    for (let sampleIndex = 0; sampleIndex < item.samples.length; sampleIndex += 1) {
      await this.checkFinalizationProgress(sampleIndex, context);
      const sample = finalizedVectorSample(
        item.samples[sampleIndex] as PromQLVectorSample,
        drop,
        this.runtime.state.enableTypeAndUnitLabels,
      );
      reserveResultSample?.(sample);
      target.samples.push(sample);
    }
    merged.set(key, target);
  }

async seriesDropsMetricName(
    item: TimeSeries,
    context: PromQLQueryContext,
    progress: { processedSamples: number },
  ): Promise<boolean> {
    if (hasDropMetricNameMarker(item)) {return true;}
    for (const sample of item.samples) {
      if (hasDropMetricNameMarker(sample)) {return true;}
      progress.processedSamples += 1;
      if (progress.processedSamples % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    return false;
  }

async sortAndValidateFinalizedSeries(
    samples: Sample[],
    context: PromQLQueryContext,
  ): Promise<void> {
    await sortCooperatively(samples, (left, right) => left.timestamp - right.timestamp, context.checkTimeout);
    for (let index = 1; index < samples.length; index += 1) {
      if (index % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      if (samples[index]?.timestamp === samples[index - 1]?.timestamp) {
        throw new TypeError('vector cannot contain metrics with the same labelset');
      }
    }
  }

async checkFinalizationProgress(index: number, context: PromQLQueryContext): Promise<void> {
    if (index > 0 && index % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }

evaluateExpression(expression: Expression, timestamp: number, context: PromQLQueryContext): PromQLValue {
    context.checkTimeout();
    const value = this.evaluateExpressionNode(expression, timestamp, context);
    context.checkTimeout(true);
    return value;
  }

async evaluateExpressionAsync(
    expression: Expression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    context.checkTimeout();
    const value = await this.evaluateExpressionAsyncNode(expression, timestamp, context);
    context.checkTimeout(true);
    return value;
  }

async evaluateExpressionAsyncNode(
    expression: Expression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    return Promise.resolve(this.evaluateExpressionUsing(expression, timestamp, context, true));
  }

evaluateExpressionNode(expression: Expression, timestamp: number, context: PromQLQueryContext): PromQLValue {
    const result = this.evaluateExpressionUsing(expression, timestamp, context, false);
    if (result instanceof Promise) {throw new TypeError('Synchronous PromQL evaluation cannot await asynchronous work');}
    return result;
  }

evaluateExpressionUsing(
    expression: Expression,
    timestamp: number,
    context: PromQLQueryContext,
    cooperative: boolean,
  ): PromQLValue | Promise<PromQLValue> {
    return evaluatePromQLExpression(expression, timestamp, context, {
      cooperative,
      enableDelayedNameRemoval: this.runtime.state.enableDelayedNameRemoval,
      enableTypeAndUnitLabels: this.runtime.state.enableTypeAndUnitLabels,
      enablePromQLBinopFillModifiers: this.runtime.state.enablePromQLBinopFillModifiers,
      enableExperimentalFunctions: this.runtime.state.enableExperimentalFunctions,
      evaluateSelector: (selector, at, queryContext) => cooperative
        ? this.runtime.cooperativeSelector.evaluateSelectorCooperatively(selector, at, queryContext)
        : this.runtime.subqueries.evaluateSelector(selector, at, queryContext),
      evaluateSubquery: (subquery, at, queryContext) => cooperative
        ? this.runtime.subqueries.evaluateSubqueryCooperatively(subquery, at, queryContext)
        : this.runtime.subqueries.evaluateSubquery(subquery, at, queryContext),
      evaluateCall: (call, at, queryContext) => cooperative
        ? this.runtime.cooperativeCallEvaluation.evaluateCallCooperatively(call, at, queryContext)
        : this.runtime.callEvaluation.evaluateCall(call, at, queryContext),
      evaluateBinary: (
        operator, useBool, left, right, at, queryContext, matching, position,
      ) => cooperative
        ? this.runtime.cooperativeSelector.evaluateBinaryCooperatively(
          operator, useBool, left, right, at, queryContext, matching, position,
        )
        : this.runtime.binaryEvaluation.evaluateBinary(
          operator, useBool, left, right, at, queryContext, matching, position,
        ),
      evaluateAggregate: (aggregate, input, parameter, at, queryContext, dropTypeAndUnitLabels) => cooperative
        ? evaluateAggregateCooperatively(
          aggregate,
          input,
          parameter,
          at,
          queryContext,
          dropTypeAndUnitLabels,
        )
        : evaluateAggregate(aggregate, input, parameter, at, queryContext, dropTypeAndUnitLabels),
    });
  }
}
