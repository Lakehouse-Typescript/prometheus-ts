import type { PromQLCooperativeRangeFunctionContext } from './engine-runtime.js';
import type { PromQLVector } from '../ast.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type RangeFunctionArguments, type RangeFunctionResume } from './engine-range-types.js';
import { meanCooperatively, quantileCooperatively, populationVarianceCompensatedCooperatively, linearRegressionCooperatively } from './engine-statistics.js';
import { nativeHistogramsEqualCooperatively, scaleNativeHistogramCooperatively } from './engine-histogram-operations.js';
import { nativeHistogramHasResetCooperatively, nativeHistogramDifferenceCooperatively, nativeHistogramCounterIncreaseCooperatively, interpolateNativeHistogramCooperatively } from './engine-histogram-counter.js';
import { combineNativeHistogramsCooperatively, reconcileNativeHistogramsCooperatively } from './engine-histogram-cooperative.js';
import {
  compactNativeHistogramCooperatively,
} from './engine-histogram-compaction.js';

export class PromQLCooperativeRangeFunctionService {
  constructor(private readonly runtime: PromQLCooperativeRangeFunctionContext) {}

async evaluateRangeFunctionCooperatively(...args: RangeFunctionArguments): Promise<PromQLVector> {
    const context = args[5];
    const steps = this.runtime.rangeFunction.evaluateRangeFunctionSteps(...args);
    let step = steps.next();
    while (!step.done) {
      const request = step.value;
      if (request.kind === 'checkpoint') {
        let checkpoints = 0;
        while (!step.done && step.value.kind === 'checkpoint') {
          context.checkTimeout();
          step = steps.next();
          checkpoints += 1;
          if (checkpoints % 64 === 0) {
            await yieldToEventLoop();
            context.checkTimeout();
          }
        }
        continue;
      }
      let result: RangeFunctionResume;
      switch (request.kind) {
        case 'mean': result = await meanCooperatively(request.values, context); break;
        case 'quantile': result = await quantileCooperatively(request.q, request.values, context); break;
        case 'variance': result = await populationVarianceCompensatedCooperatively(request.values, context); break;
        case 'regression': result = await linearRegressionCooperatively(request.samples, request.interceptTimestamp, context); break;
        case 'histogram-equal': result = await nativeHistogramsEqualCooperatively(request.left, request.right, context); break;
        case 'histogram-reset':
          result = await nativeHistogramHasResetCooperatively(request.previous, request.current, request.useStartTimestamps, context);
          break;
        case 'histogram-combine':
          result = await combineNativeHistogramsCooperatively(request.histograms, request.average, context);
          break;
        case 'histogram-reconcile': result = await reconcileNativeHistogramsCooperatively(request.histograms, context); break;
        case 'histogram-compact':
          result = await compactNativeHistogramCooperatively(
            request.histogram, context,
          );
          break;
        case 'histogram-difference':
          result = await nativeHistogramDifferenceCooperatively(request.previous, request.current, context);
          break;
        case 'histogram-counter-increase':
          result = await nativeHistogramCounterIncreaseCooperatively(
            request.samples,
            request.useStartTimestamps,
            request.rangeStart,
            context,
          );
          break;
        case 'histogram-scale': result = await scaleNativeHistogramCooperatively(request.histogram, request.factor, context); break;
        case 'histogram-interpolate':
          result = await interpolateNativeHistogramCooperatively(
            request.left,
            request.right,
            request.fraction,
            request.isCounter,
            request.useStartTimestamps,
            context,
          );
          break;
      }
      step = steps.next(result);
    }
    return step.value;
  }
}
