import { expect, test } from 'vitest';
import {
  compareLabelSets, matchesLabels, normalizeLabels,
} from '../src/model/labels.js';
import {
  createSample, type Sample, type TimeSeries,
} from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import type { Queryable, TimeRange } from '../src/storage/interfaces.js';
import type { LabelMatcher } from '../src/model/labels.js';

function sample(name: string, labels: Record<string, string>, value = 1) {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: name },
      ...Object.entries(labels).map(([key, value]) => ({ name: key, value })),
    ]),
    timestamp: 0, value,
  });
}

function engine(samples: readonly Sample[]) {
  const storage: Queryable = {
    selectInstant: (matchers) => samples.filter((item) =>
      matchesLabels(item.labels, matchers)),
    selectRange: () => [], selectSeries: () => [],
    labelNames: () => [], labelValues: () => [],
  };
  return new PromQLQueryEngine(storage, { enableExperimentalFunctions: true });
}

test('evaluates large scalar-vector operations in both directions', async () => {
  const samples = Array.from({ length: 1_100 }, (_, index) =>
    sample('metric', { instance: String(index) }, index));
  const queryEngine = engine(samples);
  for (const query of ['metric * 2', '2 * metric', 'metric > bool 500']) {
    const result = queryEngine.evaluate(query, 1_000);
    expect(result.kind).toBe('vector');
    if (result.kind === 'vector') {expect(result.samples).toHaveLength(1_100);}
    expect(await queryEngine.evaluateAsync(query, 1_000)).toEqual(result);
  }
});

test('merges many info series while preserving existing labels', async () => {
  const samples = Array.from({ length: 1_101 }, (_, index) => {
    const identity = { job: 'api', instance: String(index) };
    return [sample('up', { ...identity, zone: 'local' }),
      sample('target_info', { ...identity, team: 'infra', zone: 'remote' })];
  }).flat();
  const queryEngine = engine(samples);
  const result = queryEngine.evaluate('info(up)', 1_000);
  expect(result.kind).toBe('vector');
  if (result.kind === 'vector') {
    expect(result.samples).toHaveLength(1_101);
    for (const item of result.samples) {
      expect(item.labels).toEqual(expect.arrayContaining([
        { name: 'team', value: 'infra' }, { name: 'zone', value: 'local' },
      ]));
    }
  }
  expect(await queryEngine.evaluateAsync('info(up)', 1_000)).toEqual(result);
});

test('evaluates date functions across a large vector cooperatively', async () => {
  const samples = Array.from({ length: 1_025 }, (_, index) =>
    sample('timestamp_value', { instance: String(index) }, index * 86_400));
  const queryEngine = engine(samples);
  const result = queryEngine.evaluate('day_of_month(timestamp_value)', 1_000);
  expect(result.kind).toBe('vector');
  if (result.kind === 'vector') {
    expect(result.samples).toHaveLength(samples.length);
    expect(result.samples[0]?.value).toBe(1);
  }
  const asynchronous = await queryEngine.evaluateAsync(
    'day_of_month(timestamp_value)', 1_000,
  );
  expect(asynchronous).toEqual(result);
});

test('uses the newest info series and rejects ambiguous ties', async () => {
  const identity = { job: 'api', instance: 'one' };
  const old = sample('target_info', { ...identity, team: 'old' });
  const newest = createSample({ ...
    sample('target_info', { ...identity, team: 'new' }), timestamp: 500,
  });
  const queryEngine = engine([sample('up', identity), newest, old]);
  const result = queryEngine.evaluate('info(up)', 1_000);
  expect(result).toMatchObject({ samples: [{
    labels: expect.arrayContaining([{ name: 'team', value: 'new' }]),
  }] });
  expect(await queryEngine.evaluateAsync('info(up)', 1_000)).toEqual(result);

  const conflicting = engine([sample('up', identity), old,
    sample('target_info', { ...identity, team: 'other' })]);
  expect(() => conflicting.evaluate('info(up)', 1_000))
    .toThrow('conflicting target_info series');
  await expect(conflicting.evaluateAsync('info(up)', 1_000))
    .rejects.toThrow('conflicting target_info series');
});

test('calculates fractions across a large classic histogram', async () => {
  const samples = Array.from({ length: 1_030 }, (_, index) =>
    sample('duration_bucket', { le: String(index + 1) }, index + 1));
  samples.push(sample('duration_bucket', { le: '+Inf' }, 1_040));
  const queryEngine = engine(samples.reverse());
  const query = 'histogram_fraction(1024.5, +Inf, duration_bucket)';
  const result = queryEngine.evaluate(query, 1_000);
  expect(result).toMatchObject({ samples: [
    expect.objectContaining({ value: expect.closeTo(15.5 / 1_040) }),
  ] });
  expect(await queryEngine.evaluateAsync(query, 1_000)).toEqual(result);
});

test('calculates fractions across many classic histogram series', async () => {
  const samples = Array.from({ length: 700 }, (_, index) => {
    const instance = String(index);
    return [
      sample('duration_bucket', { instance, le: '1' }, 1),
      sample('duration_bucket', { instance, le: '2' }, 2),
      sample('duration_bucket', { instance, le: '+Inf' }, 3),
    ];
  }).flat();
  const queryEngine = engine(samples.reverse());
  const query = 'histogram_fraction(1, 2, duration_bucket)';
  const result = queryEngine.evaluate(query, 1_000);
  expect(result.kind).toBe('vector');
  if (result.kind === 'vector') {
    expect(result.samples).toHaveLength(700);
    expect(result.samples.every(({ value }) => value === 1 / 3)).toBe(true);
  }
  const asynchronous = await queryEngine.evaluateAsync(query, 1_000);
  expect(JSON.stringify(asynchronous)).toBe(JSON.stringify(result));
});

test('calculates multiple quantiles across many histogram series', async () => {
  const samples = Array.from({ length: 1_025 }, (_, index) => {
    const instance = String(index);
    return [
      sample('duration_bucket', { instance, le: '1' }, 1),
      sample('duration_bucket', { instance, le: '+Inf' }, 2),
    ];
  }).flat();
  const queryEngine = engine(samples.reverse());
  const query = 'histogram_quantiles(duration_bucket, "quantile", 0.5, 1)';
  const result = queryEngine.evaluate(query, 1_000);
  expect(result.kind).toBe('vector');
  if (result.kind === 'vector') {
    expect(result.samples).toHaveLength(2_050);
    expect(result.samples.every(({ value }) => value === 1)).toBe(true);
    expect(new Set(result.samples.map(({ labels }) =>
      labels.find(({ name }) => name === 'quantile')?.value)))
      .toEqual(new Set(['0.5', '1.0']));
  }
  expect(await queryEngine.evaluateAsync(query, 1_000)).toEqual(result);
});

test('evaluates large subqueries on the aligned time grid', async () => {
  const samples = Array.from({ length: 1_025 }, (_, index) =>
    sample('metric', { instance: String(index) }, index));
  const queryEngine = engine(samples);
  for (const [query, timestamp, seriesCount, samplesPerSeries] of [
    ['metric[1s:1s]', 1_000, 1_025, 1],
    ['metric[33s:1s]', 32_000, 1_025, 33],
  ] as const) {
    const result = queryEngine.evaluate(query, timestamp);
    expect(result.kind).toBe('matrix');
    if (result.kind === 'matrix') {
      expect(result.series).toHaveLength(seriesCount);
      expect(result.series.every(({ samples: values }) =>
        values.length === samplesPerSeries)).toBe(true);
    }
    expect(await queryEngine.evaluateAsync(query, timestamp)).toEqual(result);
  }
  const oversized = 'metric[1000001ms:1ms]';
  expect(() => queryEngine.evaluate(oversized, 1_000))
    .toThrow('subquery evaluation limit');
  await expect(queryEngine.evaluateAsync(oversized, 1_000))
    .rejects.toThrow('subquery evaluation limit');
});

test('streams and orders large selections from an unordered storage', async () => {
  const dense = Array.from({ length: 1_100 }, (_, index) => createSample({
    labels: normalizeLabels([{ name: '__name__', value: 'dense' }]),
    timestamp: index + 1, value: index % 13 === 0 ? NaN : index,
    ...(index % 13 === 0 ? { stale: true as const } : {}),
  }));
  const instances = Array.from({ length: 1_100 }, (_, index) =>
    sample('instant_metric', { instance: String(index) }, index))
    .sort((left, right) => compareLabelSets(left.labels, right.labels));
  const all: TimeSeries[] = [
    { labels: dense[0]!.labels, samples: dense },
    ...instances.map((item) => ({ labels: item.labels, samples: [item] })),
  ];
  const range = (
    matchers: readonly LabelMatcher[], bounds: TimeRange, raw: boolean,
  ) =>
    all.filter(({ labels }) => matchesLabels(labels, matchers))
      .map(({ labels, samples }) => ({
        labels, samples: samples.filter((item) => item.timestamp >= bounds.start
          && item.timestamp <= bounds.end && (raw || !item.stale)),
      })).filter(({ samples }) => samples.length > 0);
  const instant = (matchers: readonly LabelMatcher[]) => instances
    .filter((item) => matchesLabels(item.labels, matchers));
  let rawReads = 0;
  let instantReads = 0;
  const storage: Queryable = {
    instantSeriesAreLabelOrdered: false,
    selectInstant: (matchers) => instant(matchers),
    async *iterateInstant(matchers) {
      instantReads += 1;
      yield* instant(matchers).toReversed();
    },
    selectRange: (matchers, bounds) => range(matchers, bounds, false),
    async *iterateRawRange(matchers, bounds) {
      rawReads += 1;
      yield* range(matchers, bounds, true).toReversed();
    },
    selectSeries: () => [], labelNames: () => [], labelValues: () => [],
  };
  const queryEngine = new PromQLQueryEngine(storage);
  for (const query of ['dense[2s]', 'dense smoothed', 'instant_metric']) {
    const expected = queryEngine.evaluate(query, 2_000);
    let yielded = false;
    setImmediate(() => {yielded = true;});
    expect(await queryEngine.evaluateAsync(query, 2_000)).toEqual(expected);
    expect(yielded).toBe(true);
  }
  expect(rawReads).toBeGreaterThan(0);
  expect(instantReads).toBeGreaterThan(0);
});

test('interpolates dense and wide smoothed selections cooperatively', async () => {
  const denseLabels = normalizeLabels([{ name: '__name__', value: 'dense' }]);
  const dense = Array.from({ length: 1_025 }, (_, index) => createSample({
    labels: denseLabels, timestamp: 1_000 + index * 2, value: index,
  }));
  const wide = Array.from({ length: 1_025 }, (_, index) => {
    const labels = sample('wide', { instance: String(index) }).labels;
    return {
      labels,
      samples: [1_000, 2_000].map((timestamp, position) => createSample({
        labels, timestamp, value: index + position * 2,
      })),
    };
  });
  const all: TimeSeries[] = [{ labels: denseLabels, samples: dense }, ...wide];
  const storage: Queryable = {
    selectInstant: () => [],
    selectRange: (matchers, range) => all
      .filter(({ labels }) => matchesLabels(labels, matchers))
      .map(({ labels, samples }) => ({
        labels, samples: samples.filter((item) =>
          item.timestamp >= range.start && item.timestamp <= range.end),
      })).filter(({ samples }) => samples.length > 0),
    selectSeries: () => [], labelNames: () => [], labelValues: () => [],
  };
  const queryEngine = new PromQLQueryEngine(storage, {
    lookbackDeltaMs: 2_000,
  });
  for (const [query, count, value] of [
    ['dense smoothed', 1, 256], ['wide smoothed', 1_025, 1.024],
  ] as const) {
    const result = queryEngine.evaluate(query, 1_512);
    expect(result.kind).toBe('vector');
    if (result.kind === 'vector') {
      expect(result.samples).toHaveLength(count);
      expect(result.samples[0]?.value).toBeCloseTo(value);
    }
    expect(await queryEngine.evaluateAsync(query, 1_512)).toEqual(result);
  }
});
