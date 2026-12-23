import type { Expression, SelectorExpression } from '../ast.js';
import type { PromQLQueryContext } from './engine-query-cost.js';

// Functions that only need the count and sum of a histogram, or that do not
// look at sample values at all, and that return floats.
const statisticsFunctions = new Set([
  'histogram_count', 'histogram_sum', 'histogram_avg',
  'timestamp', 'start_timestamp', 'absent',
]);
// Functions that may sit between a selector and a statistics function without
// requiring buckets: they pass histograms through, combine them using only
// count and sum, or only look at timestamps and labels.
const passthroughFunctions = new Set([
  'rate', 'increase', 'irate', 'delta', 'idelta',
  'sum_over_time', 'avg_over_time', 'first_over_time', 'last_over_time',
  'count_over_time', 'present_over_time', 'absent_over_time',
  'ts_of_first_over_time', 'ts_of_last_over_time',
  'label_replace', 'label_join', 'sort_by_label', 'sort_by_label_desc',
  'info',
]);
const passthroughAggregations = new Set([
  'sum', 'avg', 'count', 'group', 'limitk', 'limit_ratio',
]);
// Adding or subtracting histograms depends on counter reset hints, so those
// operators need the buckets, as do comparisons and trimming.
const passthroughBinaryOperators = new Set(['*', '/', 'and', 'or', 'unless']);

type Decision = 'statistics' | 'complete';

// Match the selectors for which Prometheus decodes only histogram statistics.
// The nearest ancestor that is not a known passthrough decides: a statistics
// function allows skipping buckets, and anything else needs them. Any
// subquery in the path needs the buckets for counter reset detection.
export function collectHistogramStatsSelectors(
  expression: Expression,
): ReadonlySet<SelectorExpression> {
  const statistics = new Set<SelectorExpression>();
  const complete = new Set<SelectorExpression>();
  const visit = (
    node: Expression, decision: Decision, subquery: boolean,
  ): void => {
    switch (node.kind) {
      case 'selector':
        (decision === 'statistics' && !subquery ? statistics : complete)
          .add(node);
        break;
      case 'subquery':
        visit(node.expression, decision, true);
        break;
      case 'call': {
        let next = decision;
        if (statisticsFunctions.has(node.name)) {next = 'statistics';}
        else if (!passthroughFunctions.has(node.name)) {next = 'complete';}
        for (const argument of node.arguments) {
          visit(argument, next, subquery);
        }
        break;
      }
      case 'aggregate': {
        const next = passthroughAggregations.has(node.operator)
          ? decision : 'complete';
        visit(node.expression, next, subquery);
        if (node.parameter) {visit(node.parameter, next, subquery);}
        break;
      }
      case 'binary': {
        const next = passthroughBinaryOperators.has(node.operator)
          ? decision : 'complete';
        visit(node.left, next, subquery);
        visit(node.right, next, subquery);
        break;
      }
      case 'unary':
        visit(node.expression, decision, subquery);
        break;
      case 'number':
      case 'string':
        break;
    }
  };
  visit(expression, 'complete', false);
  for (const selector of complete) {statistics.delete(selector);}
  return statistics;
}

export function withHistogramStatsSelectors(
  context: PromQLQueryContext, expression: Expression,
): PromQLQueryContext {
  const statistics = collectHistogramStatsSelectors(expression);
  return statistics.size === 0 ? context
    : { ...context, histogramStatsSelectors: statistics };
}
