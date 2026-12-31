import { consumeCooperativeStepsAsync } from '../../util/cooperative.js';
import type { PromQLCooperativeCallEvaluationContext } from './engine-runtime.js';
import { argumentPosition, rangePosition } from '../expression-position.js';
import type {
  CallExpression,
  PromQLValue,
  PromQLVectorSample,
} from '../ast.js';
import { getPromQLFunctionDefinition } from '../functions.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  type CachedRangeSelectorSeries,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import { annotateInvalidQuantile } from './engine-query-cost.js';
import {
  validateFunctionArity,
  scalar,
  asScalar,
  asVector,
  vector,
  matrix,
  removeMetricName,
} from './engine-label-matching.js';
import { rangeFunctionNames } from './engine-duration-hash.js';
import { isRangeEndpoint } from './engine-range-function-basic.js';
import { validateRangeModifier } from './engine-call-utils.js';
import {
  quantileCooperatively,
  quantileSelectInPlace,
} from './engine-statistics.js';
import type { Sample } from '../../model/sample.js';

type CooperativeCallHandler = (
  expression: CallExpression,
  timestamp: number,
  context: PromQLQueryContext,
) => Promise<PromQLValue | undefined>;

function advanceCachedQuantileRange(
  series: readonly CachedRangeSelectorSeries[],
  rangeStart: number,
  rangeEnd: number,
  context: PromQLQueryContext,
): number {
  let selectedCount = 0;
  for (const item of series) {
    context.checkTimeout();
    while (
      item.endIndex < item.samples.length &&
      item.samples[item.endIndex]!.timestamp <= rangeEnd
    ) {
      item.endIndex += 1;
    }
    while (
      item.startIndex < item.endIndex &&
      item.samples[item.startIndex]!.timestamp <= rangeStart
    ) {
      item.startIndex += 1;
    }
    selectedCount += item.endIndex - item.startIndex;
  }
  return selectedCount;
}

async function cachedQuantileValue(
  quantile: number,
  item: CachedRangeSelectorSeries,
  values: number[],
  context: PromQLQueryContext,
): Promise<number> {
  const sampleCount = item.endIndex - item.startIndex;
  values.length = sampleCount;
  let processedSamples = 0;
  let checkpoints = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    values[index] = (
      item.samples[item.startIndex + index] as Extract<
        Sample,
        { value: number }
      >
    ).value;
    processedSamples += 1;
    if (processedSamples % 1_024 !== 0) {
      continue;
    }
    context.checkTimeout();
    checkpoints += 1;
    if (checkpoints % 64 !== 0) {
      continue;
    }
    await yieldToEventLoop();
    context.checkTimeout();
  }
  context.checkTimeout();
  return sampleCount <= 64
    ? quantileSelectInPlace(quantile, values)
    : quantileCooperatively(quantile, values, context);
}

export class PromQLCooperativeCallEvaluationService {
  private readonly cooperativeCallHandlers: readonly CooperativeCallHandler[];

  constructor(
    private readonly runtime: PromQLCooperativeCallEvaluationContext,
  ) {
    this.cooperativeCallHandlers = [
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerA.handleCooperativeCall01(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerA.handleCooperativeCall02(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerA.handleCooperativeCall03(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerA.handleCooperativeCall04(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerA.handleCooperativeCall05(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerA.handleCooperativeCall06(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerB.handleCooperativeCall07(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerB.handleCooperativeCall08(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerB.handleCooperativeCall09(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerB.handleCooperativeCall10(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerB.handleCooperativeCall11(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerC.handleCooperativeCall12(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerC.handleCooperativeCall13(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerC.handleCooperativeCall14(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerC.handleCooperativeCall15(
          expression,
          timestamp,
          context,
        ),
      (expression, timestamp, context) =>
        this.runtime.cooperativeCallHandlerC.handleCooperativeCall16(
          expression,
          timestamp,
          context,
        ),
    ];
  }

  private validateCall(expression: CallExpression): void {
    const { name } = expression;
    validateFunctionArity(name, expression.arguments.length);
    const functionDefinition = getPromQLFunctionDefinition(name)!;
    if (
      functionDefinition.experimental &&
      !this.runtime.state.enableExperimentalFunctions
    ) {
      throw new TypeError(
        `${name} requires the promql-experimental-functions feature`,
      );
    }
  }

  private async evaluateTimestampCall(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    const argument = expression.arguments[0]!;
    const selected =
      argument.kind === 'selector' && argument.rangeMs === undefined
        ? await this.runtime.subqueries.selectInstantCooperatively(
            context.storage ?? this.runtime.state.storage,
            argument.matchers,
            this.runtime.subqueries.resolveAtTimestamp(
              argument.at,
              timestamp,
              context,
            ) - argument.offsetMs,
            context.lookbackDeltaMs,
            context,
          )
        : undefined;
    const input =
      selected ??
      asVector(
        await this.runtime.metricNameFinalization.evaluateExpressionAsync(
          argument,
          timestamp,
          context,
        ),
        expression.name,
      ).samples;
    const samples: PromQLVectorSample[] = [];
    for (let index = 0; index < input.length; index += 1) {
      if (index > 0 && index % 1_024 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
      }
      const sample = input[index]!;
      samples.push(
        this.runtime.callEvaluation.timestampSample(
          selected ? sample : { ...sample, timestamp },
          timestamp,
          context,
        ),
      );
    }
    return vector(samples);
  }

  private async evaluateCachedCall(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue | undefined> {
    const cachedRateCall =
      context.rangeEvaluation?.rateCalls?.get(expression) ??
      context.rangeEvaluation?.rateCall;
    if (cachedRateCall?.expression === expression) {
      return this.runtime.cachedRateCalls.evaluateCachedRateRangeCooperatively(
        cachedRateCall,
        timestamp,
        context,
      );
    }

    const cachedRegressionCall =
      context.rangeEvaluation?.regressionCalls?.get(expression);
    if (cachedRegressionCall) {
      return this.runtime.cachedRateCache
        .evaluateCachedRegressionRangeFunctionCooperatively(
        cachedRegressionCall,
        timestamp,
        context,
      );
    }

    const cachedSimpleRangeCall = context.rangeEvaluation?.simpleRangeCall;
    if (cachedSimpleRangeCall?.expression === expression) {
      const value =
        await this.runtime.cachedRateCache
          .evaluateCachedSimpleRangeFunctionCooperatively(
          cachedSimpleRangeCall.name,
          cachedSimpleRangeCall.selector,
          timestamp,
          context,
          cachedSimpleRangeCall.aggregate,
        );
      if (value !== undefined) {
        return value;
      }
    }

    if (expression.name === 'quantile_over_time') {
      const cachedQuantile = await this.evaluateCachedQuantileOverTime(
        expression,
        timestamp,
        context,
      );
      if (cachedQuantile !== undefined) {
        return cachedQuantile;
      }
    }

    if (isRangeEndpoint(expression.name)) {
      return consumeCooperativeStepsAsync(
        this.runtime.cachedRangeSelectorWindow.cachedRangeEndpointSteps(
          expression.name, expression.arguments[0], timestamp, context,
        ),
        context.signal,
      );
    }

    if (expression.name === 'changes') {
      return consumeCooperativeStepsAsync(
        this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorChangesSteps(
          expression.arguments[0], timestamp, context,
        ),
        context.signal,
      );
    }

    return undefined;
  }

  private async evaluateUncachedCall(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    for (const handler of this.cooperativeCallHandlers) {
      const result = await handler(expression, timestamp, context);
      if (result !== undefined) {
        return result;
      }
    }

    if (!rangeFunctionNames.has(expression.name)) {
      return this.runtime.metricNameFinalization.evaluateExpression(
        expression,
        timestamp,
        context,
      );
    }

    return this.evaluateRangeFunctionCallCooperatively(
      expression,
      timestamp,
      context,
    );
  }

  async evaluateCallCooperatively(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    this.validateCall(expression);
    if (expression.name === 'timestamp') {
      return this.evaluateTimestampCall(expression, timestamp, context);
    }

    const cached = await this.evaluateCachedCall(
      expression,
      timestamp,
      context,
    );
    if (cached !== undefined) {
      return cached;
    }

    return this.evaluateUncachedCall(expression, timestamp, context);
  }

  async evaluateCachedQuantileOverTime(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue | undefined> {
    if (
      expression.name !== 'quantile_over_time' ||
      this.runtime.state.enableDelayedNameRemoval
    ) {
      return undefined;
    }
    const quantileArgument = expression.arguments[0];
    const rangeArgument = expression.arguments[1];
    if (
      quantileArgument?.kind !== 'number' ||
      rangeArgument?.kind !== 'selector' ||
      rangeArgument.rangeMs === undefined ||
      rangeArgument.rangeModifier !== undefined
    ) {
      return undefined;
    }
    const cached = context.rangeEvaluation?.rangeSelectors?.get(rangeArgument);
    if (!cached || cached.containsHistograms) {
      return undefined;
    }
    const bounds = this.runtime.cachedRateBounds.rangeSelectorBounds(
      rangeArgument,
      timestamp,
      context,
    );
    if (!bounds) {
      return undefined;
    }

    const selectedCount = advanceCachedQuantileRange(
      cached.series,
      bounds.rangeStart,
      bounds.rangeEnd,
      context,
    );
    this.runtime.subqueries.consumeSamples(context, selectedCount);
    if (selectedCount === 0) {
      return vector([]);
    }
    const quantile = quantileArgument.value;
    annotateInvalidQuantile(context, quantile);
    const values: number[] = [];
    const result: PromQLVectorSample[] = [];
    for (
      let seriesIndex = 0;
      seriesIndex < cached.series.length;
      seriesIndex += 1
    ) {
      const item = cached.series[seriesIndex]!;
      context.checkTimeout();
      const sampleCount = item.endIndex - item.startIndex;
      if (sampleCount === 0) {
        continue;
      }
      const value = await cachedQuantileValue(quantile, item, values, context);
      result.push({
        labels: removeMetricName(
          item.labels,
        ),
        timestamp,
        value,
      });
    }
    return vector(result);
  }

  async evaluateRangeFunctionCallCooperatively(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    const { name } = expression;
    const rangeArgumentIndex = name === 'quantile_over_time' ? 1 : 0;
    const rangeArgumentExpression = expression.arguments[rangeArgumentIndex];
    let rangeOverride:
      Readonly<{ argumentIndex: number; value: PromQLValue }> | undefined;
    if (
      rangeArgumentExpression?.kind === 'selector' &&
      rangeArgumentExpression.rangeMs !== undefined &&
      rangeArgumentExpression.rangeModifier === undefined
    ) {
      const cachedWindow =
        this.runtime.cachedRangeSelectorWindow.cachedRangeSelectorWindowView(
          rangeArgumentExpression,
          timestamp,
          context,
        );
      if (cachedWindow !== undefined) {
        rangeOverride = {
          argumentIndex: rangeArgumentIndex,
          value: matrix(cachedWindow),
        };
      }
    }
    const args =
      await this.runtime.cooperativeCallHandlerA
        .evaluateCooperativeCallArguments(
        expression,
        timestamp,
        context,
        rangeOverride,
      );
    const input = args[rangeArgumentIndex]!;
    if (input.kind !== 'matrix') {
      throw new TypeError(`${name} expects a range vector`);
    }
    const rangeArgument = expression.arguments[rangeArgumentIndex]!;
    const rangeMetadata = this.runtime.infoFunction.rangeExpressionMetadata(
      rangeArgument,
      timestamp,
      context,
    );
    if (!rangeMetadata) {
      throw new TypeError(`${name} expects a range vector`);
    }
    const { rangeMs, rangeEnd, rangeModifier } = rangeMetadata;
    validateRangeModifier(name, rangeModifier);
    let functionParameters: number[] = [];
    if (name === 'quantile_over_time') {
      functionParameters = [asScalar(args[0]!, name)];
    } else if (name === 'predict_linear') {
      functionParameters = [asScalar(args[1]!, name)];
    } else if (name === 'integral') {
      functionParameters = [asScalar(args[1] ?? scalar(2), name)];
    } else if (name === 'double_exponential_smoothing') {
      functionParameters = [asScalar(args[1]!, name), asScalar(args[2]!, name)];
    }
    const result: PromQLVectorSample[] = [];
    const seriesBatchSize = 1_024;
    for (let start = 0; start < input.series.length; start += seriesBatchSize) {
      if (start > 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const batch = matrix(input.series.slice(start, start + seriesBatchSize));
      const evaluated =
        await this.runtime.cooperativeRangeFunction
          .evaluateRangeFunctionCooperatively(
          name,
          batch,
          timestamp,
          rangeEnd,
          rangeMs,
          context,
          functionParameters,
          context.useStartTimestamps,
          context.checkTimeout,
          rangeModifier,
          context.lookbackDeltaMs,
          this.runtime.state.enableDelayedNameRemoval,
          name === 'integral'
            ? argumentPosition(expression, 1) : rangePosition(expression),
        );
      result.push(...evaluated.samples);
    }
    return vector(result);
  }
}
