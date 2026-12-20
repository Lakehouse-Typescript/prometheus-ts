import { expect, test } from 'vitest';
import { loadSamples } from '../benchmarks/promql/upstream-fixture.js';
import { parseValues } from '../src/promtool/rule-test-values.js';

test('expands missing slots using their stated count', () => {
  expect(parseValues('1 _x2 2x2 _x0 3', 'series')).toEqual([
    { kind: 'float', value: 1 },
    { kind: 'missing' }, { kind: 'missing' },
    { kind: 'float', value: 2 }, { kind: 'float', value: 2 },
    { kind: 'float', value: 2 }, { kind: 'float', value: 3 },
  ]);
  expect(() => parseValues('_x1000001', 'series')).toThrow('expands beyond');
});

test('aligns start timestamps after missing slots', () => {
  const samples = loadSamples([
    'metric@st _x2 -1m _ -2m',
    'metric _x2 5 _ 7',
  ], 60_000);
  expect(samples.map(({ timestamp, startTimestamp }) =>
    [timestamp, startTimestamp])).toEqual([
    [120_000, 60_000], [240_000, 120_000],
  ]);
});

test('increments each repeated sample from the preceding value', () => {
  const values = parseValues('0+99.01x100 9901+100x1', 'series');
  const previous = values[100];
  expect(previous?.kind).toBe('float');
  if (previous?.kind === 'float') {
    expect(previous.value).toBeGreaterThan(9901);
  }
  expect(values[101]).toEqual({ kind: 'float', value: 9901 });
  expect(values[102]).toEqual({ kind: 'float', value: 10001 });
  expect(parseValues('1+Infx1', 'series')).toEqual([
    { kind: 'float', value: 1 }, { kind: 'float', value: Infinity },
  ]);
});
