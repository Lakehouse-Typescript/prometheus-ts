import { setImmediate as scheduleImmediate } from 'node:timers';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { PromQLQueryEngine } from '../src/promql/engine.js';
import { RuleManager } from '../src/rules/manager.js';
import type { Rule, RuleGroup } from '../src/rules/parser.js';

function group(rules: readonly Rule[]): RuleGroup {
  return {
    name: 'services', file: 'rules.yml', intervalMs: 60_000,
    queryOffsetMs: 0, limit: 0, labels: {}, rules,
  };
}

const alert: Rule = {
  kind: 'alerting', alert: 'ServiceDown', expression: 'up', forMs: 0,
  keepFiringForMs: 0, labels: {}, annotations: {},
};

test('writes all series when a rule produces many alerts', async () => {
  const count = 70_000;
  const samples = Array.from({ length: count }, (_, index) => createSample({
    labels: normalizeLabels([
      { name: '__name__', value: 'up' },
      { name: 'instance', value: String(index) },
    ]),
    timestamp: 1_000, value: 1,
  }));
  const engine = {
    evaluateAsync: async () => ({ kind: 'vector', samples }),
  } as unknown as PromQLQueryEngine;
  const writes: number[] = [];
  const manager = new RuleManager([group([alert])], engine, {
    append: async (entries) => {writes.push(entries.length);},
  });
  await manager.evaluateAt(1_000);
  expect(writes).toEqual([count * 2, 0]);
  expect(manager.getGroups()[0]?.lastError).toBeUndefined();
}, 120_000);

test('cancels large alert snapshots and group indexing after yielding', async () => {
  const samples = Array.from({ length: 4_097 }, (_, index) => createSample({
    labels: normalizeLabels([
      { name: '__name__', value: 'up' },
      { name: 'instance', value: String(index) },
    ]),
    timestamp: 1_000, value: 1,
  }));
  const engine = {
    evaluateAsync: async () => ({ kind: 'vector', samples }),
  } as unknown as PromQLQueryEngine;
  const manager = new RuleManager([group([alert])], engine, {
    append: async () => undefined,
  });
  await manager.evaluateAt(1_000);
  for (const snapshot of [
    (signal: AbortSignal) => manager.getAlertsAsync(signal),
    (signal: AbortSignal) => manager.getGroupsAsync(signal),
  ]) {
    const controller = new AbortController();
    const reason = new Error('snapshot cancelled');
    scheduleImmediate(() => controller.abort(reason));
    await expect(snapshot(controller.signal)).rejects.toBe(reason);
  }
  expect(await manager.getAlertsAsync()).toEqual(manager.getAlerts());
  expect(await manager.getGroupsAsync()).toEqual(manager.getGroups());
});

test('cancels group snapshots while traversing many rules', async () => {
  const rules: Rule[] = Array.from({ length: 4_097 }, (_, index) => ({
    kind: 'recording', record: `metric_${index}`, expression: 'up',
    labels: {}, preservesSchema: true,
  }));
  const manager = new RuleManager([group(rules)],
    {} as PromQLQueryEngine, { append: async () => undefined });
  const controller = new AbortController();
  scheduleImmediate(() => controller.abort());
  await expect(manager.getGroupsAsync(controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  const groups = await manager.getGroupsAsync();
  expect(groups[0]?.rules).toHaveLength(rules.length);
  expect(groups).toEqual(manager.getGroups());
});

test('checks cancellation when a group reaches the work boundary', async () => {
  const rules: Rule[] = Array.from({ length: 4_095 }, (_, index) => ({
    kind: 'recording', record: `metric_${index}`, expression: 'up',
    labels: {}, preservesSchema: true,
  }));
  const manager = new RuleManager([group(rules)],
    {} as PromQLQueryEngine, { append: async () => undefined });
  const controller = new AbortController();
  const reason = new Error('group snapshot cancelled');
  scheduleImmediate(() => controller.abort(reason));
  await expect(manager.getGroupsAsync(controller.signal)).rejects.toBe(reason);
  const groups = await manager.getGroupsAsync();
  expect(groups[0]?.rules).toHaveLength(4_095);
  expect(groups).toEqual(manager.getGroups());
});
