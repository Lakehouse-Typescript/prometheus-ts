import { expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample, CUSTOM_BUCKET_SCHEMA,
  type HistogramCounterResetHint,
} from '../src/model/histogram.js';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import {
  extendedSelectorResult, extendedSelectorResultCooperatively,
} from '../src/promql/engine/engine-extended-selector-result.js';
import type {
  PromQLQueryContext,
} from '../src/promql/engine/engine-query-cost.js';
import type { SelectorExpression } from '../src/promql/ast.js';
import type { Queryable } from '../src/storage/interfaces.js';

function labels(name: string) {
  return normalizeLabels([{ name: '__name__', value: name }]);
}

function float(name: string, timestamp: number, value: number) {
  return createSample({ labels: labels(name), timestamp, value });
}

function histogram(
  name: string, timestamp: number, count: number,
  hint: HistogramCounterResetHint = 'unknown', custom = false,
) {
  return createNativeHistogramSample({
    labels: labels(name), timestamp,
    histogram: {
      representation: 'float', schema: custom ? CUSTOM_BUCKET_SCHEMA : 0,
      count, sum: count, zeroCount: 0, zeroThreshold: 0,
      negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [count],
      customValues: custom ? [1] : [], counterResetHint: hint,
    },
  });
}

function engine(samples: readonly Sample[]) {
  const storage: Queryable = {
    selectInstant: () => [],
    selectRange: (matchers, range) => {
      const selected = samples.filter((sample) =>
        matchesLabels(sample.labels, matchers)
        && sample.timestamp >= range.start && sample.timestamp <= range.end);
      return selected.length
        ? [{ labels: selected[0]!.labels, samples: selected }] : [];
    },
    selectSeries: () => [], labelNames: () => [], labelValues: () => [],
  };
  return new PromQLQueryEngine(storage, { lookbackDeltaMs: 1_000 });
}

async function check(
  samples: readonly Sample[], query: string, timestamp: number,
  expected: object, warnings: readonly string[] = [],
) {
  const instance = engine(samples);
  const annotations: string[] = [];
  const options = { onAnnotation: ({ message }: { message: string }) =>
    annotations.push(message) };
  const result = instance.evaluate(query, timestamp, options);
  expect(result).toMatchObject(expected);
  expect(annotations).toEqual(warnings);
  annotations.length = 0;
  expect(await instance.evaluateAsync(query, timestamp, options))
    .toEqual(result);
  expect(annotations).toEqual(warnings);
}

test('interpolates, carries forward and respects the lookback boundary', async () => {
  const samples = [float('m', 1_000, 2), float('m', 2_000, 6)];
  await check(samples, 'm smoothed', 1_500,
    { samples: [{ value: 4, timestamp: 1_500 }] });
  await check(samples, 'm smoothed', 2_500, { samples: [{ value: 6 }] });
  await check(samples, 'm smoothed', 3_000, { samples: [] });
  await check(samples, 'm smoothed', 500, { samples: [] });
  await check(samples, 'm smoothed', 2_000, { samples: [{ value: 6 }] });
});

test('rejects smoothed windows outside the safe timestamp range', async () => {
  const instance = engine([float('m', 1_000, 2)]);
  const message = 'safe timestamp range';
  expect(() => instance.evaluate('m smoothed', Number.MAX_SAFE_INTEGER))
    .toThrow(message);
  await expect(instance.evaluateAsync('m smoothed', Number.MAX_SAFE_INTEGER))
    .rejects.toThrow(message);
});

test('reports mixed samples anywhere in the lookback window', async () => {
  const samples = [float('mixed', 1_000, 2), histogram('mixed', 2_000, 4)];
  await check(samples, '\n{__name__="mixed"} smoothed', 1_500,
    { samples: [] }, [
      'PromQL warning: encountered a mix of histograms and floats '
      + 'for metric name "mixed" (2:1)',
    ]);
});

test('reports incompatible histogram schemas only when interpolating', async () => {
  const samples = [histogram('mixed', 1_000, 4), histogram('mixed', 2_000, 8,
    'unknown', true)];
  await check(samples, 'mixed smoothed', 1_500, { samples: [] }, [
    'PromQL warning: vector contains a mix of histograms with exponential '
    + 'and custom buckets schemas for metric name "mixed" (1:1)',
  ]);
  await check(samples, 'mixed smoothed', 1_000,
    { samples: [{ kind: 'histogram', histogram: { count: 4 } }] });
});

test('interpolates counter resets and gauges independently', async () => {
  for (const [hint, count] of [['unknown', 2], ['gauge', 6]] as const) {
    const samples = [histogram('m', 1_000, 8, hint),
      histogram('m', 2_000, 4, hint)];
    await check(samples, 'm smoothed', 1_500, {
      samples: [{ kind: 'histogram', histogram: { count } }],
    });
    await check(samples, 'm smoothed', 2_500, {
      samples: [{ kind: 'histogram',
        histogram: { count: 4, counterResetHint: 'unknown' } }],
    });
  }
});

test('evaluates long native histogram ranges cooperatively', async () => {
  const samples = Array.from({ length: 1_032 }, (_, index) =>
    histogram('m', index * 1_000, index + 1));
  await check(samples, 'increase(m[1030s] anchored)', 1_030_000, {
    samples: [{ kind: 'histogram', histogram: { count: 1_030 } }],
  });
  await check(samples, 'increase(m[1030s] smoothed)', 1_030_500, {
    samples: [{ kind: 'histogram', histogram: { count: 1_030 } }],
  });
});

test('counts changes and counter resets across long extended float ranges',
  async () => {
    const samples = Array.from({ length: 1_026 }, (_, index) =>
      float('m_total', index * 1_000, index % 3));
    let increase = 0;
    let resets = 0;
    for (let index = 2; index < samples.length; index += 1) {
      const previous = samples[index - 1]!.value;
      const current = samples[index]!.value;
      if (current < previous) {resets += 1;}
      increase += current < previous ? current : current - previous;
    }
    for (const modifier of ['anchored', 'smoothed']) {
      const functions = modifier === 'anchored'
        ? [['increase', increase], ['resets', resets], ['changes', 1_024]]
        : [['increase', increase], ['rate', increase / 1_024]];
      for (const [name, value] of functions) {
        await check(samples, `${name}(m_total[1024s] ${modifier})`, 1_025_000, {
          samples: [{ value }],
        });
      }
    }
  });

test('excludes the exact left lookback boundary for anchored ranges', async () => {
  const samples = [float('m', 1_000, 8), float('m', 3_000, 4)];
  for (const name of ['changes', 'resets']) {
    await check(samples, `${name}(m[1s] anchored)`, 3_000,
      { samples: [{ value: 0 }] });
  }
  const inside = [float('m', 1_001, 8), float('m', 3_000, 4)];
  for (const name of ['changes', 'resets']) {
    await check(inside, `${name}(m[1s] anchored)`, 3_000,
      { samples: [{ value: 1 }] });
  }
});

test('frames standalone extended ranges at their requested boundaries', async () => {
  const samples = [0, 1, 2, 3, 4].map((value) =>
    float('m', value * 1_000, value + 1));
  for (const [modifier, values] of [
    ['anchored', [2, 3, 4, 4]],
    ['smoothed', [2.5, 3, 4, 4.5]],
  ] as const) {
    await check(samples, `m[2s] ${modifier}`, 3_500, {
      kind: 'matrix',
      series: [{ samples: values.map((value, index) => ({
        value, timestamp: [1_500, 2_000, 3_000, 3_500][index],
      })) }],
    });
  }
});

test('rejects standalone extended ranges containing histograms', async () => {
  const instance = engine([histogram('m', 1_000, 4)]);
  for (const modifier of ['anchored', 'smoothed']) {
    const query = `m[1s] ${modifier}`;
    const message = `${modifier} modifier is not supported with histograms`;
    expect(() => instance.evaluate(query, 1_500)).toThrow(message);
    await expect(instance.evaluateAsync(query, 1_500)).rejects.toThrow(message);
  }
});

test('accounts for multiple histogram resets in extended windows', async () => {
  const samples = [8, 3, 5, 2, 4].map((count, index) =>
    histogram('m', (index + 1) * 1_000, count));
  for (const [name, count] of [['increase', 9], ['rate', 2.25]] as const) {
    await check(samples, `${name}(m[4s] anchored)`, 5_000, {
      kind: 'vector',
      samples: [{ kind: 'histogram', histogram: { count } }],
    });
  }
});

test('interpolates histogram boundaries and accounts for counter resets',
  async () => {
    const gauge = [4, 6, 10, 12].map((count, index) =>
      histogram('m', (index + 1) * 1_000, count, 'gauge'));
    await check(gauge, 'delta(m[2s] smoothed)', 3_500, {
      samples: [{ kind: 'histogram', histogram: { count: 6, sum: 6 } }],
    });
    const counter = [8, 3, 5, 2, 4].map((count, index) =>
      histogram('m', (index + 1) * 1_000, count));
    const expectations = [['increase', 6.5], ['rate', 6.5 / 3]] as const;
    for (const [name, count] of expectations) {
      await check(counter, `${name}(m[3s] smoothed)`, 4_500, {
        samples: [
          { kind: 'histogram', histogram: { count: expect.closeTo(count) } },
        ],
      });
    }
  });

test('handles histogram and float transitions in extended change counts', async () => {
  const samples = [histogram('m', 1_000, 4), float('m', 2_000, 3),
    histogram('m', 3_000, 5)];
  for (const name of ['changes', 'resets']) {
    await check(samples, `${name}(m[2s] anchored)`, 3_000, {
      kind: 'vector', samples: [{ value: 2 }],
    });
  }
});

test('drops smoothed histogram windows with incompatible boundaries', async () => {
  const samples = [histogram('m', 1_000, 4), histogram('m', 2_000, 6),
    histogram('m', 3_000, 8, 'unknown', true)];
  const instance = engine(samples);
  for (const [query, timestamp] of [
    ['delta(m[1s] smoothed)', 2_500],
    ['delta(m[2s] anchored)', 3_000],
  ] as const) {
    const result = instance.evaluate(query, timestamp);
    expect(result).toMatchObject({ kind: 'vector', samples: [] });
    expect(await instance.evaluateAsync(query, timestamp)).toEqual(result);
  }
});

test('yields while framing large standalone ranges and skips stale series',
  async () => {
    const names = labels('m');
    const samples = Array.from({ length: 3_501 }, (_, index) =>
      createSample({
        labels: names, timestamp: index * 2,
        value: index === 1_000 ? NaN : index,
        ...(index === 1_000 ? { stale: true as const } : {}),
      }));
    const input = {
      kind: 'matrix' as const,
      series: [
        { labels: names, samples },
        { labels: labels('empty'), samples: [] },
        { labels: labels('old'), samples: [float('old', 500, 1)] },
        { labels: labels('stale'), samples: [createSample({
          labels: labels('stale'), timestamp: 2_000, value: NaN, stale: true,
        })] },
      ],
    };
    const selector: SelectorExpression = {
      kind: 'selector', matchers: [], rangeMs: 5_000,
      rangeModifier: 'smoothed', offsetMs: 0,
    };
    const checkTimeout = vi.fn();
    const context = { lookbackDeltaMs: 1_000, checkTimeout } as unknown as
      PromQLQueryContext;
    const expected = extendedSelectorResult(input, selector, 6_000, context);
    expect(expected.series).toHaveLength(1);
    expect(expected.series[0]?.samples).toHaveLength(2_500);
    expect(expected.series[0]?.samples[0]).toMatchObject({
      timestamp: 1_000, value: 500,
    });
    expect(expected.series[0]?.samples.at(-1)).toMatchObject({
      timestamp: 6_000, value: 3_000,
    });
    expect(checkTimeout.mock.calls.length).toBeGreaterThan(0);
    let yielded = false;
    setImmediate(() => {yielded = true;});
    expect(await extendedSelectorResultCooperatively(
      input, selector, 6_000, context,
    )).toEqual(expected);
    expect(yielded).toBe(true);
    const cancelled = new Error('query cancelled');
    let checks = 0;
    const cancelling = { ...context, checkTimeout: () => {
      if (++checks === 2) {throw cancelled;}
    } };
    await expect(extendedSelectorResultCooperatively(
      input, selector, 6_000, cancelling,
    )).rejects.toBe(cancelled);
  });
