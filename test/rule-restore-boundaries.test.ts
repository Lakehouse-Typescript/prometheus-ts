import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels, type LabelMatcher } from '../src/model/labels.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type { PromQLQueryEngine } from '../src/promql/engine.js';
import { RuleManager } from '../src/rules/manager.js';
import type { Rule, RuleGroup } from '../src/rules/parser.js';
import type { TimeRange } from '../src/storage/interfaces.js';

afterEach(() => vi.restoreAllMocks());

const sourceLabels = normalizeLabels([
  { name: '__name__', value: 'up' },
  { name: 'instance', value: 'api' },
]);

const queryEngine = {
  evaluateAsync: async (_expression: string, timestamp: number) => ({
    kind: 'vector',
    samples: [createSample({ labels: sourceLabels, timestamp, value: 1 })],
  }),
} as unknown as PromQLQueryEngine;

function group(names: readonly string[]): RuleGroup {
  const rules: Rule[] = names.map((alert) => ({
    kind: 'alerting', alert, expression: 'up', forMs: 120_000,
    keepFiringForMs: 0, labels: {}, annotations: {},
  }));
  return {
    name: 'alerts', file: 'rules.yml', intervalMs: 60_000,
    queryOffsetMs: 0, limit: 0, labels: {}, rules,
  };
}

function stateLabels(alert: string) {
  return normalizeLabels([
    { name: '__name__', value: 'ALERTS_FOR_STATE' },
    { name: 'alertname', value: alert },
    { name: 'instance', value: 'api' },
  ]);
}

test('restores usable alert state after missing and invalid records', async () => {
  const warning = vi.spyOn(process.stderr, 'write')
    .mockImplementation(() => true);
  const names = [
    'ReadFailure', 'OtherFailure', 'Missing', 'Empty', 'Stale',
    'NotFinite',
    'Histogram', 'Valid', 'AlreadyDue',
  ];
  const calls: Array<{ name: string; range: TimeRange }> = [];
  const storage = {
    append: async (_samples: readonly Sample[]) => undefined,
    selectRawRange: (matchers: readonly LabelMatcher[], range: TimeRange) => {
      const name = matchers[1]!.value;
      calls.push({ name, range });
      if (name === 'ReadFailure') {throw new Error('disk unavailable');}
      if (name === 'OtherFailure') {throw 'read failed';}
      if (name === 'Missing') {return [];}
      const labels = stateLabels(name);
      if (name === 'Empty') {return [{ labels, samples: [] }];}
      let value = 750;
      if (name === 'Stale' || name === 'NotFinite') {value = NaN;}
      if (name === 'Valid') {value = 850;}
      const sample = name === 'Histogram'
        ? createNativeHistogramSample({
          labels, timestamp: 900_000,
          histogram: {
            representation: 'integer', schema: 0, count: 0n, sum: 0,
            zeroCount: 0n, zeroThreshold: 0, positiveSpans: [],
            negativeSpans: [], positiveDeltas: [], negativeDeltas: [],
            customValues: [],
          },
        })
        : createSample({
          labels, timestamp: 900_000, value,
          ...(name === 'Stale' ? { stale: true as const } : {}),
        });
      return [{ labels, samples: [sample] }];
    },
  };
  const manager = new RuleManager(
    [group(names)], queryEngine, storage, {}, undefined, '',
    { restoreForState: true, forGracePeriodMs: 60_000 },
  );
  await manager.evaluateAt(1_000_000);

  expect(calls).toEqual(names.map((name) => ({
    name, range: { start: -2_600_000, end: 999_999 },
  })));
  const activeAt = Object.fromEntries(manager.getAlerts().map((alert) =>
    [alert.name, alert.activeAt]));
  for (const name of names.slice(0, 7)) {
    expect(activeAt[name]).toBe(1_000_000);
  }
  expect(activeAt.Valid).toBe(950_000);
  expect(activeAt.AlreadyDue).toBe(750_000);
  expect(warning).toHaveBeenCalledTimes(2);
  await manager.evaluateAt(1_000_001);
  expect(manager.getAlerts().find(({ name }) => name === 'AlreadyDue')?.state)
    .toBe('firing');
  expect(calls).toHaveLength(names.length);
});

test('continues without raw storage and validates restoration settings', async () => {
  const storage = { append: async (_samples: readonly Sample[]) => undefined };
  const options = { restoreForState: true, forGracePeriodMs: 0 };
  const manager = new RuleManager(
    [group(['Pending'])], queryEngine, storage, {}, undefined, '', options,
  );
  await manager.evaluateAt(1_000_000);
  expect(manager.getAlerts()[0]?.activeAt).toBe(1_000_000);
  for (const invalid of [-1, NaN, 1.5]) {
    expect(() => new RuleManager([], queryEngine, storage, {}, undefined, '', {
      forOutageToleranceMs: invalid,
    })).toThrow('outage tolerance');
    expect(() => new RuleManager([], queryEngine, storage, {}, undefined, '', {
      forGracePeriodMs: invalid,
    })).toThrow('grace period');
  }
});

test('drops pending restoration for removed groups on reload', async () => {
  const first = { ...group(['First']), name: 'first' };
  const retained = { ...group(['Retained']), name: 'retained' };
  const reads = vi.fn((_matchers: readonly LabelMatcher[]) => []);
  const manager = new RuleManager(
    [first, retained], queryEngine,
    { append: async () => undefined, selectRawRange: reads },
    {}, undefined, '', { restoreForState: true, forGracePeriodMs: 0 },
  );
  await manager.reload([retained], queryEngine, {});
  await manager.evaluateAt(1_000_000);
  expect(reads).toHaveBeenCalledOnce();
  expect(reads.mock.calls[0]?.[0]).toContainEqual({
    name: 'alertname', operator: '=', value: 'Retained',
  });
  const groups = [];
  for await (const item of manager.iterateGroupsAsync(undefined, {
    includeAlerts: false,
  })) {groups.push(item);}
  expect(groups[0]?.rules[0]).toMatchObject({ state: 'pending', alerts: [] });
  await manager.reload([first, retained], queryEngine, {});
  await manager.evaluateAt(1_001_000);
  expect(reads).toHaveBeenCalledOnce();
});

test('writes recording samples when the store cannot persist metadata', async () => {
  const writes: Sample[][] = [];
  const recording: Rule = {
    kind: 'recording', record: 'requests:rate', expression: 'up',
    labels: {}, preservesSchema: false,
    metadata: { type: 'gauge', help: 'Request rate', unit: 'requests' },
  };
  const manager = new RuleManager(
    [{ ...group([]), rules: [recording] }], queryEngine,
    { append: async (samples) => {writes.push([...samples]);} },
  );
  await manager.evaluateAt(1_000);
  expect(writes.flat()).toEqual([createSample({
    labels: normalizeLabels([
      { name: '__name__', value: 'requests:rate' },
      { name: 'instance', value: 'api' },
    ]),
    timestamp: 1_000, value: 1,
  })]);
});
