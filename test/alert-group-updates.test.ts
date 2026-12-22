import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { AlertmanagerNotifier } from '../src/notifier/index.js';
import type { PromQLQueryEngine } from '../src/promql/engine.js';
import { RuleManager, type AlertStatus } from '../src/rules/manager.js';
import { ruleGroupKey } from '../src/rules/manager-utils.js';
import type { RuleGroup } from '../src/rules/parser.js';

function alert(instance: string): AlertStatus {
  return {
    name: 'Down', state: 'firing',
    labels: { alertname: 'Down', instance }, annotations: {},
    activeAt: 1_700_000_000_000, firedAt: undefined, value: 1,
  };
}

function group(name: string): RuleGroup {
  return {
    name, file: 'rules.yml', intervalMs: 1_000, queryOffsetMs: 0,
    limit: 0, labels: {},
    rules: [{
      kind: 'alerting', alert: name, expression: name, forMs: 0,
      keepFiringForMs: 0, labels: {}, annotations: {},
    }],
  };
}

test('notifies only the evaluated group and clears removed groups on reload',
  async () => {
    const groups = [group('first'), group('second')];
    let firstActive = true;
    const engine = {
      evaluateAsync: vi.fn(async (expression: string, timestamp: number) => ({
        kind: 'vector',
        samples: expression === 'first' && !firstActive ? [] : [createSample({
          labels: normalizeLabels([{ name: '__name__', value: 'up' }]),
          timestamp, value: 1,
        })],
      })),
    } as unknown as PromQLQueryEngine;
    const notifications: Array<{
      key: string | undefined; names: string[];
    }> = [];
    const manager = new RuleManager(groups, engine, {
      append: async () => undefined,
    }, {}, (alerts, _timestamp, key) => {
      notifications.push({ key, names: alerts.map(({ name }) => name) });
    }, '', { notifyByGroup: true });
    const fullSnapshot = vi.spyOn(manager, 'getAlertsAsync');
    await manager.evaluateAt(1_700_000_000_000);
    firstActive = false;
    await manager.evaluateAt(1_700_000_001_000);
    await manager.reload([groups[1]!], engine, {});
    expect(notifications).toEqual([
      { key: ruleGroupKey(groups[0]!), names: ['first'] },
      { key: ruleGroupKey(groups[1]!), names: ['second'] },
      { key: ruleGroupKey(groups[0]!), names: [] },
      { key: ruleGroupKey(groups[1]!), names: ['second'] },
      { key: ruleGroupKey(groups[0]!), names: [] },
      { key: ruleGroupKey(groups[1]!), names: ['second'] },
    ]);
    expect(fullSnapshot).not.toHaveBeenCalled();
  });

test('keeps shared alert identities active until their last group resolves',
  async () => {
    const notifier = new AlertmanagerNotifier([]);
    const timestamp = 1_700_000_001_000;
    try {
      await Promise.all([
        notifier.updateGroupAsync('first', [alert('1'), alert('2')], timestamp),
        notifier.updateGroupAsync(
          'second', [alert('2'), alert('3')], timestamp,
        ),
      ]);
      expect(notifier.getMetrics()).toMatchObject({
        activeAlerts: 3, resolvedAlerts: 0,
      });
      await notifier.updateGroupAsync('first', [], timestamp + 1);
      expect(notifier.getMetrics()).toMatchObject({
        activeAlerts: 2, resolvedAlerts: 1,
      });
      await notifier.updateGroupAsync('second', [], timestamp + 2);
      expect(notifier.getMetrics()).toMatchObject({
        activeAlerts: 0, resolvedAlerts: 3,
      });
      await notifier.updateGroupAsync('first', [alert('1')], timestamp + 3);
      expect(notifier.getMetrics()).toMatchObject({
        activeAlerts: 1, resolvedAlerts: 2,
      });
    } finally {
      await notifier.stop();
    }
  });
