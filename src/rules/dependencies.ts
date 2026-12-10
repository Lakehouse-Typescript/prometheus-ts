import { matchesLabelValue } from '../model/labels.js';
import type { Expression, SelectorExpression } from '../promql/ast.js';
import { parsePromQL } from '../promql/parser.js';
import type { Rule } from './parser.js';

export type RuleEvaluationBatch = readonly number[];

function visitSelectors(expression: Expression, visit: (selector: SelectorExpression) => void): void {
  switch (expression.kind) {
    case 'selector':
      visit(expression);
      return;
    case 'subquery':
      visitSelectors(expression.expression, visit);
      return;
    case 'unary':
      visitSelectors(expression.expression, visit);
      return;
    case 'binary':
      visitSelectors(expression.left, visit);
      visitSelectors(expression.right, visit);
      return;
    case 'aggregate':
      if (expression.parameter) {visitSelectors(expression.parameter, visit);}
      visitSelectors(expression.expression, visit);
      return;
    case 'call':
      for (const argument of expression.arguments) {visitSelectors(argument, visit);}
      return;
    case 'number':
    case 'string':
      return;
  }
}

function selectorCouldMatchMetric(selector: SelectorExpression, metricName: string): boolean {
  return selector.matchers
    .filter((matcher) => matcher.name === '__name__')
    .every((matcher) => matchesLabelValue(metricName, matcher));
}

function selectorCouldMatchRuleOutput(selector: SelectorExpression, rule: Rule): boolean {
  if (rule.kind === 'recording') {return selectorCouldMatchMetric(selector, rule.record);}
  if (!selectorCouldMatchMetric(selector, 'ALERTS') && !selectorCouldMatchMetric(selector, 'ALERTS_FOR_STATE')) {
    return false;
  }
  const alertNameMatchers = selector.matchers.filter((matcher) => matcher.name === 'alertname');
  if (alertNameMatchers.length === 0 || rule.labels.alertname !== undefined) {return true;}
  return alertNameMatchers.every((matcher) => matchesLabelValue(rule.alert, matcher));
}

export function planRuleEvaluationBatches(
  rules: readonly Rule[],
  allowUnquotedUTF8Names = false,
): readonly RuleEvaluationBatch[] {
  const batches: number[][] = [];
  const ready: number[] = [];
  const priorRules: Rule[] = [];
  const flushReady = (): void => {
    if (ready.length === 0) {return;}
    batches.push(ready.splice(0));
  };

  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (!rule) {continue;}
    const expression = parsePromQL(rule.expression, { allowUnquotedUTF8Names });
    let dependsOnEarlierRule = rule.kind === 'recording'
      && priorRules.some((prior) => prior.kind === 'recording' && prior.record === rule.record);
    visitSelectors(expression, (selector) => {
      if (!dependsOnEarlierRule && priorRules.some((prior) => selectorCouldMatchRuleOutput(selector, prior))) {
        dependsOnEarlierRule = true;
      }
    });

    if (dependsOnEarlierRule) {
      flushReady();
      batches.push([index]);
    } else {
      ready.push(index);
    }

    priorRules.push(rule);
  }
  flushReady();
  return Object.freeze(batches.map((batch) => Object.freeze(batch)));
}
