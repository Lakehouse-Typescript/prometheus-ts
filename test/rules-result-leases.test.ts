import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type { PromQLQueryEngine } from '../src/promql/engine.js';
import { RuleManager } from '../src/rules/manager.js';
import type { RuleGroup } from '../src/rules/parser.js';
import { expandAlertTemplate } from '../src/rules/templates.js';

const labels = normalizeLabels([{ name: '__name__', value: 'up' }]);
const vector = {
  kind: 'vector', samples: [createSample({ labels, timestamp: 1, value: 1 })],
};

test('releases template query results on success and invalid results', async () => {
  const releases = [vi.fn(), vi.fn(), vi.fn()];
  let calls = 0;
  const engine = {
    evaluateAsync: async (_query: string, _time: number, options: {
      onInstantResultLease: (release: () => void) => void;
    }) => {
      const index = calls++;
      options.onInstantResultLease(releases[index]!);
      return index === 2 ? { kind: 'scalar', value: 1 } : vector;
    },
  } as unknown as PromQLQueryEngine;
  const data = { Labels: {}, ExternalLabels: {}, ExternalURL: '', Value: 1 };
  await expect(expandAlertTemplate(
    '{{with query "up"}}{{value (first .)}}{{end}}', data, 1, engine,
  )).resolves.toBe('1');
  expect(releases[0]).toHaveBeenCalledOnce();
  await expect(expandAlertTemplate(
    '{{query "first"}}{{query "invalid"}}', data, 1, engine,
  )).rejects.toThrow('instant vector');
  expect(releases.map((release) => release.mock.calls.length))
    .toEqual([1, 1, 1]);
});

test.each([false, true])('rule leases concurrent=%s', async (concurrent) => {
  const releases = new Map<string, ReturnType<typeof vi.fn>>();
  const engine = {
    evaluateAsync: async (query: string, _time: number, options: {
      onInstantResultLease: (release: () => void) => void;
    }) => {
      const release = vi.fn();
      releases.set(query, release);
      options.onInstantResultLease(release);
      return query === 'invalid' ? { kind: 'matrix', series: [] } : vector;
    },
  } as unknown as PromQLQueryEngine;
  const group: RuleGroup = {
    name: 'group', file: 'rules.yml', intervalMs: 60_000,
    queryOffsetMs: 0, limit: 0, labels: {},
    rules: ['ok', 'invalid', 'write_fail'].map((name) => ({
      kind: 'recording', record: name, expression: name,
      labels: {}, preservesSchema: false,
    })),
  };
  const storage = {
    append: async (samples: readonly Sample[]) => {
      if (samples.some((sample) => sample.labels.some((label) =>
        label.name === '__name__' && label.value === 'write_fail'))) {
        throw new Error('write failed');
      }
    },
  };
  const manager = new RuleManager([group], engine, storage, {}, undefined, '', {
    enableConcurrentRuleEval: concurrent,
  });
  await expect(manager.evaluateAt(1)).rejects.toThrow('failed at');
  expect([...releases.values()].map((release) => release.mock.calls.length))
    .toEqual([1, 1, 1]);
  expect(manager.getGroups()[0]?.rules.map(({ health }) => health))
    .toEqual(['ok', 'err', 'err']);
});
