import type { PromQLCooperativeCallHandlerAContext } from './engine-runtime.js';
import type { CallExpression, PromQLValue, PromQLVectorSample, SelectorExpression } from '../ast.js';
import {
  getLabel, labelsFingerprint, normalizeLabels, type Label,
} from '../../model/index.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isNativeHistogramSample, type FloatSample } from '../../model/sample.js';
import type { Queryable } from '../../storage/interfaces.js';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { asVector, asString, scalar, asScalar, vector, removeMetricName, parseHistogramBucketBound, labelsForAbsent } from './engine-label-matching.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import { nativeHistogramFractionCooperatively } from './engine-histogram-functions.js';
import {
  annotateNativeHistogramInfo, histogramInputPosition,
  prepareHistogramCallCooperatively,
} from './engine-histogram-call-input.js';
import { formatHistogramQuantileLabel } from './engine-call-utils.js';

export class PromQLCooperativeCallHandlerA {
  constructor(private readonly runtime: PromQLCooperativeCallHandlerAContext) {}

  async evaluateCooperativeCallArguments(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
    rangeOverride?: Readonly<{ argumentIndex: number; value: PromQLValue }>,
  ): Promise<PromQLValue[]> {
    const values: PromQLValue[] = [];
    for (let index = 0; index < expression.arguments.length; index += 1) {
      if (rangeOverride?.argumentIndex === index) {
        values.push(rangeOverride.value);
      } else {
        values.push(
          await this.runtime.metricNameFinalization.evaluateExpressionAsync(
            expression.arguments[index]!,
            timestamp,
            context,
          ),
        );
      }
    }
    return values;
  }

  async handleCooperativeCall01(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'info') {return this.runtime.infoFunction.evaluateInfoCooperatively(expression, timestamp, context);}
    return undefined;
  }

  async handleCooperativeCall02(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'histogram_quantile') {
      const values = await this.evaluateCooperativeCallArguments(
        expression, timestamp, context,
      );
      const args = await prepareHistogramCallCooperatively(
        expression, values, context,
        this.runtime.state.enableDelayedNameRemoval,
      );
      return this.runtime.histogramQuantile.histogramQuantileCooperatively(
        args,
        timestamp,
        context,
        this.runtime.state.enableDelayedNameRemoval,
        this.runtime.state.enableTypeAndUnitLabels,
      );
    }
    return undefined;
  }

  async handleCooperativeCall03(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'histogram_quantiles') {
      const values = await this.evaluateCooperativeCallArguments(
        expression, timestamp, context,
      );
      const args = await prepareHistogramCallCooperatively(
        expression, values, context,
        this.runtime.state.enableDelayedNameRemoval,
      );
      const input = asVector(args[0]!, name);
      const labelName = asString(args[1]!, name);
      const results: PromQLVectorSample[] = [];
      let processed = 0;
      for (const quantileValue of args.slice(2)) {
        const quantileScalar = scalar(asScalar(quantileValue, name));
        const quantileResult = await this.runtime.histogramQuantile.histogramQuantileCooperatively(
          [quantileScalar, input],
          timestamp,
          context,
          this.runtime.state.enableDelayedNameRemoval,
          this.runtime.state.enableTypeAndUnitLabels,
        );
        for (const sample of quantileResult.samples) {
          const labels = new Map(sample.labels.map(({ name: label, value }) => [label, value]));
          labels.set(labelName,
            formatHistogramQuantileLabel(quantileScalar.value));
          results.push(withDropMetricNameMarker({
            labels: normalizeLabels([...labels].map(([label, value]) => ({ name: label, value }))),
            timestamp,
            value: sample.value,
          }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample)));
          processed += 1;
          if (processed % 1_024 === 0) {
            context.checkTimeout();
            await yieldToEventLoop();
            context.checkTimeout();
          }
        }
      }
      return vector(results);
    }
    return undefined;
  }

  async handleCooperativeCall04(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'histogram_fraction') {
      const values = await this.evaluateCooperativeCallArguments(
        expression, timestamp, context,
      );
      const args = await prepareHistogramCallCooperatively(
        expression, values, context,
        this.runtime.state.enableDelayedNameRemoval,
      );
      const lower = asScalar(args[0]!, name);
      const upper = asScalar(args[1]!, name);
      const input = asVector(args[2]!, name);
      const groups = new Map<string, {
        labels: readonly Label[];
        buckets: { upperBound: number; count: number }[];
      }>();
      const results: PromQLVectorSample[] = [];
      let processed = 0;
      for (const sample of input.samples) {
        if (isNativeHistogramSample(sample)) {
          const fraction = await nativeHistogramFractionCooperatively(lower, upper, sample.histogram, context);
          if (fraction.hasNaNObservations) {
            annotateNativeHistogramInfo(context, sample.labels,
              histogramInputPosition(input), 'fraction');
          }
          results.push(withDropMetricNameMarker({
            labels: this.runtime.state.enableDelayedNameRemoval ? sample.labels : removeMetricName(sample.labels, this.runtime.state.enableTypeAndUnitLabels),
            timestamp,
            value: fraction.value,
          }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample)));
        } else {
          this.addClassicHistogramFractionBucket(sample, groups);
        }
        processed += 1;
        if (processed % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
      for (const group of groups.values()) {
        results.push(withDropMetricNameMarker({
          labels: group.labels,
          timestamp,
          value: await this.runtime.infoFunction.classicHistogramFractionCooperatively(lower, upper, group.buckets, context),
        }, this.runtime.state.enableDelayedNameRemoval));
        processed += 1;
        if (processed % 512 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
      return vector(results);
    }
    return undefined;
  }

  addClassicHistogramFractionBucket(
    sample: FloatSample,
    groups: Map<string, { labels: readonly Label[]; buckets: { upperBound: number; count: number }[] }>,
  ): void {
    const boundText = getLabel(sample.labels, 'le');
    if (boundText === undefined) {return;}
    const upperBound = parseHistogramBucketBound(boundText);
    if (Number.isNaN(upperBound)) {return;}
    const bucketLabels = normalizeLabels(sample.labels.filter(({ name }) => name !== 'le'));
    const key = labelsFingerprint(bucketLabels);
    const group = groups.get(key) ?? {
      labels: normalizeLabels(this.runtime.state.enableDelayedNameRemoval
        ? bucketLabels
        : removeMetricName(bucketLabels, this.runtime.state.enableTypeAndUnitLabels)),
      buckets: [],
    };
    group.buckets.push({ upperBound, count: sample.value });
    groups.set(key, group);
  }

  async handleCooperativeCall05(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue | undefined> {
    const { name } = expression;
if (name === 'absent') {
      const input = await this.runtime.metricNameFinalization.evaluateExpressionAsync(expression.arguments[0]!, timestamp, context);
      if (input.kind !== 'vector') {throw new TypeError('absent expects an instant vector');}
      return input.samples.length > 0
        ? vector([])
        : vector([{ labels: labelsForAbsent(expression.arguments[0]!, this.runtime.state.enableTypeAndUnitLabels), timestamp, value: 1 }]);
    }
    return undefined;
  }

  async handleCooperativeCall06(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue | undefined> {
    const { name } = expression;
    if (name !== 'absent_over_time') {return undefined;}
    const argument = expression.arguments[0]!;
    const rangeMetadata = this.runtime.infoFunction.rangeExpressionMetadata(argument, timestamp, context);
    if (!rangeMetadata) {throw new TypeError('absent_over_time requires a range vector argument');}
    if (rangeMetadata.rangeModifier !== undefined) {
      throw new TypeError(`absent_over_time does not support the ${rangeMetadata.rangeModifier} modifier`);
    }
    const hasSamples = argument.kind === 'selector' && argument.rangeMs !== undefined
      ? await this.hasSamplesInSelectorRange(
        argument,
        rangeMetadata.rangeEnd - rangeMetadata.rangeMs,
        rangeMetadata.rangeEnd,
        timestamp,
        context,
      )
      : await this.hasSamplesInRangeValue(argument, timestamp, context);
    return hasSamples
      ? vector([])
      : vector([{ labels: labelsForAbsent(argument, this.runtime.state.enableTypeAndUnitLabels), timestamp, value: 1 }]);
  }

  async hasSamplesInSelectorRange(
    argument: SelectorExpression,
    rangeStart: number,
    rangeEnd: number,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<boolean> {
    const cached = this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorWindow(argument, timestamp, context, false);
    if (cached !== undefined) {return cached.some((series) => series.samples.length > 0);}
    const storage = context.storage ?? this.runtime.state.storage;
    if (storage.iterateRawRange) {
      return this.hasSamplesFromRawRange(storage, argument, rangeStart, rangeEnd, context);
    }
    return this.hasSamplesFromSelectedRange(storage, argument, rangeStart, rangeEnd, context);
  }

  async hasSamplesFromRawRange(
    storage: Queryable,
    argument: SelectorExpression,
    rangeStart: number,
    rangeEnd: number,
    context: PromQLQueryContext,
  ): Promise<boolean> {
    if (!storage.iterateRawRange) {return false;}
    let processed = 0;
    for await (const series of storage.iterateRawRange(argument.matchers, { start: rangeStart, end: rangeEnd }, context)) {
      for (const sample of series.samples) {
        if (!sample.stale && sample.timestamp > rangeStart && sample.timestamp <= rangeEnd) {return true;}
        processed += 1;
        if (processed % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
    }
    return false;
  }

  async hasSamplesFromSelectedRange(
    storage: Queryable,
    argument: SelectorExpression,
    rangeStart: number,
    rangeEnd: number,
    context: PromQLQueryContext,
  ): Promise<boolean> {
    const series = storage.selectRange(argument.matchers, { start: rangeStart, end: rangeEnd }, context);
    let processed = 0;
    for (const item of series) {
      for (const sample of item.samples) {
        if (sample.timestamp > rangeStart && sample.timestamp <= rangeEnd) {return true;}
        processed += 1;
        if (processed % 1_024 === 0) {
          context.checkTimeout();
          await yieldToEventLoop();
          context.checkTimeout();
        }
      }
    }
    return false;
  }

  async hasSamplesInRangeValue(
    argument: CallExpression['arguments'][number],
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<boolean> {
    const input = await this.runtime.metricNameFinalization.evaluateExpressionAsync(argument, timestamp, context);
    if (input.kind !== 'matrix') {throw new TypeError('absent_over_time requires a range vector argument');}
    let hasSamples = false;
    let processed = 0;
    for (const series of input.series) {
      if (series.samples.length > 0) {hasSamples = true;}
      processed += 1;
      if (processed % 512 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    return hasSamples;
  }

}
