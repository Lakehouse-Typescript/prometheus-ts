import { describe, expect, test } from 'vitest';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { parsePromQL } from '../src/promql/parser.js';
import type { Queryable } from '../src/storage/interfaces.js';

const emptyStorage: Queryable = {
  selectInstant: () => [], selectRange: () => [], selectSeries: () => [],
  labelNames: () => [], labelValues: () => [],
};
const engine = new PromQLQueryEngine(emptyStorage, {
  enableExperimentalFunctions: true,
});
const warning = 'PromQL warning: sort is ineffective for range queries '
  + 'since results are always ordered by labels';

describe('range sort annotations', () => {
  test('reports each sort position for synchronous range queries', () => {
    const messages: string[] = [];
    engine.evaluateRange('sum(sort(vector(1))) +\n sort_desc(vector(2))',
      0, 2_000, 1_000, {
        onAnnotation: ({ message }) => messages.push(message),
      });
    expect(messages).toEqual([`${warning} (1:5)`, `${warning} (2:2)`]);
  });

  test('preserves positions through duration resolution in async queries',
    async () => {
      const messages: string[] = [];
      await engine.evaluateRangeAsync('sort(sum_over_time(metric[step()]))',
        0, 2_000, 1_000, {
          onAnnotation: ({ message }) => messages.push(message),
        });
      expect(messages).toEqual([`${warning} (1:1)`]);
    });

  test('handles parsed expressions and unknown source positions', () => {
    const messages: string[] = [];
    const options = { onAnnotation: ({ message }: { message: string }) => {
      messages.push(message);
    } };
    const expression = parsePromQL('sort_by_label(vector(1), "job")');
    engine.evaluateRange(expression, 0, 1_000, 1_000, options);
    expect(messages).toEqual([`${warning} (1:1)`]);
    messages.length = 0;
    engine.evaluateRange({ kind: 'call', name: 'sort', arguments: [
      {
        kind: 'call', name: 'vector',
        arguments: [{ kind: 'number', value: 1 }],
      },
    ] }, 0, 1_000, 1_000, options);
    expect(messages).toEqual([`${warning} (unknown position)`]);
  });

  test('does not warn for instant or single-timestamp queries', () => {
    const messages: string[] = [];
    const options = { onAnnotation: ({ message }: { message: string }) => {
      messages.push(message);
    } };
    engine.evaluate('sort(vector(1))', 0, options);
    engine.evaluateRange('sort(vector(1))', 0, 0, 1_000, options);
    expect(messages).toEqual([]);
  });

  test('counts UTF-8 bytes in source positions', () => {
    const messages: string[] = [];
    const query = 'label_replace(vector(1), "x", "ä", "y", ".*") '
      + 'or sort(vector(1))';
    engine.evaluateRange(query, 0, 1_000, 1_000, {
      onAnnotation: ({ message }) => messages.push(message),
    });
    const column = Buffer.byteLength(query.slice(0, query.indexOf('sort'))) + 1;
    expect(messages).toEqual([`${warning} (1:${column})`]);
  });
});
