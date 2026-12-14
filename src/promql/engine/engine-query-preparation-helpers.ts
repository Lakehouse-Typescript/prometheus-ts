import type {
  Expression,
  PromQLValue,
  SelectorExpression,
} from '../ast.js';

export type AsyncQueryEvaluationTiming = {
  execQueueTime: number;
  queryPreparationTime: number;
  innerEvalTime: number;
  evaluationStartedAt: number | undefined;
};

export function createAsyncQueryEvaluationTiming(): Readonly<{
  startedAt: number;
  logStartedAt: number;
  timing: AsyncQueryEvaluationTiming;
}> {
  return {
    startedAt: Date.now(),
    logStartedAt: performance.now(),
    timing: {
      execQueueTime: 0,
      queryPreparationTime: 0,
      innerEvalTime: 0,
      evaluationStartedAt: undefined,
    },
  };
}

export type AbsentSelectorFastPathResult = Readonly<{
  remainingTimeoutMs: number;
  result?: PromQLValue;
  releasePreparedSamples?: () => void;
}>;

export function findAbsentSelector(
  expression: Expression,
): SelectorExpression | undefined {
  if (
    expression.kind !== 'call' ||
    expression.name !== 'absent' ||
    expression.arguments.length !== 1
  ) {
    return undefined;
  }
  const selector = expression.arguments[0];
  return selector?.kind === 'selector' &&
    selector.rangeMs === undefined &&
    selector.rangeModifier === undefined &&
    selector.offsetMs === 0 &&
    selector.at === undefined
    ? selector
    : undefined;
}

