import type { PromQLCallEvaluationContext } from './engine-runtime.js';
import type { CallExpression, PromQLMatrix, PromQLValue, PromQLVectorSample, SelectorExpression } from '../ast.js';
import { getPromQLFunctionDefinition } from '../functions.js';
import { isNativeHistogramSample, type TimeSeries } from '../../model/sample.js';
import type { Label } from '../../model/index.js';
import {
  addQueryAnnotation,
  labelTransformationCache,
  queryMetricDescription,
  type PromQLQueryContext,
  type CachedRangeSelectorCount,
  type CachedSimpleRangeFunctionName,
} from './engine-query-cost.js';
import { validateFunctionArity, temporalFunctionValue, scalar, vector, labelsForAbsent, removeMetricName, asVector, histogramFunctionValue, asScalar, dateFunctions, asString } from './engine-label-matching.js';
import { withDropMetricNameMarker, hasDropMetricNameMarker } from './engine-query-context.js';
import { histogramCountAsNumber } from './engine-statistics.js';
import { nativeHistogramStdvar, nativeHistogramFraction, classicHistogramFraction } from './engine-histogram-functions.js';
import { isFloatVectorSample, applyFunctionToValue } from './engine-function-helpers.js';
import { rangeFunctionNames } from './engine-duration-hash.js';
import {
  addClassicHistogramFractionBucket,
  appendHistogramQuantileLabels,
  compareSamplesByLabel,
  countSamplesInRange,
  hasSamplesInRange,
  isCachedSimpleRangeFunction,
  isClampFunction,
  isHistogramSummaryFunction,
  isRangeCountFunction,
  isTemporalFunction,
  validateRangeModifier,
} from './engine-call-utils.js';

export class PromQLCallEvaluationService {
  constructor(private readonly runtime: PromQLCallEvaluationContext) {}

evaluateCall(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    context.checkTimeout();
    this.validateCall(expression);
    const cached = this.evaluateCachedCall(expression, timestamp, context);
    if (cached !== undefined) {return cached;}
    const special = this.evaluateSpecialCall(expression, timestamp, context);
    return special ?? this.evaluateCallArguments(expression, timestamp, context);
  }

validateCall(expression: CallExpression): void {
    validateFunctionArity(expression.name, expression.arguments.length);
    const definition = getPromQLFunctionDefinition(expression.name)!;
    if (definition.experimental && !this.runtime.state.enableExperimentalFunctions) {
      throw new TypeError(`${expression.name} requires the promql-experimental-functions feature`);
    }
  }

evaluateCachedCall(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue | undefined {
    const rateCall = context.rangeEvaluation?.rateCalls?.get(expression) ?? context.rangeEvaluation?.rateCall;
    if (rateCall?.expression === expression) {return this.runtime.cachedRateCalls.evaluateCachedRateRange(rateCall, timestamp, context);}
    const regressionCall = context.rangeEvaluation?.regressionCalls?.get(expression);
    if (regressionCall) {return this.runtime.cachedRateCache.evaluateCachedRegressionRangeFunction(regressionCall, timestamp, context);}
    const simpleCall = context.rangeEvaluation?.simpleRangeCall;
    if (simpleCall?.expression !== expression) {return undefined;}
    return this.runtime.cachedRateCache.evaluateCachedSimpleRangeFunction(
      simpleCall.name,
      simpleCall.selector,
      timestamp,
      context,
      simpleCall.aggregate,
    );
  }

evaluateSpecialCall(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue | undefined {
    const { name } = expression;
    if (isTemporalFunction(name)) {return scalar(temporalFunctionValue(name, context) / 1_000);}
    if (name === 'absent') {return this.evaluateAbsent(expression, timestamp, context);}
    if (name === 'absent_over_time') {return this.evaluateAbsentOverTime(expression, timestamp, context);}
    if (name === 'timestamp') {return this.evaluateTimestamp(expression, timestamp, context);}
    if (name === 'start_timestamp') {return this.evaluateStartTimestamp(expression, timestamp, context);}
    if (name === 'info') {return this.runtime.infoFunction.evaluateInfo(expression, timestamp, context);}
    if (isHistogramSummaryFunction(name)) {return this.evaluateHistogramSummary(expression, timestamp, context);}
    if (name === 'changes') {
      const cached = this.evaluateCachedChanges(expression, timestamp, context);
      if (cached !== undefined) {return cached;}
    }
    if (isRangeCountFunction(name) && expression.arguments[0]?.kind === 'selector') {
      return this.evaluateRangeCount(expression, timestamp, context);
    }
    if (isCachedSimpleRangeFunction(expression) && expression.arguments[0]?.kind === 'selector') {
      return this.evaluateSelectorRangeCall(expression, timestamp, context);
    }
    return undefined;
  }

  evaluateCachedChanges(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue | undefined {
    const selector = expression.arguments[0];
    if (
      selector?.kind !== 'selector' ||
      selector.rangeMs === undefined ||
      selector.rangeModifier !== undefined
    ) {
      return undefined;
    }
    const counts =
      this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorChanges(
        selector,
        timestamp,
        context,
      );
    if (counts === undefined) {return undefined;}
    return vector(counts.map((item) => withDropMetricNameMarker({
      labels: this.metricOutputLabels(item.labels),
      timestamp,
      value: item.count,
    }, this.runtime.state.enableDelayedNameRemoval)));
  }

evaluateAbsent(expression: CallExpression, timestamp: number, context: PromQLQueryContext): PromQLValue {
    const argument = expression.arguments[0]!;
    const input = this.runtime.metricNameFinalization.evaluateExpression(argument, timestamp, context);
    if (input.kind !== 'vector') {throw new TypeError('absent expects an instant vector');}
    return input.samples.length > 0
      ? vector([])
      : vector([{ labels: labelsForAbsent(argument, this.runtime.state.enableTypeAndUnitLabels), timestamp, value: 1 }]);
  }

evaluateAbsentOverTime(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const argument = expression.arguments[0]!;
    const metadata = this.runtime.infoFunction.rangeExpressionMetadata(argument, timestamp, context);
    if (!metadata) {throw new TypeError('absent_over_time requires a range vector argument');}
    if (metadata.rangeModifier !== undefined) {
      throw new TypeError(`absent_over_time does not support the ${metadata.rangeModifier} modifier`);
    }
    const hasSamples = argument.kind === 'selector' && argument.rangeMs !== undefined
      ? this.hasSelectorRangeSamples(argument, metadata.rangeEnd - metadata.rangeMs, metadata.rangeEnd, timestamp, context)
      : this.hasMatrixSamples(this.runtime.metricNameFinalization.evaluateExpression(argument, timestamp, context) as PromQLMatrix, context);
    return hasSamples
      ? vector([])
      : vector([{ labels: labelsForAbsent(argument, this.runtime.state.enableTypeAndUnitLabels), timestamp, value: 1 }]);
  }

hasSelectorRangeSamples(
    selector: SelectorExpression,
    rangeStart: number,
    rangeEnd: number,
    timestamp: number,
    context: PromQLQueryContext,
  ): boolean {
    const cached = this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorWindow(selector, timestamp, context, false);
    if (cached !== undefined) {
      context.checkTimeout(true);
      return cached.length > 0;
    }
    const series = (context.storage ?? this.runtime.state.storage).selectRange(selector.matchers, { start: rangeStart, end: rangeEnd }, context);
    context.checkTimeout(true);
    return hasSamplesInRange(series, rangeStart, rangeEnd, context);
  }

hasMatrixSamples(input: PromQLMatrix, context: PromQLQueryContext): boolean {
    return input.series.some((series) => {
      context.checkTimeout();
      return series.samples.length > 0;
    });
  }

evaluateTimestamp(expression: CallExpression, timestamp: number, context: PromQLQueryContext): PromQLValue {
    const argument = expression.arguments[0]!;
    if (argument.kind === 'selector' && argument.rangeMs === undefined) {
      const selected = (context.storage ?? this.runtime.state.storage).selectInstant(
        argument.matchers,
        this.runtime.subqueries.resolveAtTimestamp(argument.at, timestamp, context) - argument.offsetMs,
        context.lookbackDeltaMs,
        context,
      );
      context.checkTimeout(true);
      return vector(selected.map((sample) => this.timestampSample(sample, timestamp, context)));
    }
    const input = asVector(this.runtime.metricNameFinalization.evaluateExpression(argument, timestamp, context), expression.name);
    return vector(input.samples.map((sample) => this.timestampSample(sample, timestamp, context)));
  }

evaluateStartTimestamp(expression: CallExpression, timestamp: number, context: PromQLQueryContext): PromQLValue {
    const argument = expression.arguments[0]!;
    if (!context.useStartTimestamps || argument.kind !== 'selector' || argument.rangeMs !== undefined) {return vector([]);}
    const input = asVector(this.runtime.metricNameFinalization.evaluateExpression(argument, timestamp, context), expression.name);
    return vector(input.samples.map((sample) => {
      context.checkTimeout();
      return withDropMetricNameMarker({
        labels: this.metricOutputLabels(sample.labels),
        timestamp,
        value: (sample.startTimestamp ?? 0) / 1_000,
      }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample));
    }));
  }

timestampSample(sample: PromQLVectorSample, timestamp: number, context: PromQLQueryContext): PromQLVectorSample {
    context.checkTimeout();
    return withDropMetricNameMarker({
      labels: this.metricOutputLabels(sample.labels),
      timestamp,
      value: sample.timestamp / 1_000,
    }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample));
  }

metricOutputLabels(labels: readonly Label[]): readonly Label[] {
    return this.runtime.state.enableDelayedNameRemoval ? labels : removeMetricName(labels, this.runtime.state.enableTypeAndUnitLabels);
  }

evaluateHistogramSummary(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const input = asVector(this.runtime.metricNameFinalization.evaluateExpression(expression.arguments[0]!, timestamp, context), expression.name);
    const results: PromQLVectorSample[] = [];
    for (const sample of input.samples) {
      if (!isNativeHistogramSample(sample)) {continue;}
      const count = histogramCountAsNumber(sample.histogram.count);
      const variance = expression.name === 'histogram_stdvar' || expression.name === 'histogram_stddev'
        ? nativeHistogramStdvar(sample.histogram)
        : undefined;
      results.push(withDropMetricNameMarker({
        labels: this.metricOutputLabels(sample.labels),
        timestamp,
        value: histogramFunctionValue(expression.name, count, sample.histogram.sum, variance),
      }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample)));
    }
    return vector(results);
  }

evaluateRangeCount(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const argument = expression.arguments[0]!;
    if (argument.kind !== 'selector') {throw new TypeError(`${expression.name} expects a range vector`);}
    const selector = argument;
    const metadata = this.runtime.infoFunction.rangeExpressionMetadata(selector, timestamp, context);
    if (!metadata) {throw new TypeError(`${expression.name} expects a range vector`);}
    if (metadata.rangeModifier !== undefined) {
      throw new TypeError(`${metadata.rangeModifier} is not supported with ${expression.name}`);
    }
    const counts = this.rangeSelectorCounts(selector, metadata.rangeEnd - metadata.rangeMs, metadata.rangeEnd, timestamp, context);
    return vector(counts.map((item) => withDropMetricNameMarker({
      labels: this.metricOutputLabels(item.labels),
      timestamp,
      value: expression.name === 'present_over_time' ? 1 : item.count,
    }, this.runtime.state.enableDelayedNameRemoval)));
  }

rangeSelectorCounts(
    selector: SelectorExpression,
    rangeStart: number,
    rangeEnd: number,
    timestamp: number,
    context: PromQLQueryContext,
  ): readonly CachedRangeSelectorCount[] {
    const cached = this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorCounts(selector, timestamp, context);
    if (cached !== undefined) {return cached;}
    const selected = (context.storage ?? this.runtime.state.storage).selectRange(selector.matchers, { start: rangeStart, end: rangeEnd }, context);
    context.checkTimeout(true);
    return this.countSamplesBySeries(selected, rangeStart, rangeEnd, context);
  }

countSamplesBySeries(
    series: readonly TimeSeries[],
    rangeStart: number,
    rangeEnd: number,
    context: PromQLQueryContext,
  ): CachedRangeSelectorCount[] {
    const collected: CachedRangeSelectorCount[] = [];
    let selectedCount = 0;
    for (const item of series) {
      context.checkTimeout();
      const count = countSamplesInRange(item.samples, rangeStart, rangeEnd, context);
      selectedCount += count;
      if (count > 0) {collected.push({ labels: item.labels, count });}
    }
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    return collected;
  }

evaluateSelectorRangeCall(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue | undefined {
    const selector = expression.arguments[0];
    if (selector?.kind !== 'selector') {return undefined;}
    return this.runtime.cachedRateCache.evaluateCachedSimpleRangeFunction(expression.name as CachedSimpleRangeFunctionName, selector, timestamp, context);
  }

evaluateCallArguments(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const { name, arguments: callArguments } = expression;
    const args = callArguments.map((argument) => (
      this.runtime.metricNameFinalization.evaluateExpression(
        argument, timestamp, context,
      )
    ));
    if (name === 'pi') {return scalar(Math.PI);}
    if (name === 'max_of' || name === 'min_of') {return this.evaluateScalarExtrema(name, args);}
    if (name === 'time') {return scalar(timestamp / 1_000);}
    if (dateFunctions[name]) {return this.evaluateDateFunction(name, args, timestamp);}
    if (name === 'vector') {return vector([{ labels: [], timestamp, value: asScalar(args[0]!, name) }]);}
    if (name === 'scalar') {return this.evaluateScalarFunction(args[0]!);}
    if (name === 'sort_by_label' || name === 'sort_by_label_desc') {return this.evaluateSortByLabel(name, args, context);}
    if (name === 'label_replace') {
      return this.runtime.histogramQuantile.labelReplace(
        args,
        timestamp,
        this.runtime.state.enableDelayedNameRemoval,
        labelTransformationCache(context),
      );
    }
    if (name === 'label_join') {
      return this.runtime.histogramQuantile.labelJoin(
        args,
        timestamp,
        this.runtime.state.enableDelayedNameRemoval,
        labelTransformationCache(context),
      );
    }
    if (name === 'histogram_quantile') {return this.evaluateHistogramQuantile(args, timestamp, context);}
    if (name === 'histogram_quantiles') {return this.evaluateHistogramQuantiles(args, timestamp, context);}
    if (name === 'histogram_fraction') {return this.evaluateHistogramFraction(args, timestamp, context);}
    if (rangeFunctionNames.has(name)) {return this.evaluateRangeFunctionCall(expression, args, timestamp, context);}
    return this.applyGenericFunction(name, args, timestamp, context);
  }

evaluateScalarExtrema(name: string, args: readonly PromQLValue[]): PromQLValue {
    const left = asScalar(args[0]!, name);
    const right = asScalar(args[1]!, name);
    const useRight = name === 'max_of' ? left < right || Number.isNaN(left) : left > right || Number.isNaN(left);
    return scalar(useRight ? right : left);
  }

evaluateDateFunction(name: string, args: readonly PromQLValue[], timestamp: number): PromQLValue {
    const dateFunction = dateFunctions[name]!;
    const input = args.length === 0 ? vector([{ labels: [], timestamp, value: timestamp / 1_000 }]) : asVector(args[0]!, name);
    return vector(input.samples.flatMap((sample) => {
      if (isNativeHistogramSample(sample)) {return [];}
      const date = new Date(Math.floor(sample.value) * 1_000);
      return [withDropMetricNameMarker({
        labels: this.metricOutputLabels(sample.labels),
        timestamp,
        value: Number.isNaN(date.getTime()) ? Number.NaN : dateFunction(date),
      }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample))];
    }));
  }

evaluateScalarFunction(value: PromQLValue): PromQLValue {
    const input = asVector(value, 'scalar');
    const sample = input.samples[0];
    return scalar(input.samples.length === 1 && sample && isFloatVectorSample(sample) ? sample.value : Number.NaN);
  }

evaluateSortByLabel(name: string, args: readonly PromQLValue[], context: PromQLQueryContext): PromQLValue {
    const input = asVector(args[0]!, name);
    if (context.step !== 0) {return input;}
    const labelNames = args.slice(1).map((argument) => asString(argument, name));
    const direction = name === 'sort_by_label' ? 1 : -1;
    return vector([...input.samples].sort((left, right) => compareSamplesByLabel(left, right, labelNames, direction)));
  }

evaluateHistogramQuantile(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    return this.runtime.histogramQuantile.histogramQuantile(args, timestamp, context, this.runtime.state.enableDelayedNameRemoval, this.runtime.state.enableTypeAndUnitLabels);
  }

evaluateHistogramQuantiles(args: readonly PromQLValue[], timestamp: number, context: PromQLQueryContext): PromQLValue {
    const input = asVector(args[0]!, 'histogram_quantiles');
    const labelName = asString(args[1]!, 'histogram_quantiles');
    const results: PromQLVectorSample[] = [];
    for (const quantileValue of args.slice(2)) {
      const quantileScalar = scalar(asScalar(quantileValue, 'histogram_quantiles'));
      const quantileResult = this.runtime.histogramQuantile.histogramQuantile(
        [quantileScalar, input], timestamp, context, this.runtime.state.enableDelayedNameRemoval, this.runtime.state.enableTypeAndUnitLabels,
      );
      appendHistogramQuantileLabels(results, quantileResult.samples, labelName, quantileScalar.value, timestamp, this.runtime.state.enableDelayedNameRemoval);
    }
    return vector(results);
  }

evaluateHistogramFraction(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const lower = asScalar(args[0]!, 'histogram_fraction');
    const upper = asScalar(args[1]!, 'histogram_fraction');
    const input = asVector(args[2]!, 'histogram_fraction');
    const groups = new Map<string, { labels: readonly Label[]; buckets: { upperBound: number; count: number }[] }>();
    const results: PromQLVectorSample[] = [];
    for (const sample of input.samples) {
      this.appendHistogramFractionSample(sample, lower, upper, timestamp, context, groups, results);
    }
    for (const group of groups.values()) {
      results.push(withDropMetricNameMarker({
        labels: group.labels,
        timestamp,
        value: classicHistogramFraction(lower, upper, group.buckets),
      }, this.runtime.state.enableDelayedNameRemoval));
    }
    return vector(results);
  }

appendHistogramFractionSample(
    sample: PromQLVectorSample,
    lower: number,
    upper: number,
    timestamp: number,
    context: PromQLQueryContext,
    groups: Map<string, { labels: readonly Label[]; buckets: { upperBound: number; count: number }[] }>,
    results: PromQLVectorSample[],
  ): void {
    if (isNativeHistogramSample(sample)) {
      const fraction = nativeHistogramFraction(lower, upper, sample.histogram);
      if (fraction.hasNaNObservations) {
        addQueryAnnotation(context, 'info', `PromQL histogram_fraction counted only bucketed observations for ${queryMetricDescription(sample.labels)} because NaN observations are not assigned to buckets.`);
      }
      results.push(withDropMetricNameMarker({
        labels: this.metricOutputLabels(sample.labels),
        timestamp,
        value: fraction.value,
      }, this.runtime.state.enableDelayedNameRemoval || hasDropMetricNameMarker(sample)));
      return;
    }
    addClassicHistogramFractionBucket(groups, sample, this.runtime.state.enableDelayedNameRemoval, this.runtime.state.enableTypeAndUnitLabels);
  }

evaluateRangeFunctionCall(
    expression: CallExpression,
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const name = expression.name;
    const rangeArgumentIndex = name === 'quantile_over_time' ? 1 : 0;
    const input = args[rangeArgumentIndex]!;
    if (input.kind !== 'matrix') {throw new TypeError(`${name} expects a range vector`);}
    const rangeArgument = expression.arguments[rangeArgumentIndex]!;
    const metadata = this.runtime.infoFunction.rangeExpressionMetadata(rangeArgument, timestamp, context)!;
    validateRangeModifier(name, metadata.rangeModifier);
    return this.runtime.infoFunction.evaluateRangeFunction(
      name,
      input,
      timestamp,
      metadata.rangeEnd,
      metadata.rangeMs,
      context,
      this.rangeFunctionParameters(name, args),
      context.useStartTimestamps,
      context.checkTimeout,
      metadata.rangeModifier,
      context.lookbackDeltaMs,
      this.runtime.state.enableDelayedNameRemoval,
      this.runtime.state.enableTypeAndUnitLabels,
    );
  }

rangeFunctionParameters(name: string, args: readonly PromQLValue[]): number[] {
    if (name === 'quantile_over_time') {return [asScalar(args[0]!, name)];}
    if (name === 'predict_linear') {return [asScalar(args[1]!, name)];}
    if (name === 'integral') {return [asScalar(args[1] ?? scalar(2), name)];}
    if (name === 'double_exponential_smoothing') {return [asScalar(args[1]!, name), asScalar(args[2]!, name)];}
    return [];
  }

applyGenericFunction(
    name: string,
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const value = args[0]!;
    if (name === 'round' && args[1] && args[1].kind !== 'scalar') {
      throw new TypeError('round expects a scalar rounding precision');
    }
    if (isClampFunction(name) && args.slice(1).some((argument) => argument.kind !== 'scalar')) {
      throw new TypeError(`${name} expects scalar bounds`);
    }
    const parameters = name === 'round' || isClampFunction(name) ? args.slice(1) : undefined;
    return applyFunctionToValue(
      value,
      name,
      timestamp,
      parameters,
      this.runtime.state.enableDelayedNameRemoval,
      this.runtime.state.enableTypeAndUnitLabels,
      context.step === 0,
    );
  }
}

