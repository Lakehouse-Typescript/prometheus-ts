import type { Expression } from '../ast.js';
import { callPosition, isSortCall } from '../expression-position.js';
import {
  addQueryAnnotation, type PromQLQueryContext,
} from './engine-query-cost.js';

export function annotateRangeSortCalls(
  expression: Expression, context: PromQLQueryContext,
): void {
  if (context.start === context.end) {return;}
  switch (expression.kind) {
    case 'call':
      if (isSortCall(expression.name)) {
        addQueryAnnotation(context, 'warning',
          'PromQL warning: sort is ineffective for range queries '
          + 'since results are always ordered by labels '
          + `(${callPosition(expression)})`);
      }
      for (const argument of expression.arguments) {
        annotateRangeSortCalls(argument, context);
      }
      break;
    case 'aggregate':
      annotateRangeSortCalls(expression.expression, context);
      if (expression.parameter) {
        annotateRangeSortCalls(expression.parameter, context);
      }
      break;
    case 'binary':
      annotateRangeSortCalls(expression.left, context);
      annotateRangeSortCalls(expression.right, context);
      break;
    case 'unary':
    case 'subquery':
      annotateRangeSortCalls(expression.expression, context);
      break;
    case 'selector':
    case 'number':
    case 'string':
      break;
  }
}
