import { describe, expect, test } from 'vitest';
import { planRuleEvaluationBatches } from '../src/rules/dependencies.js';
import type { Rule } from '../src/rules/parser.js';

function recording(record: string, expression: string): Rule {
  return { kind: 'recording', record, expression, labels: {}, preservesSchema: false };
}

function alert(alert: string, expression: string, labels: Readonly<Record<string, string>> = {}): Rule {
  return {
    kind: 'alerting', alert, expression, forMs: 0, keepFiringForMs: 0, labels, annotations: {},
  };
}

describe('rule evaluation dependency batches', () => {
  test('keeps independent rules together and separates selector or output-name dependencies', () => {
    const rules: Rule[] = [
      recording('base', 'vector(1)'),
      recording('independent', 'up'),
      recording('from_base', 'base'),
      recording('through_unary', '-base'),
      recording('through_binary', 'base + up'),
      recording('through_aggregate', 'topk(2, base)'),
      recording('through_call', 'rate(base[5m])'),
      recording('through_subquery', 'base[5m:1m]'),
      recording('base', 'vector(2)'),
      recording('last_independent', 'ready'),
    ];

    expect(planRuleEvaluationBatches(rules)).toEqual([
      [0, 1], [2], [3], [4], [5], [6], [7], [8], [9],
    ]);
    expect(planRuleEvaluationBatches([])).toEqual([]);
    expect(planRuleEvaluationBatches([undefined as unknown as Rule])).toEqual([]);
    expect(() => planRuleEvaluationBatches([recording('broken', 'up +')])).toThrow('Expected an expression');
  });

  test('matches alert output metrics, alert names and regex label constraints', () => {
    const rules: Rule[] = [
      alert('ServiceDown', 'up'),
      recording('active_alert', 'ALERTS{alertname="ServiceDown"}'),
      recording('active_alert_state', 'ALERTS_FOR_STATE{alertname=~"Service.*"}'),
      recording('unrelated_alert', 'ALERTS{alertname="Other"}'),
      recording('unrelated_metric', 'ALERTS{__name__="not_an_alert"}'),
      alert('NamedByLabel', 'up', { alertname: 'Overridden' }),
      recording('overridden_alert', 'ALERTS{alertname="does-not-matter"}'),
      recording('any_alert_output', 'ALERTS_FOR_STATE'),
    ];

    expect(planRuleEvaluationBatches(rules)).toEqual([
      [0], [1], [2], [3, 4, 5], [6], [7],
    ]);
  });

  test('allows configured UTF-8 identifiers while preserving the default parser rules', () => {
    const rules = [recording('café:rate', 'café_total')];
    expect(() => planRuleEvaluationBatches(rules)).toThrow('Unexpected character');
    expect(planRuleEvaluationBatches(rules, true)).toEqual([[0]]);
  });

  test('walks the expression of an aggregate without a parameter', () => {
    expect(planRuleEvaluationBatches([recording('sum_up', 'sum(up)')])).toEqual([[0]]);
  });
});
