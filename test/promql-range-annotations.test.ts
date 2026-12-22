import { describe, expect, test } from 'vitest';
import {
  PromQLQueryEngine, PromQLQueryExecutionError,
} from '../src/promql/engine.js';
import { getLabel } from '../src/model/labels.js';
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
  test('orders range results by labels in both evaluation modes', async () => {
    const query = 'label_replace(vector(1), "job", "z", "x", ".*") or '
      + 'label_replace(vector(2), "job", "a", "x", ".*")';
    const sync = engine.evaluateRange(query, 0, 1_000, 1_000);
    const asyncResult = await engine.evaluateRangeAsync(query, 0, 1_000, 1_000);
    for (const result of [sync, asyncResult]) {
      expect(result.series.map(({ labels }) => getLabel(labels, 'job')))
        .toEqual(['a', 'z']);
    }
  });

  test('reports invalid replacement patterns even for empty vectors',
    async () => {
      const query = 'label_replace(missing, "dst", "$1", "src", "[")';
      expect(() => engine.evaluate(query, 0))
        .toThrow(PromQLQueryExecutionError);
      await expect(engine.evaluateAsync(query, 0))
        .rejects.toBeInstanceOf(PromQLQueryExecutionError);
    });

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
