import { expect, test } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable } from '../src/storage/interfaces.js';

function labels(name: string, bound?: string) {
  return normalizeLabels([
    { name: '__name__', value: name },
    ...(bound === undefined ? [] : [{ name: 'le', value: bound }]),
  ]);
}

function float(name: string, bound?: string) {
  return createSample({ labels: labels(name, bound), timestamp: 0, value: 5 });
}

function native(name: string) {
  return createNativeHistogramSample({
    labels: labels(name), timestamp: 0,
    histogram: {
      representation: 'float', schema: 0, count: 10, sum: Number.NaN,
      zeroCount: 0, zeroThreshold: 0.1, negativeSpans: [],
      negativeCounts: [], positiveSpans: [{ offset: 0, length: 1 }],
      positiveCounts: [8], customValues: [], counterResetHint: 'unknown',
    },
  });
}

function engine(samples: readonly Sample[], delayed = true) {
  const storage: Queryable = {
    selectInstant: (matchers) => samples.filter((sample) =>
      matchesLabels(sample.labels, matchers)),
    selectRange: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  };
  return new PromQLQueryEngine(storage, {
    enableDelayedNameRemoval: delayed, enableExperimentalFunctions: true,
  });
}

async function checkBoth(
  query: string, samples: readonly Sample[], messages: readonly string[],
  delayed = true,
) {
  const instance = engine(samples, delayed);
  const annotations: string[] = [];
  const options = { onAnnotation: ({ message }: { message: string }) =>
    annotations.push(message) };
  const result = instance.evaluate(query, 1_000, options);
  expect(annotations).toEqual(messages);
  annotations.length = 0;
  expect(await instance.evaluateAsync(query, 1_000, options)).toEqual(result);
  expect(annotations).toEqual(messages);
  return result;
}

test.each([
  'histogram_quantile(0.5, mixed)',
  'histogram_quantiles(mixed, "q", 0.5)',
  'histogram_fraction(-Inf, 1, mixed)',
])('drops conflicting classic and native histograms for %s', async (query) => {
  const position = `1:${query.indexOf('mixed') + 1}`;
  const result = await checkBoth(query,
    [float('mixed', '1'), native('mixed')], [
    'PromQL warning: vector contains a mix of classic and native histograms '
      + `for metric name "mixed" (${position})`,
  ]);
  expect(result).toEqual({ kind: 'vector', samples: [] });
});

test('reports malformed and missing bucket labels', async () => {
  const query = 'histogram_quantile(0.5, {__name__=~"bad|missing|nan"})';
  const position = `1:${query.indexOf('{') + 1}`;
  const samples = [
    float('bad', 'hello'), float('missing'), float('nan', 'NaN'),
  ];
  const warnings = ['hello', '', 'NaN'].map((bound, index) => {
    const name = ['bad', 'missing', 'nan'][index];
    return 'PromQL warning: bucket label "le" is missing or has a malformed '
      + `value of ${JSON.stringify(bound)} for metric name "${name}" `
      + `(${position})`;
  });
  expect(await checkBoth(query, samples, warnings))
    .toEqual({ kind: 'vector', samples: [] });
});

test('warns about invalid quantiles even when the input is empty', async () => {
  for (const query of [
    'histogram_quantile(NaN, absent)',
    'histogram_quantiles(absent, "q", NaN)',
  ]) {
    const position = `1:${query.indexOf('NaN') + 1}`;
    expect(await checkBoth(query, [], [
      'PromQL warning: quantile value should be between 0 and 1, '
        + `got NaN (${position})`,
    ])).toEqual({ kind: 'vector', samples: [] });
  }
});

test('formats quantile labels and reports native NaN observations', async () => {
  const query = 'histogram_quantiles(latency, "q", 0, 1)';
  const position = `1:${query.indexOf('latency') + 1}`;
  const result = await checkBoth(query, [native('latency')], [
    'PromQL info: input to histogram_quantile has NaN observations, '
      + `result is skewed higher for metric name "latency" (${position})`,
    'PromQL info: input to histogram_quantile has NaN observations, '
      + `result is NaN for metric name "latency" (${position})`,
  ]);
  expect(result.kind).toBe('vector');
  if (result.kind === 'vector') {
    expect(result.samples.map(({ labels: values }) =>
      values.find(({ name }) => name === 'q')?.value)).toEqual(['0.0', '1.0']);
  }
  const fraction = 'histogram_fraction(-Inf, +Inf, latency)';
  await checkBoth(fraction, [native('latency')], [
    'PromQL info: input to histogram_fraction has NaN observations, '
      + 'which are excluded from all fractions for metric name "latency" '
      + `(1:${fraction.indexOf('latency') + 1})`,
  ]);
});

test('preserves infinite and NaN native histogram variance', async () => {
  const original = native('latency');
  for (const sum of [Infinity, -Infinity, Number.NaN]) {
    const sample = createNativeHistogramSample({
      labels: original.labels, timestamp: 0,
      histogram: { ...original.histogram, sum },
    });
    for (const name of ['histogram_stdvar', 'histogram_stddev']) {
      const result = await checkBoth(`${name}(latency)`, [sample], []);
      expect(result).toMatchObject({ kind: 'vector', samples: [
        expect.objectContaining({ value: Number.isNaN(sum) ? NaN : Infinity }),
      ] });
    }
  }
});

test('calculates classic fractions below and across the first bucket', async () => {
  const samples = [['1', 1], ['2', 3], ['+Inf', 10]].map(([bound, value]) =>
    createSample({ labels: labels('classic', String(bound)),
      timestamp: 0, value: Number(value) }));
  for (const [lower, upper, expected] of [
    ['-10', '-5', 0], ['-1', '0.5', 0.05], ['0', '1', 0.1],
    ['2', '5', 0], ['2', '+Inf', 0.7], ['-Inf', '+Inf', 1],
  ] as const) {
    const result = await checkBoth(
      `histogram_fraction(${lower}, ${upper}, classic)`, samples, [],
    );
    expect(result).toMatchObject({ kind: 'vector', samples: [
      expect.objectContaining({ value: expect.closeTo(expected) }),
    ] });
  }
});

test('handles incomplete and empty classic histograms', async () => {
  const buckets = (values: readonly [string, number][]) =>
    values.map(([bound, value]) =>
      createSample({ labels: labels('classic', bound), timestamp: 0, value }));
  for (const samples of [
    buckets([['1', 2]]),
    buckets([['1', 0], ['+Inf', 0]]),
    buckets([['1', 2], ['+Inf', Number.NaN]]),
  ]) {
    const result = await checkBoth(
      'histogram_fraction(0, 1, classic)', samples, [],
    );
    expect(result).toMatchObject({ kind: 'vector', samples: [
      expect.objectContaining({ value: Number.NaN }),
    ] });
  }
  const nanTotal = buckets([['1', 2], ['+Inf', Number.NaN]]);
  const reversed = await checkBoth(
    'histogram_fraction(1, 0, classic)', nanTotal, [],
  );
  expect(reversed).toMatchObject({ kind: 'vector', samples: [
    expect.objectContaining({ value: 0 }),
  ] });
});

test('handles duplicate, negative and reversed classic bucket bounds', async () => {
  const samples = [['-2', 1], ['0', 3], ['1', 2], ['1.0', 3], ['+Inf', 10]]
    .map(([bound, value]) => createSample({
      labels: labels('classic', String(bound)),
      timestamp: 0, value: Number(value),
    }));
  for (const [lower, upper, expected] of [
    ['-Inf', '-3', 0.1], ['0', '1', 0.2], ['1', '0', 0],
    ['-Inf', '+Inf', 1], ['2', '3', 0],
  ] as const) {
    const result = await checkBoth(
      `histogram_fraction(${lower}, ${upper}, classic)`, samples, [],
    );
    expect(result).toMatchObject({ kind: 'vector', samples: [
      expect.objectContaining({ value: expect.closeTo(expected) }),
    ] });
  }
  const result = await checkBoth(
    'histogram_fraction(NaN, 1, classic)', samples, [],
  );
  expect(result).toMatchObject({ kind: 'vector', samples: [
    expect.objectContaining({ value: Number.NaN }),
  ] });
});

test.each([
  [1.5, 1, false],
  [-1.5, 1, false],
  [3, 10, false],
  [-3, 1, true],
] as const)('checks adjacent bucket counts with delta %s', async (
  delta, expected, forced,
) => {
  const query = 'histogram_quantile(1, latency_bucket)';
  const samples = ['1', '10', '+Inf'].map((bound, index) => createSample({
    labels: labels('latency_bucket', bound), timestamp: 0,
    value: index === 0 ? 1e12 : 1e12 + delta,
  }));
  const messages = forced ? [
    'PromQL info: input to histogram_quantile needed to be fixed for '
      + 'monotonicity (see https://prometheus.io/docs/prometheus/latest/'
      + 'querying/functions/#histogram_quantile) for metric name '
      + `"latency_bucket" (1:${query.indexOf('latency_bucket') + 1})`,
  ] : [];
  const result = await checkBoth(query, samples, messages);
  expect(result).toMatchObject({ samples: [{ value: expected }] });
});

test.each([
  [499_999_999_999.5, 500_000_000_000.5, 10],
  [0, 1e-320, NaN],
  [1e308, 1.1e308, 10],
] as const)('handles the precision boundary for buckets %s and %s', async (
  first, next, expected,
) => {
  const samples = ['1', '10', '+Inf'].map((bound, index) => createSample({
    labels: labels('latency_bucket', bound), timestamp: 0,
    value: index === 0 ? first : next,
  }));
  const result = await checkBoth(
    'histogram_quantile(1, latency_bucket)', samples, [],
  );
  expect(result).toMatchObject({ samples: [{ value: expected }] });
});
