import type { PromQLCooperativeCallHandlerBContext } from './engine-runtime.js';
import type { CallExpression, PromQLValue, PromQLVectorSample } from '../ast.js';
import { getLabel } from '../../model/index.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type FloatSample } from '../../model/sample.js';
import { sortCooperatively } from '../../util/sort.js';
import {
  labelTransformationCache,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import {
  asVector, asString, vector, removeMetricName, compareNaturalStrings,
  compareLabels, dateFunctions,
} from './engine-label-matching.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import {
  comparePrometheusFloatValues,
  isFloatVectorSample,
} from './engine-function-helpers.js';

export class PromQLCooperativeCallHandlerB {
  constructor(private readonly runtime: PromQLCooperativeCallHandlerBContext) {}

  async handleCooperativeCall07(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'sort' || name === 'sort_desc') {
      const input = asVector(await this.runtime.metricNameFinalization.evaluateExpressionAsync(expression.arguments[0]!, timestamp, context), name);
      const samples: FloatSample[] = [];
      let processed = 0;
      for (const sample of input.samples) {
        if (isFloatVectorSample(sample)) {samples.push(sample);}
        processed += 1;
        if (processed % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
      if (context.step === 0) {
        const descending = name === 'sort_desc';
        await sortCooperatively(samples,
          (left, right) => (
            comparePrometheusFloatValues(
              left.value, right.value, descending,
            )
          ),
          context.checkTimeout,
        );
      }
      return vector(samples);
    }
    return undefined;
  }

  async handleCooperativeCall08(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'sort_by_label' || name === 'sort_by_label_desc') {
      const args = await this.runtime.cooperativeCallHandlerA.evaluateCooperativeCallArguments(expression, timestamp, context);
      const input = asVector(args[0]!, name);
      if (context.step !== 0) {return input;}
      const labelNames = args.slice(1).map((argument) => asString(argument, name));
      const direction = name === 'sort_by_label' ? 1 : -1;
      const samples = [...input.samples];
      await sortCooperatively(samples, (left, right) => {
        for (const labelName of labelNames) {
          const comparison = compareNaturalStrings(
            getLabel(left.labels, labelName) ?? '',
            getLabel(right.labels, labelName) ?? '',
          );
          if (comparison !== 0) {return comparison * direction;}
        }
        return compareLabels(left.labels, right.labels) * direction;
      }, context.checkTimeout);
      return vector(samples);
    }
    return undefined;
  }

  async handleCooperativeCall09(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'label_replace' || name === 'label_join') {
      const args = await this.runtime.cooperativeCallHandlerA.evaluateCooperativeCallArguments(expression, timestamp, context);
      const input = asVector(args[0]!, name);
      const output: PromQLVectorSample[] = [];
      const batchSize = 1_024;
      for (let start = 0; start < Math.max(1, input.samples.length);
        start += batchSize) {
        if (start > 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const batchArgs = [vector(input.samples.slice(start, start + batchSize)), ...args.slice(1)];
        const transformed =
          name === 'label_replace'
            ? this.runtime.histogramQuantile.labelReplace(
                batchArgs,
                timestamp,
                this.runtime.state.enableDelayedNameRemoval,
                labelTransformationCache(context),
                context,
              )
            : this.runtime.histogramQuantile.labelJoin(
                batchArgs,
                timestamp,
                this.runtime.state.enableDelayedNameRemoval,
                labelTransformationCache(context),
                context,
              );
        output.push(...transformed.samples);
      }
      return vector(output);
    }
    return undefined;
  }

  async handleCooperativeCall10(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (Object.hasOwn(dateFunctions, name)) {
      const args = await this.runtime.cooperativeCallHandlerA.evaluateCooperativeCallArguments(expression, timestamp, context);
      const input = args.length === 0
        ? vector([{ labels: [], timestamp, value: timestamp / 1_000 }])
        : asVector(args[0]!, name);
      const dateFunction = dateFunctions[name]!;
      const output: PromQLVectorSample[] = [];
      let processed = 0;
      for (const sample of input.samples) {
        if (isFloatVectorSample(sample)) {
          const date = new Date(Math.floor(sample.value) * 1_000);
          output.push(withDropMetricNameMarker({
            labels: this.runtime.state.enableDelayedNameRemoval ? sample.labels : removeMetricName(sample.labels, this.runtime.state.enableTypeAndUnitLabels),
            timestamp,
            value: Number.isNaN(date.getTime()) ? Number.NaN : dateFunction(date),
          }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample)));
        }
        processed += 1;
        if (processed % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
      return vector(output);
    }
    return undefined;
  }

  async handleCooperativeCall11(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'timestamp' || name === 'start_timestamp') {
      const argument = expression.arguments[0]!;
      if (name === 'start_timestamp'
        && (!context.useStartTimestamps || argument.kind !== 'selector' || argument.rangeMs !== undefined)) {
        return vector([]);
      }
      const input = asVector(await this.runtime.metricNameFinalization.evaluateExpressionAsync(argument, timestamp, context), name);
      const output: PromQLVectorSample[] = [];
      for (let index = 0; index < input.samples.length; index += 1) {
        if (index > 0 && index % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
        const sample = input.samples[index]!;
        const value = name === 'timestamp' ? sample.timestamp / 1_000 : (sample.startTimestamp ?? 0) / 1_000;
        output.push(withDropMetricNameMarker({
          labels: this.runtime.state.enableDelayedNameRemoval ? sample.labels : removeMetricName(sample.labels, this.runtime.state.enableTypeAndUnitLabels),
          timestamp,
          value,
        }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample)));
      }
      return vector(output);
    }
    return undefined;
  }
}
