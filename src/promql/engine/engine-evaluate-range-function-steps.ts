import type { PromQLRangeFunctionContext } from './engine-runtime.js';
import type { PromQLVector } from '../ast.js';
import type { RangeFunctionArguments, RangeFunctionResume, RangeFunctionYield } from './engine-range-types.js';
import { evaluateRangeFunctionSteps } from './engine-range-function-dispatch.js';

export class PromQLRangeFunctionService {
  constructor(private readonly runtime: PromQLRangeFunctionContext) {}

*evaluateRangeFunctionSteps(
    ...args: RangeFunctionArguments
  ): Generator<RangeFunctionYield, PromQLVector, RangeFunctionResume> {
    return yield* evaluateRangeFunctionSteps(args, this.runtime.state.enableTypeAndUnitLabels);
  }
}
