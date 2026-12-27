import { expect, test } from 'vitest';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import {
  validateCountValuesLabelName,
} from '../src/promql/engine/engine-count-values.js';
import type { Queryable } from '../src/storage/interfaces.js';

const storage: Queryable = {
  selectInstant: () => [], selectRange: () => [], selectSeries: () => [],
  labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(storage);

function engineWithValues(values: number[]): PromQLQueryEngine {
  const samples = values.map((value, index) => createSample({
    labels: [
      { name: '__name__', value: 'data' },
      { name: 'instance', value: String(index) },
      { name: 'job', value: index % 2 === 0 ? 'api' : 'worker' },
    ],
    timestamp: 0, value,
  }));
  return new PromQLQueryEngine({ ...storage, selectInstant: () => samples });
}

test('uses decimal labels and counts signed zeros separately', async () => {
  const data = engineWithValues([
    1e-7, -1.23e21, 1e-7, 0, -0, NaN, NaN, Infinity, -Infinity,
  ]);
  const query = 'count_values("v", data)';
  const expected = [
    ['0.0000001', 2], ['-1230000000000000000000', 1],
    ['0', 1], ['-0', 1], ['NaN', 2], ['+Inf', 1], ['-Inf', 1],
  ].map(([value, count]) => ({
    labels: [{ name: 'v', value }], timestamp: 0, value: count,
  }));
  const result = { kind: 'vector', samples: expected };
  expect(data.evaluate(query, 0)).toEqual(result);
  expect(await data.evaluateAsync(query, 0)).toEqual(result);
});

test('applies without after replacing the value label', async () => {
  const data = engineWithValues([1, 2, 3, 4, 5]);
  const result = { kind: 'vector', samples: [
    { labels: [{ name: 'job', value: 'api' }], timestamp: 0, value: 3 },
    { labels: [{ name: 'job', value: 'worker' }], timestamp: 0, value: 2 },
  ] };
  for (const query of [
    'count_values without (instance, v) ("v", data)',
    'count_values without (instance) ("instance", data)',
    'count_values without (instance) ("__name__", data)',
  ]) {
    expect(data.evaluate(query, 0)).toEqual(result);
    expect(await data.evaluateAsync(query, 0)).toEqual(result);
  }
});

test('overwrites the old label and keeps first-seen group order', async () => {
  const data = engineWithValues([2, 1, 3, 1, 2]);
  const result = { kind: 'vector', samples: [
    ['2', 'api', 2], ['1', 'worker', 2], ['3', 'api', 1],
  ].map(([value, job, count]) => ({
    labels: [{ name: 'instance', value }, { name: 'job', value: job }],
    timestamp: 0, value: count,
  })) };
  for (const query of [
    'count_values by (job, instance) ("instance", data)',
    'count_values without () ("instance", data)',
  ]) {
    expect(data.evaluate(query, 0)).toEqual(result);
    expect(await data.evaluateAsync(query, 0)).toEqual(result);
  }
});

test('reports invalid count_values names before processing samples', async () => {
  for (const query of [
    'count_values("", missing)',
    'count_values("", vector(1))',
    'count_values("a\\xc5z", missing)',
  ]) {
    const message = query.includes('xc5')
      ? 'invalid label name "a\\xc5z"' : 'invalid label name ""';
    expect(() => engine.evaluate(query, 0)).toThrow(message);
    await expect(engine.evaluateAsync(query, 0)).rejects.toThrow(message);
  }
  expect(engine.evaluate('count_values("é", vector(1))', 0))
    .toMatchObject({ kind: 'vector', samples: [
      { labels: [{ name: 'é', value: '1' }], value: 1 },
    ] });
});

test('escapes invalid bytes and control characters in diagnostics', () => {
  for (const [name, quoted] of [
    ['', '""'],
    ['a\udcc5z', '"a\\xc5z"'],
    ['\udc80\n\t', '"\\x80\\n\\t"'],
    ['\udcff\u0001', '"\\xff\\x01"'],
    ['\udc80"\\', '"\\x80\\"\\\\"'],
    ['\udc80\u00a0', '"\\x80\\u00a0"'],
    ['\udc80\u{e0001}', '"\\x80\\U000e0001"'],
  ]) {
    expect(() => validateCountValuesLabelName(name!))
      .toThrow('invalid label name ' + quoted);
  }
  expect(validateCountValuesLabelName('é')).toBe('é');
});
