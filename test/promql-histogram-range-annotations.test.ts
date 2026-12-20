import { describe, expect, test } from 'vitest';
import {
  createNativeHistogramSample, type HistogramCounterResetHint,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);

function histogram(
  timestamp: number, count: number, counterResetHint: HistogramCounterResetHint,
) {
  return createNativeHistogramSample({
    labels, timestamp,
    histogram: {
      representation: 'float', schema: 0, count, sum: count,
      zeroCount: count, zeroThreshold: 0.1,
      negativeSpans: [], negativeCounts: [],
      positiveSpans: [], positiveCounts: [], customValues: [], counterResetHint,
    },
  });
}

function makeEngine(samples: readonly Sample[]) {
  const storage: Queryable = {
    selectInstant: () => [], selectRange: () => [{ labels, samples }],
    selectSeries: () => [], labelNames: () => [], labelValues: () => [],
  };
  return new PromQLQueryEngine(storage);
}

function customHistogram(
  timestamp: number, count: number, counterResetHint: HistogramCounterResetHint,
) {
  return createNativeHistogramSample({
    labels, timestamp,
    histogram: {
      representation: 'float', schema: -53, count, sum: count,
      zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [count],
      customValues: [1], counterResetHint,
    },
  });
}

describe('native histogram range annotations', () => {
  test.each(['rate', 'increase', 'irate'])(
    '%s warns about gauges and still returns a result', async (name) => {
    const engine = makeEngine([
      histogram(1_000, 2, 'gauge'), histogram(2_000, 4, 'gauge'),
    ]);
    const query = `${name}(requests[3s])`;
    const warning = 'PromQL warning: this native histogram metric '
      + 'is not a counter: '
      + `"requests" (1:${name.length + 2})`;
    const messages: string[] = [];
    const options = {
      onAnnotation: ({ message }: { message: string }) =>
        messages.push(message),
    };
    const result = engine.evaluate(query, 2_000, options);
    expect(result.kind).toBe('vector');
    if (result.kind === 'vector') {expect(result.samples).toHaveLength(1);}
    expect(messages).toEqual([warning]);
    messages.length = 0;
    expect(await engine.evaluateAsync(query, 2_000, options)).toEqual(result);
    expect(messages).toEqual([warning]);
  });

  test.each(['delta', 'idelta'])(
    '%s warns about counters and still returns a result', (name) => {
    const engine = makeEngine([
      histogram(1_000, 2, 'unknown'), histogram(2_000, 4, 'unknown'),
    ]);
    const messages: string[] = [];
    const result = engine.evaluate(`${name}(requests[3s])`, 2_000, {
      onAnnotation: ({ message }) => messages.push(message),
    });
    expect(result.kind).toBe('vector');
    if (result.kind === 'vector') {expect(result.samples).toHaveLength(1);}
    expect(messages).toEqual([
      "PromQL warning: this native histogram metric is not a gauge: "
        + `"requests" (1:${name.length + 2})`,
    ]);
  });

  test.each(['idelta', 'irate'])(
    '%s ignores earlier floats and their warnings', (name) => {
    const engine = makeEngine([
      createSample({ labels, timestamp: 500, value: 1 }),
      histogram(1_000, 2, 'gauge'), histogram(2_000, 4, 'gauge'),
    ]);
    const messages: string[] = [];
    const result = engine.evaluate(`${name}(requests[3s])`, 2_000, {
      onAnnotation: ({ message }) => messages.push(message),
    });
    expect(result.kind).toBe('vector');
    if (result.kind === 'vector') {expect(result.samples).toHaveLength(1);}
    expect(messages).toHaveLength(name === 'irate' ? 1 : 0);
  });

  test('reports mixed samples at the range argument position', () => {
    const engine = makeEngine([
      createSample({ labels, timestamp: 1_000, value: 1 }),
      histogram(2_000, 4, 'gauge'),
    ]);
    const messages: string[] = [];
    engine.evaluate('rate(\n requests[3s])', 2_000, {
      onAnnotation: ({ message }) => messages.push(message),
    });
    expect(messages).toEqual([
      'PromQL warning: encountered a mix of histograms and floats '
        + 'for metric name "requests" (2:2)',
    ]);
  });

  test('uses the new layout after a counter reset', async () => {
    const engine = makeEngine([
      histogram(1_000, 4, 'unknown'), customHistogram(2_000, 6, 'unknown'),
    ]);
    const messages: string[] = [];
    const options = { onAnnotation: ({ message }: { message: string }) => {
      messages.push(message);
    } };
    const result = engine.evaluate('irate(requests[3s])', 2_000, options);
    expect(result).toMatchObject({
      kind: 'vector', samples: [{ kind: 'histogram', histogram: { count: 6 } }],
    });
    expect(await engine.evaluateAsync('irate(requests[3s])', 2_000, options))
      .toEqual(result);
    expect(messages).toEqual([]);
    expect(engine.evaluate('delta(requests[3s])', 2_000, options))
      .toMatchObject({ kind: 'vector', samples: [] });
    expect(messages).toEqual([
      'PromQL warning: vector contains a mix of histograms '
        + 'with exponential and custom buckets schemas '
        + 'for metric name "requests" (1:7)',
    ]);
  });

  test('reports incompatible layouts when a reset is explicitly absent', () => {
    const engine = makeEngine([
      histogram(1_000, 4, 'unknown'), customHistogram(2_000, 6, 'no-reset'),
    ]);
    const messages: string[] = [];
    expect(engine.evaluate('rate(requests[3s])', 2_000, {
      onAnnotation: ({ message }) => messages.push(message),
    })).toMatchObject({ kind: 'vector', samples: [] });
    expect(messages[0]).toContain('exponential and custom buckets schemas');
  });
});
