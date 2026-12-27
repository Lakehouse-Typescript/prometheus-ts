import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  labelsFingerprint,
  matchesLabels,
  normalizeLabels,
  type LabelMatcher,
} from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type {
  DatabaseLabelQueryContext,
} from '../src/tsdb/database/runtime.js';
import type { HeadSeries } from '../src/tsdb/database/early.js';
import {
  DatabaseLabelQueryService,
} from '../src/tsdb/database/services/label-query.js';
import {
  readPrometheusBlockIndex,
} from '../src/tsdb/prometheus-block/index-reading.js';
import {
  writePrometheusBlock,
} from '../src/tsdb/prometheus-block/block-writing.js';

const seriesLabels = [
  normalizeLabels([
    { name: '__name__', value: 'label_query_coverage' },
    { name: 'job', value: 'api' },
    { name: 'zone', value: 'west' },
  ]),
  normalizeLabels([
    { name: '__name__', value: 'label_query_coverage' },
    { name: 'job', value: 'worker' },
    { name: 'zone', value: 'east' },
  ]),
];
const matcher: readonly LabelMatcher[] = [
  { name: 'job', operator: '=', value: 'api' },
];

test('yields while scanning matching, excluded and out-of-range head labels',
  async () => {
    const heads: HeadSeries[] = Array.from({ length: 4_096 }, (_, index) => ({
      labels: normalizeLabels([
        { name: '__name__', value: 'requests' },
        { name: 'instance', value: String(index) },
        { name: 'job', value: 'api' },
      ]),
      sampleIndexes: [], store: {} as never,
    }));
    const series = new Map(heads.map((head) =>
      [labelsFingerprint(head.labels), head]));
    const runtime = {
      state: { series, labelIndex: new Map(), blocks: [] },
      headState: {
        lowerBoundHeadSeries: (_head: HeadSeries, time: number) =>
          time > 100 ? 1 : 0,
        latestHeadSeriesTimestamp: () => 100,
        headSeriesTimestampAt: (_head: HeadSeries, index: number) =>
          index === 0 ? 100 : undefined,
      },
    } as unknown as DatabaseLabelQueryContext;
    const service = new DatabaseLabelQueryService(runtime);
    const excluded: LabelMatcher[] = [
      { name: 'job', operator: '!=', value: 'api' },
    ];
    for (const [matchers, range, expected] of [
      [excluded, undefined, 0], [[], { start: 200, end: 300 }, 0],
      [[], { start: 0, end: 200 }, heads.length],
    ] as const) {
      let visited = 0;
      let yielded = false;
      setImmediate(() => {yielded = true;});
      await service.visitHeadSeriesLabels(matchers, range, undefined, () => {
        visited += 1;
        return false;
      }, { processed: 0 });
      expect(visited).toBe(expected);
      expect(yielded).toBe(true);
    }
    const controller = new AbortController();
    const failure = new Error('label scan cancelled');
    setImmediate(() => controller.abort(failure));
    await expect(service.visitHeadSeriesLabels(
      [], undefined, controller.signal, () => false, { processed: 0 },
    )).rejects.toBe(failure);
  });

function sample(timestamp: number, stale = false): Sample {
  return createSample({
    labels: seriesLabels[stale ? 1 : 0]!,
    timestamp,
    value: stale ? Number.NaN : timestamp,
    ...(stale ? { stale: true as const } : {}),
  });
}

function fixture(options: { blocks?: readonly unknown[] } = {}) {
  const samples = new Map<string, readonly Sample[]>([
    [labelsFingerprint(seriesLabels[0]!), [sample(100)]],
    [labelsFingerprint(seriesLabels[1]!), [sample(300, true)]],
  ]);
  const heads: HeadSeries[] = seriesLabels.map((labels) => ({
    labels,
    sampleIndexes: [],
    store: {} as never,
  }));
  const keyA = labelsFingerprint(seriesLabels[0]!);
  const keyB = labelsFingerprint(seriesLabels[1]!);
  const series = new Map(
    heads.map((head) => [labelsFingerprint(head.labels), head]),
  );
  const labelIndex = new Map([
    ['job', new Map([
      ['api', new Set([keyA, keyB, 'missing-series'])],
      ['worker', new Set([keyB])],
    ])],
    ['zone', new Map([
      ['west', new Set([keyA])],
      ['east', new Set([keyB])],
    ])],
  ]);
  const blockIndexes = new Map();
  const blocks = options.blocks ?? [];
  const validateRange = vi.fn();
  const runtime = {
    state: { series, labelIndex, blocks, blockIndexes },
    storageState: { validateRange },
    headState: {
      lowerBoundHeadSeries: (head: HeadSeries, timestamp: number) => {
        const values = samples.get(labelsFingerprint(head.labels)) ?? [];
        const index = values.findIndex((item) => item.timestamp >= timestamp);
        return index < 0 ? values.length : index;
      },
      latestHeadSeriesTimestamp: (head: HeadSeries) =>
        samples.get(labelsFingerprint(head.labels))?.at(-1)?.timestamp,
      headSeriesTimestampAt: (head: HeadSeries, index: number) =>
        samples.get(labelsFingerprint(head.labels))?.[index]?.timestamp,
    },
    headRead: {
      *iterateSeriesLabels(matchers: readonly LabelMatcher[] = []) {
        for (const head of heads) {
          if (matchesLabels(head.labels, matchers)) {yield head.labels;}
        }
      },
      querySeries(matchers: readonly LabelMatcher[] = []) {
        return heads
          .filter((head) => matchesLabels(head.labels, matchers))
          .map((head) => ({
            labels: head.labels,
            samples: [...(samples.get(labelsFingerprint(head.labels)) ?? [])],
          }));
      },
    },
  } as unknown as DatabaseLabelQueryContext;
  return {
    service: new DatabaseLabelQueryService(runtime),
    runtime,
    heads,
    keyA,
    keyB,
    validateRange,
  };
}

test('collects sorted unique label names and values with indexed head candidates', async () => {
  const { service } = fixture();
  expect([...service.candidateHeadSeriesKeys([
    { name: 'job', operator: '=', value: 'api' },
    { name: 'zone', operator: '=', value: 'west' },
  ])]).toEqual([labelsFingerprint(seriesLabels[0]!)]);
  expect([...service.candidateHeadSeriesKeys([
    { name: 'zone', operator: '=', value: 'west' },
    { name: 'job', operator: '=', value: 'api' },
  ])]).toEqual([labelsFingerprint(seriesLabels[0]!)]);
  expect([
    ...service.candidateHeadSeriesKeys([
      { name: 'job', operator: '=', value: 'missing' },
    ]),
  ]).toEqual([]);
  expect([
    ...service.candidateHeadSeriesKeys([
      { name: 'job', operator: '!=', value: 'api' },
    ]),
  ]).toHaveLength(2);
  expect([
    ...service.candidateHeadSeriesKeys([
      { name: 'job', operator: '=', value: '' },
    ]),
  ]).toHaveLength(2);

  expect(await service.labelNamesAsync([[]])).toEqual([
    '__name__',
    'job',
    'zone',
  ]);
  expect(await service.labelNamesAsync([[]], undefined, undefined, 2)).toEqual([
    '__name__',
    'job',
  ]);
  expect(await service.labelValuesAsync('job', [[]])).toEqual([
    'api',
    'worker',
  ]);
  expect(
    await service.labelValuesAsync('job', [[]], undefined, undefined, 1),
  ).toEqual(['api']);
  expect(service.labelNames()).toEqual(['__name__', 'job', 'zone']);
  expect(service.labelValues('job')).toEqual(['api', 'worker']);
});

test('filters head labels by ranges, visits matching labels, and checks cancellation', async () => {
  const block = {
    directory: '/unused',
    meta: { ulid: 'missing-index', minTime: 300, maxTime: 400 },
  };
  const { service, runtime, validateRange } = fixture({ blocks: [block] });
  const range = { start: 50, end: 200 };
  expect(await service.labelNamesAsync([matcher], range)).toEqual([
    '__name__',
    'job',
    'zone',
  ]);
  expect(await service.labelValuesAsync('job', [matcher], range)).toEqual([
    'api',
  ]);
  expect(validateRange).toHaveBeenCalledWith(range);
  expect(
    service.headSeriesOverlapsRange(
      runtime.state.series.values().next().value as HeadSeries,
      range,
    ),
  ).toBe(true);
  expect(
    service.headSeriesOverlapsRange(
      runtime.state.series.get(labelsFingerprint(seriesLabels[1]!))!,
      range,
    ),
  ).toBe(false);

  const visited: string[] = [];
  await service.visitMatchingSeriesLabels(
    [matcher],
    range,
    undefined,
    (labels) => {
      visited.push(labelsFingerprint(labels));
      return false;
    },
  );
  expect(visited).toEqual([labelsFingerprint(seriesLabels[0]!)]);
  await expect(
    service.visitBlockSeriesLabels(matcher, undefined, undefined, () => false),
  ).rejects.toThrow('Missing query index for TSDB block missing-index');

  const stopped = await service.visitHeadSeriesLabels(
    matcher,
    undefined,
    undefined,
    () => true,
    { processed: 0 },
  );
  expect(stopped).toBe(true);
  const controller = new AbortController();
  controller.abort(new Error('cancelled label query'));
  await expect(
    service.visitMatchingSeriesLabels(
      [matcher],
      undefined,
      controller.signal,
      () => false,
    ),
  ).rejects.toThrow('cancelled label query');
  await expect(service.yieldSeriesMetadata(controller.signal)).rejects.toThrow(
    'cancelled label query',
  );
  const progress = { processed: 4_095 };
  expect(service.shouldYieldSeriesMetadata(progress)).toBe(true);
  expect(service.shouldYieldSeriesMetadata(progress)).toBe(false);
});

test('searches head labels with and without ranges while excluding stale-only series', () => {
  const { service } = fixture();
  expect(service.searchLabelNames()).toEqual(['__name__', 'job', 'zone']);
  expect(service.searchLabelValues('job')).toEqual(['api', 'worker']);
  expect(service.searchLabelNames([], { start: 0, end: 200 })).toEqual([
    '__name__',
    'job',
    'zone',
  ]);
  expect(service.searchLabelValues('job', [], { start: 0, end: 200 })).toEqual([
    'api',
  ]);
});

test('filters and visits persisted block labels by block and series time ranges', async () => {
  const parent = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-label-query-block-'),
  );
  try {
    const block = await writePrometheusBlock(
      parent,
      seriesLabels.map((labels, index) => ({
        labels,
        samples: [sample(index === 0 ? 100 : 300, index === 1)],
      })),
    );
    const blockIndex = await readPrometheusBlockIndex(block.directory);
    const { service, runtime } = fixture({ blocks: [block] });
    runtime.state.blockIndexes.set(block.meta.ulid, blockIndex);

    expect(
      await service.labelNamesAsync([[]], { start: 200, end: 250 }),
    ).toEqual([]);
    expect(await service.labelNamesAsync([[]], { start: 0, end: 400 })).toEqual(
      ['__name__', 'job', 'zone'],
    );

    const visited: string[] = [];
    expect(
      await service.visitBlockSeriesLabels(
        [],
        undefined,
        undefined,
        (labels) => {
          visited.push(labelsFingerprint(labels));
          return false;
        },
      ),
    ).toBe(false);
    expect(visited).toHaveLength(2);
    expect(
      await service.visitBlockSeriesLabels(
        matcher,
        { start: 0, end: 400 },
        undefined,
        () => true,
      ),
    ).toBe(true);
    expect(await service.visitBlockSeriesLabels(
      [{ name: 'job', operator: '=', value: 'missing' }],
      { start: 0, end: 400 },
      undefined,
      () => false,
    )).toBe(false);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
