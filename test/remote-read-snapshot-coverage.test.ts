import { describe, expect, test, vi } from 'vitest';
import {
  matchesLabels,
  normalizeLabels,
  type LabelMatcher,
} from '../src/model/labels.js';
import {
  createSample,
  type Sample,
  type TimeSeries,
} from '../src/model/sample.js';
import type {
  QueryExecutionContext,
  Queryable,
  TimeRange,
} from '../src/storage/interfaces.js';
import { RemoteReadSnapshot } from '../src/remote/read-snapshot.js';

const allMatcher: readonly LabelMatcher[] = [
  { name: 'job', operator: '=', value: 'api' },
];

function series(
  name: string,
  points: readonly { timestamp: number; value: number; stale?: boolean }[],
): TimeSeries {
  const labels = normalizeLabels([
    { name: '__name__', value: name },
    { name: 'job', value: 'api' },
  ]);
  return {
    labels,
    samples: points.map(({ timestamp, value, stale }) =>
      createSample({ labels, timestamp, value, stale }),
    ),
  };
}

function queryable(
  items: readonly TimeSeries[],
  withIterator = true,
): Queryable {
  const select = (
    matchers: readonly LabelMatcher[],
    range?: TimeRange,
  ): readonly TimeSeries[] =>
    items
      .filter((item) => matchesLabels(item.labels, matchers))
      .map((item) => ({
        labels: item.labels,
        samples: item.samples.filter(
          (sample) =>
            !range ||
            (sample.timestamp >= range.start && sample.timestamp <= range.end),
        ),
      }))
      .filter((item) => item.samples.length > 0);
  const local: Record<string, unknown> = {
    selectInstant: (
      matchers: readonly LabelMatcher[],
      timestamp: number,
      lookbackMs: number,
    ) =>
      select(matchers, {
        start: timestamp - lookbackMs,
        end: timestamp,
      }).flatMap((item) => item.samples),
    selectRawRange: select,
    selectRange: select,
    selectSeries: (matchers: readonly LabelMatcher[], range?: TimeRange) =>
      select(matchers, range),
    labelNames: (matchers: readonly LabelMatcher[] = []) => [
      ...new Set(
        select(matchers).flatMap((item) =>
          item.labels.map((label) => label.name),
        ),
      ),
    ],
    labelValues: (name: string, matchers: readonly LabelMatcher[] = []) => [
      ...new Set(
        select(matchers).flatMap((item) =>
          item.labels
            .filter((label) => label.name === name)
            .map((label) => label.value),
        ),
      ),
    ],
  };
  if (withIterator) {
    local.iterateRawRange = async function* (
      matchers: readonly LabelMatcher[],
      range: TimeRange,
    ) {
      for (const item of select(matchers, range)) {
        yield item;
      }
    };
  }
  return local as unknown as Queryable;
}

function context(
  checkTimeout = vi.fn(),
  callbacks = true,
): QueryExecutionContext {
  return {
    checkTimeout,
    ...(callbacks ? { onSeriesRead: vi.fn(), onSampleRead: vi.fn() } : {}),
  } as unknown as QueryExecutionContext;
}

describe('remote read snapshot', () => {
  test('merges local-preferred samples and filters stale or out-of-lookback values', async () => {
    const local = [
      series('a', [
        { timestamp: 1, value: 10 },
        { timestamp: 3, value: 30 },
      ]),
    ];
    const remote = [
      series('a', [{ timestamp: 2, value: 20 }, { timestamp: 3, value: 300 }]),
      series('b', [{ timestamp: 3, value: 5 }]),
      series('stale', [{ timestamp: 3, value: Number.NaN, stale: true }]),
    ];
    const snapshot = new RemoteReadSnapshot(queryable(local), remote);
    const range = { start: 1, end: 3 };
    expect(
      snapshot
        .selectRange(allMatcher, range)
        .map((item) => item.samples.map((sample) => sample.value)),
    ).toEqual([[10, 20, 30], [5]]);
    expect(
      snapshot.selectInstant(allMatcher, 3, 2).map((sample) => sample.value),
    ).toEqual([30, 5]);

    const iterated: number[] = [];
    for await (const sample of snapshot.iterateInstant(
      allMatcher,
      3,
      2,
      context(),
    )) {
      iterated.push(sample.value);
    }
    expect(iterated.sort((left, right) => left - right)).toEqual([5, 30]);
    const raw: number[][] = [];
    for await (const item of snapshot.iterateRawRange(allMatcher, range)) {
      raw.push(item.samples.map((sample) => sample.value));
    }
    expect(raw).toEqual([[10, 20, 30], [5], [Number.NaN]]);

    expect(snapshot.selectSeries(allMatcher, range)).toHaveLength(3);
    expect(
      snapshot.selectSeries([{ name: 'job', operator: '=', value: 'missing' }]),
    ).toEqual([]);
    expect(snapshot.labelNames(allMatcher)).toEqual(['__name__', 'job']);
    expect(snapshot.labelValues('__name__', allMatcher)).toEqual([
      'a',
      'b',
      'stale',
    ]);
    expect(snapshot.labelValues('missing', allMatcher)).toEqual([]);
    expect(() => snapshot.selectInstant(allMatcher, Number.NaN, 1)).toThrow(
      'Query timestamp must be safe integer',
    );
    expect(() => snapshot.selectInstant(allMatcher, 3, -1)).toThrow(
      'lookbackMs must be non-negative',
    );
    await expect(async () => {
      for await (const _sample of snapshot.iterateInstant(
        allMatcher,
        Number.POSITIVE_INFINITY,
        1,
      )) {
        /* consume */
      }
    }).rejects.toThrow('Query timestamp must be safe integer');
    await expect(async () => {
      for await (const _sample of snapshot.iterateInstant(
        allMatcher,
        3,
        Number.NaN,
      )) {
        /* consume */
      }
    }).rejects.toThrow('lookbackMs must be non-negative');
  });

  test('estimates synchronous and asynchronous query costs after merging duplicate and stale samples', async () => {
    const local = [
      series('a', [
        { timestamp: 1, value: 1 },
        { timestamp: 10, value: 10 },
        { timestamp: 15, value: Number.NaN, stale: true },
      ]),
    ];
    const remote = [series('a', [
      { timestamp: 10, value: 100 }, { timestamp: 20, value: 20 },
    ])];
    const snapshot = new RemoteReadSnapshot(queryable(local), remote);
    const selector = {
      start: 0,
      end: 20,
      matchers: allMatcher,
      estimatedEvaluations: 3,
      sampleWindowMs: 10,
    };
    expect(snapshot.estimateQueryCost([selector], context())).toEqual({
      seriesTouched: 1,
      samplesRead: 4,
    });

    const checks = vi.fn();
    const callbacks = context(checks);
    expect(
      await snapshot.estimateQueryCostAsync([selector], callbacks),
    ).toEqual({ seriesTouched: 1, samplesRead: 4 });
    expect(
      (callbacks as unknown as { onSeriesRead: ReturnType<typeof vi.fn> })
        .onSeriesRead,
    ).toHaveBeenCalledTimes(1);
    expect(
      (callbacks as unknown as { onSampleRead: ReturnType<typeof vi.fn> })
        .onSampleRead,
    ).toHaveBeenCalledTimes(3);
    expect(checks).toHaveBeenCalled();

    const instant = {
      ...selector,
      instantSamplesPerEvaluation: 2,
      estimatedEvaluations: 4,
    };
    expect(snapshot.estimateQueryCost([instant], context())).toEqual({
      seriesTouched: 1,
      samplesRead: 8,
    });
    expect(await snapshot.estimateQueryCostAsync([instant], context())).toEqual(
      { seriesTouched: 1, samplesRead: 8 },
    );
    expect(await snapshot.estimateQueryCostAsync([], context())).toEqual({
      seriesTouched: 0,
      samplesRead: 0,
    });
  });

  test('yields while estimating, merging, and iterating large snapshots', async () => {
    const many = Array.from({ length: 512 }, (_, index) =>
      series(`series_${index}`, [{ timestamp: 10, value: index }]),
    );
    const snapshot = new RemoteReadSnapshot(queryable([]), many);
    const checks = vi.fn();
    const selected = await snapshot.estimateQueryCostAsync([{
      start: 0, end: 20, matchers: allMatcher,
    }], context(checks, false));
    expect(selected).toEqual({ seriesTouched: 512, samplesRead: 512 });
    expect(checks.mock.calls.length).toBeGreaterThan(1_000);

    const noIterator = new RemoteReadSnapshot(queryable(many, false), []);
    const raw: TimeSeries[] = [];
    for await (const item of noIterator.iterateRawRange(
      allMatcher,
      { start: 0, end: 20 },
      context(),
    )) {
      raw.push(item);
    }
    expect(raw).toHaveLength(512);

    const instant: Sample[] = [];
    for await (const sample of noIterator.iterateInstant(
      allMatcher,
      10,
      1,
      context(),
    )) {
      instant.push(sample);
    }
    expect(instant).toHaveLength(512);
  });

  test('estimates with range-only storage and filters remote samples', async () => {
    const local = queryable([series('a', [{ timestamp: 2, value: 2 }])], false);
    local.selectRawRange = undefined;
    const select = vi.spyOn(local, 'selectRange');
    const snapshot = new RemoteReadSnapshot(local, [
      series('a', [
        { timestamp: 1, value: 1 }, { timestamp: 2, value: 200 },
        { timestamp: 8, value: 8 },
      ]),
      series('b', [{ timestamp: 3, value: 3 }]),
      series('stale', [{ timestamp: 2, value: Number.NaN, stale: true }]),
      series('excluded', [{ timestamp: 2, value: 20 }]),
    ]);
    const matchers: readonly LabelMatcher[] = [
      ...allMatcher, { name: '__name__', operator: '!=', value: 'excluded' },
    ];
    const selector = { start: 1, end: 3, matchers };
    const expected = { seriesTouched: 2, samplesRead: 3 };
    expect(snapshot.estimateQueryCost([selector], context())).toEqual(expected);
    expect(await snapshot.estimateQueryCostAsync([selector], context()))
      .toEqual(expected);
    const actual: TimeSeries[] = [];
    for await (const item of snapshot.iterateRawRange(matchers, selector)) {
      actual.push(item);
    }
    expect(actual.map(({ samples }) => samples.map(({ value }) => value)))
      .toEqual([[1, 2], [3], [Number.NaN]]);
    expect(select).toHaveBeenCalled();
  });

  test('yields while estimating large individual series', async () => {
    const points = Array.from({ length: 4_100 }, (_, index) => ({
      timestamp: index + 1, value: index,
    }));
    const remote = [series('a', points)];
    const snapshot = new RemoteReadSnapshot(queryable([]), remote);
    const selector = { start: 1, end: 4_100, matchers: allMatcher };
    const expected = snapshot.estimateQueryCost([selector], context());
    expect(await snapshot.estimateQueryCostAsync([selector], context()))
      .toEqual(expected);
    expect(expected).toEqual({ seriesTouched: 1, samplesRead: 4_100 });
  });
});
