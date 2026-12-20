import { expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createNativeHistogramSample, type HistogramCounterResetHint,
} from '../src/model/histogram.js';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

function histogram(
  part: string, timestamp: number, hint: HistogramCounterResetHint, count = 1,
) {
  return createNativeHistogramSample({
    labels: normalizeLabels([
      { name: '__name__', value: 'hist' }, { name: 'part', value: part },
    ]), timestamp,
    histogram: {
      representation: 'float', schema: 0, count, sum: count,
      zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [count],
      customValues: [], counterResetHint: hint,
    },
  });
}

function hasConflict(messages: readonly string[]): boolean {
  return messages.some((message) => message.includes('conflicting counter'));
}

test('preserves histogram statistics warnings with prepared storage and ranges',
  async () => {
    const directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-stats-hints-'),
    );
    const database = await TimeSeriesDatabase.open({ directory });
    try {
      await database.append([
        histogram('a', 1_000, 'unknown', 5),
        histogram('a', 2_000, 'unknown', 2),
        histogram('a', 3_000, 'unknown', 3),
        histogram('b', 1_000, 'unknown', 1),
        histogram('b', 2_000, 'unknown', 2),
        histogram('b', 3_000, 'unknown', 3),
      ]);
      const engine = new PromQLQueryEngine(database);
      for (const query of [
        'histogram_count(sum(hist))',
        'histogram_count(sum_over_time(hist{part="a"}[2s]))',
      ]) {
        const syncWarnings: string[] = [];
        const asyncWarnings: string[] = [];
        const sync = engine.evaluateRange(query, 1_000, 3_000, 1_000, {
          onAnnotation: ({ message }) => syncWarnings.push(message),
        });
        const result = await engine.evaluateRangeAsync(
          query, 1_000, 3_000, 1_000, {
            onAnnotation: ({ message }) => asyncWarnings.push(message),
          },
        );
        expect(result).toEqual(sync);
        expect(asyncWarnings).toEqual(syncWarnings);
        expect(hasConflict(syncWarnings)).toBe(true);
      }
      const warnings: string[] = [];
      await engine.evaluateAsync('histogram_count(sum(hist))', 2_000, {
        onAnnotation: ({ message }) => warnings.push(message),
      });
      expect(hasConflict(warnings)).toBe(true);
    } finally {
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
const series = [
  [histogram('a', 1_000, 'no-reset'), histogram('a', 2_000, 'reset')],
  [histogram('b', 1_000, 'unknown'), histogram('b', 2_000, 'no-reset')],
];
const storage: Queryable = {
  selectInstant: (matchers, timestamp) => series
    .map((items) => items.findLast((item) => item.timestamp <= timestamp))
    .filter((item) =>
      item !== undefined && matchesLabels(item.labels, matchers)),
  selectRange: (matchers, { start, end }) => series
    .filter((items) => matchesLabels(items[0]!.labels, matchers))
    .map((items) => ({
      labels: items[0]!.labels, samples: items.filter((item) =>
        item.timestamp > start && item.timestamp <= end),
    })),
  selectSeries: () => [], labelNames: () => [], labelValues: () => [],
};

test('warns on conflicting reset hints during aggregation', async () => {
  const engine = new PromQLQueryEngine(storage);
  for (const [query, position] of [
    ['histogram_count(sum(hist))', '1:21'],
    ['histogram_count(avg(hist))', '1:21'],
    ['sum_over_time(hist{part="a"}[3s])', '1:15'],
    ['avg_over_time(hist{part="a"}[3s])', '1:15'],
  ]) {
    const messages: string[] = [];
    const options = { onAnnotation: ({ message }: { message: string }) =>
      messages.push(message) };
    const expected = 'PromQL warning: conflicting counter resets '
      + `during histogram aggregation (${position})`;
    const result = engine.evaluate(query!, 2_000, options);
    expect(messages).toEqual([expected]);
    messages.length = 0;
    expect(await engine.evaluateAsync(query!, 2_000, options)).toEqual(result);
    expect(messages).toEqual([expected]);
  }
});

test('detects resets for histogram statistics without changing full queries',
  async () => {
    const counts = [[5, 2, 3], [1, 2, 3]];
    const histories = counts.map((values, index) => values.map((count, step) =>
      histogram(String(index), (step + 1) * 1_000, 'unknown', count)));
    const historyStorage: Queryable = {
      selectInstant: (matchers, timestamp) => histories
        .map((items) => items.findLast((item) => item.timestamp <= timestamp))
        .filter((item) => item !== undefined
          && matchesLabels(item.labels, matchers)),
      selectRange: (matchers, { start, end }) => histories
        .filter((items) => matchesLabels(items[0]!.labels, matchers))
        .map((items) => ({
          labels: items[0]!.labels,
          samples: items.filter((item) => item.timestamp >= start
            && item.timestamp <= end),
        })),
      selectSeries: () => [], labelNames: () => [], labelValues: () => [],
    };
    const engine = new PromQLQueryEngine(historyStorage);
    for (const [query, timestamp, warn] of [
      ['histogram_count(sum(hist))', 2_000, true],
      ['histogram_sum(avg(hist))', 2_000, true],
      ['histogram_count(sum_over_time(hist{part="0"}[3s]))', 3_000, true],
      ['histogram_count(sum_over_time(hist{part="0"}[2s]))', 3_000, true],
      ['histogram_avg(avg_over_time(hist{part="0"}[3s]))', 3_000, true],
      ['sum(hist)', 2_000, false],
      ['sum_over_time(hist{part="0"}[3s])', 3_000, false],
      ['histogram_count(sum(last_over_time(hist[3s:1s])))', 3_000, false],
    ] as const) {
      const messages: string[] = [];
      const options = { onAnnotation: ({ message }: { message: string }) =>
        messages.push(message) };
      const expected = engine.evaluate(query, timestamp, options);
      expect(hasConflict(messages)).toBe(warn);
      messages.length = 0;
      const actual = await engine.evaluateAsync(query, timestamp, options);
      expect(actual).toEqual(expected);
      expect(hasConflict(messages)).toBe(warn);
    }
  });
