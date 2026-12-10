import type { PromQLCooperativeCallHandlerCContext } from './engine-runtime.js';
import type { CallExpression, PromQLValue, PromQLVectorSample } from '../ast.js';
import type { TimeSeries } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isNativeHistogramSample } from '../../model/sample.js';
import { type PromQLQueryContext, type CachedRangeSelectorCount } from './engine-query-cost.js';
import { asVector, scalar, asScalar, vector, removeMetricName, histogramFunctionValue, temporalFunctionValue } from './engine-label-matching.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import { nativeHistogramStdvarCooperatively } from './engine-histogram-functions.js';
import { isFloatVectorSample, applyFunctionToValue } from './engine-function-helpers.js';
import { histogramCountAsNumber } from './engine-statistics.js';
import { cooperativeValueFunctionNames } from './engine-duration-hash.js';

export class PromQLCooperativeCallHandlerC {
  constructor(private readonly runtime: PromQLCooperativeCallHandlerCContext) {}

  async handleCooperativeCall12(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (['histogram_count', 'histogram_sum', 'histogram_avg', 'histogram_stdvar', 'histogram_stddev'].includes(name)) {
      const input = asVector(await this.runtime.metricNameFinalization.evaluateExpressionAsync(expression.arguments[0]!, timestamp, context), name);
      const output: PromQLVectorSample[] = [];
      let processed = 0;
      for (const sample of input.samples) {
        if (isNativeHistogramSample(sample)) {
          const count = histogramCountAsNumber(sample.histogram.count);
          const variance = name === 'histogram_stdvar' || name === 'histogram_stddev'
            ? await nativeHistogramStdvarCooperatively(sample.histogram, context)
            : undefined;
          const value = histogramFunctionValue(name, count, sample.histogram.sum, variance);
          output.push(withDropMetricNameMarker({
            labels: this.runtime.state.enableDelayedNameRemoval ? sample.labels : removeMetricName(sample.labels, this.runtime.state.enableTypeAndUnitLabels),
            timestamp,
            value,
          }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample)));
        }
        processed += 1;
        if (processed % 64 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
      return vector(output);
    }
    return undefined;
  }

  async handleCooperativeCall13(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (['end', 'range', 'start', 'step', 'pi', 'time', 'max_of', 'min_of', 'scalar', 'vector'].includes(name)) {
      const args = await this.runtime.cooperativeCallHandlerA.evaluateCooperativeCallArguments(expression, timestamp, context);
      if (['end', 'range', 'start', 'step'].includes(name)) {
        const value = temporalFunctionValue(name, context);
        return scalar(value / 1_000);
      }
      if (name === 'pi') {return scalar(Math.PI);}
      if (name === 'time') {return scalar(timestamp / 1_000);}
      if (name === 'max_of' || name === 'min_of') {
        const left = asScalar(args[0]!, name);
        const right = asScalar(args[1]!, name);
        let useRight = false;
        if (name === 'max_of') {
          useRight = left < right || Number.isNaN(left);
        } else {
          useRight = left > right || Number.isNaN(left);
        }
        return scalar(useRight ? right : left);
      }
      if (name === 'vector') {return vector([{ labels: [], timestamp, value: asScalar(args[0]!, name) }]);}
      const input = asVector(args[0]!, name);
      const sample = input.samples[0];
      return scalar(input.samples.length === 1 && sample && isFloatVectorSample(sample) ? sample.value : Number.NaN);
    }
    return undefined;
  }

  async handleCooperativeCall14(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (cooperativeValueFunctionNames.has(name)) {
      const args = await this.runtime.cooperativeCallHandlerA.evaluateCooperativeCallArguments(expression, timestamp, context);
      if (name === 'round' && args[1] && args[1].kind !== 'scalar') {
        throw new TypeError('round expects a scalar rounding precision');
      }
      if (['clamp_min', 'clamp_max', 'clamp'].includes(name)
        && args.slice(1).some((argument) => argument.kind !== 'scalar')) {
        throw new TypeError(`${name} expects scalar bounds`);
      }
      const input = asVector(args[0]!, name);
      const output: PromQLVectorSample[] = [];
      const batchSize = 1_024;
      for (let start = 0; start < input.samples.length; start += batchSize) {
        if (start > 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const transformed = applyFunctionToValue(
          vector(input.samples.slice(start, start + batchSize)),
          name,
          timestamp,
          args.slice(1),
          this.runtime.state.enableDelayedNameRemoval,
          this.runtime.state.enableTypeAndUnitLabels,
          context.step === 0,
        );
        if (transformed.kind !== 'vector') {throw new TypeError(`${name} expects an instant vector`);}
        output.push(...transformed.samples);
      }
      return vector(output);
    }
    return undefined;
  }

  async handleCooperativeCall15(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue | undefined> {
    const { name } = expression;
    const rangeArgument = expression.arguments[0];
    if ((name !== 'count_over_time' && name !== 'present_over_time') || rangeArgument?.kind !== 'selector') {
      return undefined;
    }
    const rangeMetadata = this.runtime.infoFunction.rangeExpressionMetadata(rangeArgument, timestamp, context);
    if (!rangeMetadata) {throw new TypeError(`${name} expects a range vector`);}
    if (rangeMetadata.rangeModifier !== undefined) {
      throw new TypeError(`${rangeMetadata.rangeModifier} is not supported with ${name}`);
    }
    const cached = this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorCounts(rangeArgument, timestamp, context);
    let counts: readonly CachedRangeSelectorCount[];
    if (cached !== undefined) {
      counts = cached;
    } else {
      const rangeStart = rangeMetadata.rangeEnd - rangeMetadata.rangeMs;
      const selected = await this.runtime.subqueries.selectRangeCooperatively(
        context.storage ?? this.runtime.state.storage,
        rangeArgument.matchers,
        { start: rangeStart, end: rangeMetadata.rangeEnd },
        context,
      );
      context.checkTimeout(true);
      const collected = await this.collectCachedRangeSelectorCounts(selected, rangeStart, rangeMetadata.rangeEnd, context);
      this.runtime.subqueries.consumeSamples(context, collected.selectedCount);
      counts = collected.counts;
    }
    return this.renderRangeSelectorCounts(counts, name, timestamp, context);
  }

  async collectCachedRangeSelectorCounts(
    selected: readonly TimeSeries[],
    rangeStart: number,
    rangeEnd: number,
    context: PromQLQueryContext,
  ): Promise<{ counts: CachedRangeSelectorCount[]; selectedCount: number }> {
    const counts: CachedRangeSelectorCount[] = [];
    let selectedCount = 0;
    let processedSamples = 0;
    for (const item of selected) {
      let count = 0;
      for (const sample of item.samples) {
        processedSamples += 1;
        if (processedSamples % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
        if (sample.timestamp > rangeStart && sample.timestamp <= rangeEnd) {count += 1;}
      }
      selectedCount += count;
      if (count > 0) {counts.push({ labels: item.labels, count });}
    }
    return { counts, selectedCount };
  }

  async renderRangeSelectorCounts(
    counts: readonly CachedRangeSelectorCount[],
    name: 'count_over_time' | 'present_over_time',
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    const result: PromQLVectorSample[] = [];
    for (let index = 0; index < counts.length; index += 1) {
      if (index > 0 && index % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const item = counts[index]!;
      result.push(withDropMetricNameMarker({
        labels: this.runtime.state.enableDelayedNameRemoval ? item.labels : removeMetricName(item.labels, this.runtime.state.enableTypeAndUnitLabels),
        timestamp,
        value: name === 'present_over_time' ? 1 : item.count,
      }, this.runtime.state.enableDelayedNameRemoval));
    }
    return vector(result);
  }

  async handleCooperativeCall16(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if ((name === 'sum_over_time' || name === 'avg_over_time' || name === 'min_over_time'
      || name === 'max_over_time' || name === 'ts_of_min_over_time' || name === 'ts_of_max_over_time')
      && expression.arguments[0]?.kind === 'selector') {
      const result = await this.runtime.cachedRateCache.evaluateCachedSimpleRangeFunctionCooperatively(
        name,
        expression.arguments[0],
        timestamp,
        context,
      );
      if (result !== undefined) {return result;}
    }
    return undefined;
  }
}
