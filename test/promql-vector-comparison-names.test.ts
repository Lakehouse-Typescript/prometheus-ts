import { expect, test } from 'vitest';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

function sample(name: string, value: number, extra: Record<string, string>) {
  const labels = normalizeLabels([
    { name: '__name__', value: name },
    ...Object.entries({ job: 'node', ...extra })
      .map(([key, value]) => ({ name: key, value })),
  ]);
  return createSample({ labels, value, timestamp: 1_000 });
}

const samples = [
  sample('cpu', 3, { mode: 'idle' }),
  sample('cpu', 1, { mode: 'user' }),
  sample('threshold', 0, { target: 'primary' }),
];
function storageFor(input: typeof samples): Queryable {
  return {
    selectInstant: (matchers) => input.filter((item) =>
      matchesLabels(item.labels, matchers)),
    selectRange: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  };
}

test('preserves the many-side name for grouped comparisons', async () => {
  for (const enableDelayedNameRemoval of [false, true]) {
    const engine = new PromQLQueryEngine(storageFor(samples), {
      enableDelayedNameRemoval,
    });
    const cases = [
      ['cpu > on(job) group_left(target) threshold', 'cpu', [3, 1]],
      ['threshold < on(job) group_right(target) cpu', 'cpu', [0, 0]],
      ['cpu > ignoring(mode, target) group_left(target) threshold',
        'cpu', [3, 1]],
    ] as const;
    for (const [query, name, values] of cases) {
      const result = engine.evaluate(query, 1_000);
      expect(result.kind).toBe('vector');
      if (result.kind !== 'vector') {continue;}
      expect(result.samples.map((item) => item.value)).toEqual(values);
      for (const item of result.samples) {
        expect(item.labels).toContainEqual({ name: '__name__', value: name });
      }
      expect(await engine.evaluateAsync(query, 1_000)).toEqual(result);
    }
    const boolean = engine.evaluate(
      'cpu > bool on(job) group_left(target) threshold', 1_000,
    );
    expect(boolean.kind).toBe('vector');
    if (boolean.kind === 'vector') {
      expect(boolean.samples.map((item) => item.value)).toEqual([1, 1]);
      expect(boolean.samples.every((item) =>
        !item.labels.some(({ name }) => name === '__name__'))).toBe(true);
    }
  }
});

test('reports duplicate matches, including unmatched groups', async () => {
  const engine = new PromQLQueryEngine(storageFor([
    sample('left', 1, { job: 'other' }),
    sample('right', 2, { label: 'beta' }),
    sample('right', 3, { label: 'alpha' }),
  ]));
  const message = 'found duplicate series for the match group {} on the ' +
    'right hand-side of the operation: ' +
    '[{__name__="right", job="node", label="alpha"}, ' +
    '{__name__="right", job="node", label="beta"}]' +
    ';many-to-many matching not allowed: matching labels must be unique ' +
    'on one side';
  const query = 'left > on() right';
  expect(() => engine.evaluate(query, 1_000)).toThrow(message);
  await expect(engine.evaluateAsync(query, 1_000)).rejects.toThrow(message);
  const unmatched = 'left > on(job) right';
  expect(() => engine.evaluate(unmatched, 1_000)).toThrow('match group');
  expect(engine.evaluate('missing > on() right', 1_000))
    .toMatchObject({ samples: [] });
});

test('reports duplicate matches on the many side without grouping', async () => {
  const engine = new PromQLQueryEngine(storageFor(samples));
  const query = 'cpu > on(job) threshold';
  const message = 'multiple matches for labels: many-to-one matching must be ' +
    'explicit (group_left/group_right)';
  expect(() => engine.evaluate(query, 1_000)).toThrow(message);
  await expect(engine.evaluateAsync(query, 1_000)).rejects.toThrow(message);
});

test('detects duplicate labels before an outer aggregation', async () => {
  const input = [
    sample('d_first', 1, {}),
    sample('d_second', 2, {}),
  ];
  const engine = new PromQLQueryEngine({
    ...storageFor(input),
    selectRange: (matchers) => input
      .filter((item) => matchesLabels(item.labels, matchers))
      .map((item) => ({ labels: item.labels, samples: [item] })),
  });
  const query = 'sum({__name__=~"d_.*"} * 1)';
  expect(() => engine.evaluate(query, 1_000)).toThrow('same labelset');
  await expect(engine.evaluateAsync(query, 1_000))
    .rejects.toThrow('same labelset');
  expect(() => engine.evaluateRange(query, 1_000, 1_000, 1_000))
    .toThrow('same labelset');
  await expect(engine.evaluateRangeAsync(query, 1_000, 1_000, 1_000))
    .rejects.toThrow('same labelset');
});
