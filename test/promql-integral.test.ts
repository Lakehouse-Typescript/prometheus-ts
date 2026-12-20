import { expect, test } from 'vitest';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

function engine(values: readonly number[]) {
  const labels = normalizeLabels([{ name: '__name__', value: 'metric' }]);
  const samples = values.map((value, index) =>
    createSample({ labels, timestamp: index * 10_000, value }));
  const storage: Queryable = {
    selectInstant: () => [],
    selectRange: (matchers, range) => matchesLabels(labels, matchers)
      ? [{ labels, samples: samples.filter((item) =>
        item.timestamp > range.start && item.timestamp <= range.end) }] : [],
    selectSeries: () => [], labelNames: () => [], labelValues: () => [],
  };
  return new PromQLQueryEngine(storage, { enableExperimentalFunctions: true });
}

test('retains small contributions in trapezoidal intervals', async () => {
  const instance = engine([0, 1, 1e100, 1, -1e100, 1, 0]);
  for (const strategy of ['', ', 0', ', 1', ', 2']) {
    const query = `integral(metric[2m]${strategy})`;
    const result = instance.evaluate(query, 60_000);
    expect(result).toMatchObject({ samples: [{ value: 30 }] });
    expect(await instance.evaluateAsync(query, 60_000)).toEqual(result);
  }
});

test('warns and uses trapezoids for invalid strategies', async () => {
  const instance = engine([1, 3, 5]);
  for (const strategy of ['3', '-1', '0.5', 'NaN', '+Inf']) {
    const query = `integral(metric[1m], ${strategy})`;
    const messages: string[] = [];
    const options = { onAnnotation: ({ message }: { message: string }) =>
      messages.push(message) };
    const result = instance.evaluate(query, 20_000, options);
    expect(result).toMatchObject({ samples: [{ value: 60 }] });
    expect(messages).toEqual([
      'PromQL warning: strategy should be 0, 1, or 2 (default), using 2, '
      + `got ${strategy} (1:22)`,
    ]);
    messages.length = 0;
    expect(await instance.evaluateAsync(query, 20_000, options))
      .toEqual(result);
    expect(messages).toHaveLength(1);
  }
});

test('handles very large and non-finite interval values', async () => {
  for (const [values, expected] of [
    [[1e307, 1e307], 1e308],
    [[Infinity, -Infinity], NaN],
    [[NaN, 4], 20],
    [[Infinity, 1], Infinity],
  ] as const) {
    const instance = engine(values);
    const result = instance.evaluate('integral(metric[1m])', 10_000);
    expect(result).toMatchObject({ samples: [{ value: expected }] });
    expect(await instance.evaluateAsync(
      'integral(metric[1m])', 10_000,
    ))
      .toEqual(result);
  }
});

test('evaluates large float windows consistently across cooperative functions',
  async () => {
    const count = 2_049;
    const instance = engine(Array.from({ length: count }, (_, index) => index));
    const timestamp = (count - 1) * 10_000;
    const cases: readonly (readonly [string, number])[] = [
      ['sum_over_time(metric[20490s])', count * (count - 1) / 2],
      ['min_over_time(metric[20490s])', 0],
      ['max_over_time(metric[20490s])', count - 1],
      ['ts_of_min_over_time(metric[20490s])', 0],
      ['ts_of_max_over_time(metric[20490s])', timestamp / 1_000],
      ['mad_over_time(metric[20490s])', 512],
      ['double_exponential_smoothing(metric[20490s], 0.5, 0.5)', count - 1],
      ['integral(metric[20490s])', (count - 1) ** 2 * 5],
      ['increase(metric[20490s])', count - 1],
    ];
    for (const [query, expected] of cases) {
      const result = instance.evaluate(query, timestamp);
      expect(result).toMatchObject({
        kind: 'vector', samples: [{ value: expect.closeTo(expected) }],
      });
      expect(await instance.evaluateAsync(query, timestamp)).toEqual(result);
    }
  });
