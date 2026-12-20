import { expect, test } from 'vitest';
import { UpstreamStorage } from '../benchmarks/promql/upstream-storage.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';

function fixture() {
  const storage = new UpstreamStorage();
  for (const name of ['float_a', 'float_b', 'hist_a', 'hist_b']) {
    for (const instance of ['one', 'two']) {
      const labels = normalizeLabels([
        { name: '__name__', value: name },
        { name: 'job', value: 'api' },
        { name: 'instance', value: instance },
      ]);
      for (const timestamp of [1_000, 2_000, 3_000]) {
        const value = (name.endsWith('a') ? 2 : 1) * timestamp / 1_000;
        if (name.startsWith('float')) {
          storage.add(createSample({ labels, timestamp, value }));
        } else {
          storage.add(createNativeHistogramSample({
            labels, timestamp,
            histogram: {
              representation: 'float', schema: 0, count: value, sum: value,
              zeroCount: 0, zeroThreshold: 0, negativeSpans: [],
              positiveSpans: [{ offset: 0, length: 1 }], negativeCounts: [],
              positiveCounts: [value], customValues: [],
              counterResetHint: 'unknown',
            },
          }));
        }
      }
    }
  }
  storage.finishLoad();
  return new PromQLQueryEngine(storage);
}

function capture() {
  const annotations: string[] = [];
  return {
    annotations,
    options: { onAnnotation: ({ message }: { message: string }) => {
      annotations.push(message);
    } },
  };
}

test('keeps binary operations consistent across execution modes', async () => {
  const engine = fixture();
  const operands = ['float_a', 'float_b', 'hist_a', 'hist_b', '2'];
  const operators = ['+', '-', '*', '/', '%', '^', '==', '!=', '>', '<'];
  for (const operator of operators) {
    for (const left of operands) {
      for (const right of operands) {
        if (left === '2' && right === '2') {continue;}
        const query = left + ' ' + operator + ' ' + right;
        const sync = capture();
        const async = capture();
        const result = engine.evaluate(query, 3_000, sync.options);
        expect(await engine.evaluateAsync(query, 3_000, async.options), query)
          .toEqual(result);
        expect(async.annotations.sort(), query)
          .toEqual(sync.annotations.sort());

        const rangeSync = capture();
        const rangeAsync = capture();
        const range = engine.evaluateRange(
          query, 2_000, 3_000, 1_000, rangeSync.options,
        );
        expect(await engine.evaluateRangeAsync(
          query, 2_000, 3_000, 1_000, rangeAsync.options,
        ), query).toEqual(range);
        expect(rangeAsync.annotations.sort(), query)
          .toEqual(rangeSync.annotations.sort());
      }
    }
  }
}, 120_000);
