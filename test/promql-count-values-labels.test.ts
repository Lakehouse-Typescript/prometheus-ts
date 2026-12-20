import { expect, test } from 'vitest';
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
