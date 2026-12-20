import { expect, test, vi } from 'vitest';
import { createExemplar, type Exemplar } from '../src/model/exemplar.js';
import {
  normalizeLabels,
  type Label,
  type LabelMatcher,
} from '../src/model/labels.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import {
  createSample,
  type Sample,
  type TimeSeries,
} from '../src/model/sample.js';
import type {
  Queryable,
  QueryExecutionContext,
} from '../src/storage/interfaces.js';
import type { TimeSeriesDatabase } from '../src/tsdb/database.js';
import {
  encodeReadTimeSeries,
  encodeReadTimeSeriesAsync,
  iterateRawRange,
  queryMatchers,
  querySeries,
  querySeriesAsync,
  remoteReadContext,
  type SeriesGroup,
} from '../src/remote/read-encode.js';
import {
  maxRemoteReadLabelsPerSeries,
  type RemoteReadQuery,
} from '../src/remote/read-types.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'read_encode_coverage' },
  { name: 'instance', value: 'a' },
]);
const matchers: readonly LabelMatcher[] = [
  { name: '__name__', operator: '=', value: 'read_encode_coverage' },
];
const query: RemoteReadQuery = { start: 0, end: 10_000, matchers };

function sample(
  timestamp: number,
  seriesLabels: readonly Label[] = labels,
): Sample {
  return createSample({ labels: seriesLabels, timestamp, value: timestamp });
}

function histogram(timestamp: number): Sample {
  return createNativeHistogramSample({
    labels,
    timestamp,
    histogram: {
      representation: 'integer',
      schema: 0,
      count: 0n,
      sum: 0,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [],
      negativeDeltas: [],
      positiveDeltas: [],
      customValues: [],
      counterResetHint: 'unknown',
    },
  });
}

function exemplar(
  seriesLabels: readonly Label[] = labels,
  timestamp = 1,
): Exemplar {
  return createExemplar({
    seriesLabels,
    labels: [{ name: 'trace_id', value: `trace-${timestamp}` }],
    timestamp,
    value: timestamp,
  });
}

function timeSeries(
  seriesLabels: readonly Label[],
  samples: readonly Sample[],
): TimeSeries {
  return { labels: seriesLabels, samples };
}

function syncDatabase(
  raw: readonly TimeSeries[],
  exemplars: readonly Exemplar[] = [],
): TimeSeriesDatabase {
  return {
    selectRawRange: vi.fn(() => raw),
    selectExemplars: vi.fn(() => exemplars),
  } as unknown as TimeSeriesDatabase;
}

function asyncQueryable(series: readonly TimeSeries[]): Queryable {
  return {
    async *iterateRawRange() {
      yield* series;
    },
  } as unknown as Queryable;
}

function asyncDatabase(
  queryable: Queryable,
  exemplars: readonly Exemplar[] = [],
): TimeSeriesDatabase {
  return {
    prepareQuery: vi.fn(async () => queryable),
    selectExemplarsAsync: vi.fn(async () => exemplars),
  } as unknown as TimeSeriesDatabase;
}

test('rewrites external matchers and groups raw samples and exemplar-only series', () => {
  const queryWithExternalMatch = {
    ...query,
    matchers: [
      { name: 'cluster', operator: '=' as const, value: 'west' },
      { name: 'job', operator: '!=' as const, value: 'api' },
    ],
  };
  const prepared = queryMatchers(queryWithExternalMatch, {
    cluster: 'west',
    region: 'eu',
  });
  expect(prepared.matchers).toEqual([
    { name: 'cluster', operator: '=', value: '' },
    { name: 'job', operator: '!=', value: 'api' },
  ]);

  const otherLabels = normalizeLabels([
    { name: '__name__', value: 'read_encode_coverage' },
    { name: 'instance', value: 'b' },
  ]);
  const db = syncDatabase([
    timeSeries(labels, [sample(1), sample(2)]),
    timeSeries(labels, [sample(3)]),
    timeSeries(otherLabels, []),
  ], [exemplar(otherLabels)]);
  const budget = {
    remainingSeries: 5,
    remainingLabels: 100,
    remainingSamples: 10,
  };
  const groups = querySeries(db, query, { cluster: 'west' }, budget);

  expect(db.selectRawRange).toHaveBeenCalledWith(matchers, {
    start: 0,
    end: 10_000,
  });
  expect(groups).toHaveLength(2);
  expect(groups[0]?.samples).toHaveLength(3);
  expect(groups[0]?.exemplars).toEqual([]);
  expect(groups[1]?.samples).toEqual([]);
  expect(groups[1]?.exemplars).toHaveLength(1);
  expect(groups[0]?.labels).toContainEqual({ name: 'cluster', value: 'west' });
  expect(budget).toEqual({
    remainingSeries: 3,
    remainingLabels: 94,
    remainingSamples: 7,
  });
});

test('enforces synchronous series, label, and sample response budgets', () => {
  const oneSeries = [timeSeries(labels, [sample(1)])];
  expect(() => querySeries(syncDatabase(oneSeries), query, {}, {
    remainingSeries: 0, remainingLabels: 10, remainingSamples: 1,
  })).toThrow('series limit');
  expect(() => querySeries(syncDatabase(oneSeries), query, {}, {
    remainingSeries: 1, remainingLabels: 0, remainingSamples: 1,
  })).toThrow('label limit');
  expect(() => querySeries(syncDatabase(oneSeries), query, {}, {
    remainingSeries: 1, remainingLabels: 10, remainingSamples: 0,
  })).toThrow('sample limit');

  const manyLabels = normalizeLabels([
    { name: '__name__', value: 'too_many_labels' },
    ...Array.from({ length: maxRemoteReadLabelsPerSeries }, (_, index) => ({
      name: `label_${index.toString().padStart(5, '0')}`,
      value: 'x',
    })),
  ]);
  expect(manyLabels).toHaveLength(maxRemoteReadLabelsPerSeries + 1);
  expect(() =>
    querySeries(
      syncDatabase([timeSeries(manyLabels, [sample(1, manyLabels)])]),
      query,
      {},
      {
        remainingSeries: 1,
        remainingLabels: manyLabels.length + 1,
        remainingSamples: 1,
      },
    ),
  ).toThrow('series exceeds its label limit');
});

test('applies external labels and matchers consistently in asynchronous reads', async () => {
  const externalLabels = { cluster: 'west', region: 'eu' };
  const externalQuery = {
    ...query,
    matchers: [...matchers, {
      name: 'cluster', operator: '=' as const, value: 'west',
    }],
  };
  const raw = [timeSeries(labels, [sample(1)])];
  const examples = [exemplar()];
  const database = asyncDatabase(asyncQueryable(raw), examples);
  const expected = querySeries(
    syncDatabase(raw, examples), externalQuery, externalLabels,
  );

  const actual = await querySeriesAsync(
    database, externalQuery, externalLabels,
  );
  expect(actual).toEqual(expected);
  expect(database.prepareQuery).toHaveBeenCalledWith([{
    start: 0,
    end: 10_000,
    matchers: [...matchers, { name: 'cluster', operator: '=', value: '' }],
  }], expect.any(Object));
  expect(expected[0]?.labels).toContainEqual({ name: 'region', value: 'eu' });
  const withoutExemplars = await querySeriesAsync(
    database, externalQuery, externalLabels, undefined, undefined, false,
  );
  expect(withoutExemplars[0]?.exemplars).toEqual([]);
  expect(database.selectExemplarsAsync).toHaveBeenCalledTimes(1);
});

test('checks cancellation and iterates through iterator and selection fallbacks', async () => {
  expect(() => remoteReadContext().checkTimeout()).not.toThrow();
  const controller = new AbortController();
  const reason = new Error('cancelled remote read');
  controller.abort(reason);
  expect(() => remoteReadContext(controller.signal).checkTimeout()).toThrow(
    reason,
  );
  const signalWithoutReason = { aborted: true, reason: null } as AbortSignal;
  expect(() => remoteReadContext(signalWithoutReason).checkTimeout()).toThrow(
    'request was cancelled',
  );

  const checkTimeout = vi.fn();
  const context = { checkTimeout } as unknown as QueryExecutionContext;
  const iteratorResults: TimeSeries[] = [];
  for await (const item of iterateRawRange(
    asyncQueryable([timeSeries(labels, [])]),
    matchers,
    { start: 0, end: 1 },
    context,
  )) {
    iteratorResults.push(item);
  }
  expect(iteratorResults).toHaveLength(1);

  const manySeries = Array.from({ length: 4_096 }, () =>
    timeSeries(labels, []),
  );
  const fallback = {
    selectRawRange: () => manySeries,
    selectRange: () => [],
  } as unknown as Queryable;
  let iterated = 0;
  for await (const _item of iterateRawRange(
    fallback,
    matchers,
    { start: 0, end: 1 },
    context,
  )) {
    iterated += 1;
  }
  expect(iterated).toBe(4_096);
  expect(checkTimeout.mock.calls.length).toBeGreaterThan(4_096);

  const selectFallback = {
    selectRawRange: undefined,
    selectRange: () => [timeSeries(labels, [])],
  } as unknown as Queryable;
  const selected: TimeSeries[] = [];
  for await (const item of iterateRawRange(
    selectFallback,
    matchers,
    { start: 0, end: 1 },
    context,
  )) {
    selected.push(item);
  }
  expect(selected).toHaveLength(1);
});

test('enforces asynchronous response budgets and honors aborted queries', async () => {
  const oneSeries = [timeSeries(labels, [sample(1)])];
  const database = asyncDatabase(asyncQueryable(oneSeries));
  await expect(querySeriesAsync(database, query, {}, undefined, {
    remainingSeries: 0, remainingLabels: 10, remainingSamples: 1,
  })).rejects.toThrow('series limit');
  await expect(querySeriesAsync(database, query, {}, undefined, {
    remainingSeries: 1, remainingLabels: 0, remainingSamples: 1,
  })).rejects.toThrow('label limit');
  await expect(querySeriesAsync(database, query, {}, undefined, {
    remainingSeries: 1, remainingLabels: 10, remainingSamples: 0,
  })).rejects.toThrow('sample limit');

  const manyLabels = normalizeLabels([
    { name: '__name__', value: 'too_many_labels' },
    ...Array.from({ length: maxRemoteReadLabelsPerSeries }, (_, index) => ({
      name: `async_label_${index.toString().padStart(5, '0')}`,
      value: 'x',
    })),
  ]);
  await expect(
    querySeriesAsync(
      asyncDatabase(
        asyncQueryable([timeSeries(manyLabels, [sample(1, manyLabels)])]),
      ),
      query,
      {},
    ),
  ).rejects.toThrow('series exceeds its label limit');

  const controller = new AbortController();
  controller.abort(new Error('cancelled before query read'));
  await expect(
    querySeriesAsync(database, query, {}, controller.signal),
  ).rejects.toThrow('cancelled before query read');
});

test('yields while collecting many asynchronous samples, series, and exemplars', async () => {
  const firstSeriesLabels = normalizeLabels([
    { name: '__name__', value: 'read_encode_coverage' },
    { name: 'instance', value: '0000' },
  ]);
  const firstSeries = timeSeries(
    firstSeriesLabels,
    Array.from({ length: 4_096 }, (_, index) =>
      sample(index + 1, firstSeriesLabels),
    ),
  );
  const remainingSeries = Array.from({ length: 511 }, (_, index) => {
    const itemLabels = normalizeLabels([
      { name: '__name__', value: 'read_encode_coverage' },
      { name: 'instance', value: (index + 1).toString().padStart(4, '0') },
    ]);
    return timeSeries(itemLabels, [sample(5_000 + index, itemLabels)]);
  });
  const examples = Array.from({ length: 4_096 }, (_, index) =>
    exemplar(firstSeriesLabels, index + 1),
  );
  const database = asyncDatabase(asyncQueryable([
    timeSeries(firstSeriesLabels, []),
    firstSeries,
    ...remainingSeries,
  ]), examples);
  const groups = await querySeriesAsync(database, query, {});

  expect(groups).toHaveLength(512);
  expect(groups[0]?.samples).toHaveLength(4_096);
  expect(groups[0]?.exemplars).toHaveLength(4_096);
});

test('encodes float, histogram, and exemplar series with size and cooperative boundaries', async () => {
  const examples = Array.from({ length: 4_096 }, (_, index) =>
    exemplar(labels, index + 1),
  );
  const samples = [
    ...Array.from({ length: 4_095 }, (_, index) => sample(index + 1)),
    histogram(4_096),
  ];
  const group: SeriesGroup = { labels, samples, exemplars: examples };
  expect(encodeReadTimeSeries(group).length).toBeGreaterThan(0);
  expect(() => encodeReadTimeSeries(group, 0)).toThrow('response exceeds');

  const checkTimeout = vi.fn();
  const encoded = await encodeReadTimeSeriesAsync(group, { checkTimeout });
  expect(encoded.length).toBeGreaterThan(0);
  expect(checkTimeout.mock.calls.length).toBeGreaterThanOrEqual(4);
  await expect(
    encodeReadTimeSeriesAsync(group, { checkTimeout }, 0),
  ).rejects.toThrow('response exceeds');
});
