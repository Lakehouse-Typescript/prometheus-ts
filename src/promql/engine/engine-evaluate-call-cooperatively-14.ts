import type { PromQLCooperativeCallEvaluationContext } from './engine-runtime.js';
import type { CallExpression, PromQLValue, PromQLVectorSample } from '../ast.js';
import { getPromQLFunctionDefinition } from '../functions.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type PromQLQueryContext } from './engine-query-cost.js';
import { validateFunctionArity, scalar, asScalar, vector, matrix } from './engine-label-matching.js';
import { rangeFunctionNames } from './engine-duration-hash.js';

type CooperativeCallHandler = (
  expression: CallExpression,
  timestamp: number,
  context: PromQLQueryContext,
) => Promise<PromQLValue | undefined>;

export class PromQLCooperativeCallEvaluationService {
  private readonly cooperativeCallHandlers: readonly CooperativeCallHandler[];

  constructor(private readonly runtime: PromQLCooperativeCallEvaluationContext) {
    this.cooperativeCallHandlers = [
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerA.handleCooperativeCall01(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerA.handleCooperativeCall02(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerA.handleCooperativeCall03(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerA.handleCooperativeCall04(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerA.handleCooperativeCall05(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerA.handleCooperativeCall06(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerB.handleCooperativeCall07(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerB.handleCooperativeCall08(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerB.handleCooperativeCall09(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerB.handleCooperativeCall10(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerB.handleCooperativeCall11(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerC.handleCooperativeCall12(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerC.handleCooperativeCall13(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerC.handleCooperativeCall14(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerC.handleCooperativeCall15(expression, timestamp, context),
      (expression, timestamp, context) => this.runtime.cooperativeCallHandlerC.handleCooperativeCall16(expression, timestamp, context),
    ];
  }

async evaluateCallCooperatively(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): Promise<PromQLValue> {
    const { name } = expression;
    validateFunctionArity(name, expression.arguments.length);
    const functionDefinition = getPromQLFunctionDefinition(name)!;
    if (functionDefinition.experimental && !this.runtime.state.enableExperimentalFunctions) {
      throw new TypeError(`${name} requires the promql-experimental-functions feature`);
    }
    const cachedRateCall = context.rangeEvaluation?.rateCalls?.get(expression)
      ?? context.rangeEvaluation?.rateCall;
    if (cachedRateCall?.expression === expression) {
      return this.runtime.cachedRateCalls.evaluateCachedRateRangeCooperatively(cachedRateCall, timestamp, context);
    }
    const cachedRegressionCall = context.rangeEvaluation?.regressionCalls?.get(expression);
    if (cachedRegressionCall) {
      return this.runtime.cachedRateCache.evaluateCachedRegressionRangeFunctionCooperatively(cachedRegressionCall, timestamp, context);
    }
    const cachedSimpleRangeCall = context.rangeEvaluation?.simpleRangeCall;
    if (cachedSimpleRangeCall?.expression === expression) {
      const value = await this.runtime.cachedRateCache.evaluateCachedSimpleRangeFunctionCooperatively(
        cachedSimpleRangeCall.name,
        cachedSimpleRangeCall.selector,
        timestamp,
        context,
        cachedSimpleRangeCall.aggregate,
      );
      if (value !== undefined) {return value;}
    }

    

    for (const handler of this.cooperativeCallHandlers) {
      const result = await handler(expression, timestamp, context);
      if (result !== undefined) {return result;}
    }



    

    

    

    

    

    

    

    

    

    

    

    

    

    

    

    if (!rangeFunctionNames.has(name)) {return this.runtime.metricNameFinalization.evaluateExpression(expression, timestamp, context);}

    
    
    
    
    
    
    
    
    
    
    

    
    
    
    
    return this.evaluateRangeFunctionCallCooperatively(expression, timestamp, context);
  }

  async evaluateRangeFunctionCallCooperatively(expression: CallExpression, timestamp: number, context: PromQLQueryContext): Promise<PromQLValue> {
    const { name } = expression;
const args = await this.runtime.cooperativeCallHandlerA.evaluateCooperativeCallArguments(expression, timestamp, context);
const rangeArgumentIndex = name === 'quantile_over_time' ? 1 : 0;
const input = args[rangeArgumentIndex]!;
if (input.kind !== 'matrix') {throw new TypeError(`${name} expects a range vector`);}
const rangeArgument = expression.arguments[rangeArgumentIndex]!;
const rangeMetadata = this.runtime.infoFunction.rangeExpressionMetadata(rangeArgument, timestamp, context);
if (!rangeMetadata) {throw new TypeError(`${name} expects a range vector`);}
const { rangeMs, rangeEnd, rangeModifier } = rangeMetadata;
if (rangeModifier !== undefined) {
      const supported = rangeModifier === 'anchored'
        ? ['changes', 'delta', 'increase', 'rate', 'resets']
        : ['delta', 'increase', 'rate'];
      if (!supported.includes(name)) {throw new TypeError(`${rangeModifier} is not supported with ${name}`);}
    }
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
      const evaluated = await this.runtime.cooperativeRangeFunction.evaluateRangeFunctionCooperatively(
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
        this.runtime.state.enableTypeAndUnitLabels,
      );
      result.push(...evaluated.samples);
    }
return vector(result);
  }
}
