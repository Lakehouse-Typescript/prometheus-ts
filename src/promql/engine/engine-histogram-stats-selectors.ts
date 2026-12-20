import type { Expression, SelectorExpression } from '../ast.js';
import type { PromQLQueryContext } from './engine-query-cost.js';

const statisticsFunctions = new Set([
  'histogram_count', 'histogram_sum', 'histogram_avg',
  'timestamp', 'start_timestamp', 'absent',
]);
const wholeHistogramFunctions = new Set([
  'histogram_quantile', 'histogram_quantiles', 'histogram_fraction',
  'histogram_stddev', 'histogram_stdvar', 'changes',
]);

// Match the selectors for which Prometheus decodes histogram statistics.
// Subqueries and operations that inspect buckets require complete histograms.
export function collectHistogramStatsSelectors(
  expression: Expression,
): ReadonlySet<SelectorExpression> {
  const statistics = new Set<SelectorExpression>();
  const complete = new Set<SelectorExpression>();
  const visit = (node: Expression, stats: boolean, whole: boolean): void => {
    switch (node.kind) {
      case 'selector':
        (stats && !whole ? statistics : complete).add(node);
        break;
      case 'subquery':
        visit(node.expression, stats, true);
        break;
      case 'call':
        for (const argument of node.arguments) {
          visit(argument, stats || statisticsFunctions.has(node.name),
            whole || wholeHistogramFunctions.has(node.name));
        }
        break;
      case 'aggregate':
        visit(node.expression, stats,
          whole || node.operator === 'count_values');
        if (node.parameter) {visit(node.parameter, stats, whole);}
        break;
      case 'binary': {
        const needsBuckets = ['==', '!=', '</', '>/'].includes(node.operator);
        visit(node.left, stats, whole || needsBuckets);
        visit(node.right, stats, whole || needsBuckets);
        break;
      }
      case 'unary':
        visit(node.expression, stats, whole);
        break;
    }
  };
  visit(expression, false, false);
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
