import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels, type LabelMatcher } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import type {
  PrometheusBlock,
  PrometheusBlockIndex,
} from '../src/tsdb/prometheus-block.js';
import type {
  DeletionMatcherGroup,
  DeletionRecord,
} from '../src/tsdb/database/options.js';
import type {
  DatabaseCompactPlanningContext,
} from '../src/tsdb/database/runtime.js';
import {
  DatabaseCompactPlanningService,
} from '../src/tsdb/database/services/compact-planning.js';

const directories: string[] = [];
const metricMatcher: readonly LabelMatcher[] = [
  { name: '__name__', operator: '=', value: 'compact_planning_coverage' },
];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function sample(metric: string, timestamp: number, value = timestamp) {
  const labels = normalizeLabels([{ name: '__name__', value: metric }]);
  return createSample({ labels, timestamp, value });
}

function block(
  ulid: string,
  minTime: number,
  maxTime: number,
  options: Readonly<{ failed?: boolean; numSeries?: number }> = {},
): PrometheusBlock {
  return {
    directory: `/tmp/${ulid}`,
    meta: {
      ulid,
      minTime,
      maxTime,
      stats: {
        numSamples: options.numSeries ?? 1,
        numFloatSamples: options.numSeries ?? 1,
        numHistogramSamples: 0,
        numSeries: options.numSeries ?? 1,
        numChunks: options.numSeries ?? 1,
      },
      compaction: {
        level: 1,
        sources: [],
        ...(options.failed ? { failed: true } : {}),
      },
      version: 1,
    },
    series: [],
  } as PrometheusBlock;
}

function blockIndex(
  entries: readonly Readonly<{
    labels: ReturnType<typeof normalizeLabels>;
    minTime: number;
    maxTime: number;
  }>[],
): PrometheusBlockIndex {
  return {
    directory: '/tmp/compact-planning-index',
    meta: {
      ulid: 'compact_planning_index',
      minTime: 0,
      maxTime: 1,
      stats: {
        numSamples: 0,
        numFloatSamples: 0,
        numHistogramSamples: 0,
        numSeries: entries.length,
        numChunks: 0,
      },
      compaction: { level: 1, sources: [] },
      version: 1,
    },
    series: entries.map((entry, seriesRef) => ({
      ...entry,
      seriesRef,
      chunks: [],
    })),
  } as unknown as PrometheusBlockIndex;
}

async function harness(
  options: Readonly<{
    blocks?: readonly PrometheusBlock[];
    deletions?: DeletionRecord[];
    sampleStore?: HeadSampleStore;
    isDeletedAt?: (
      timestamp: number,
      labels: ReturnType<typeof normalizeLabels>,
    ) => boolean;
  }> = {},
) {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-compact-planning-'),
  );
  directories.push(directory);
  const state = {
    blockDirectory: join(directory, 'blocks'),
    blockDurationMs: 1_000,
    blocks: [...(options.blocks ?? [])],
    blockIndexes: new Map<string, PrometheusBlockIndex>(),
    walSamples: options.sampleStore ?? new HeadSampleStore(),
    deletions: [...(options.deletions ?? [])],
    latestTimestamp: undefined as number | undefined,
    appendQueue: Promise.resolve(),
  };
  const storageState = {
    holdAppendQueue: () => ({ preceding: Promise.resolve(), release: vi.fn() }),
    isDeletedAt: (
      timestamp: number,
      labels: ReturnType<typeof normalizeLabels>,
    ) => options.isDeletedAt?.(timestamp, labels) ?? false,
  };
  const runtime = {
    state,
    storageState,
  } as unknown as DatabaseCompactPlanningContext;
  const service = new DatabaseCompactPlanningService(runtime);
  const snapshot = await service.prepareCompactionSnapshot(true);
  return { directory, state, storageState, runtime, service, snapshot };
}

function deletion(
  start: number,
  end: number,
  matchers = metricMatcher,
): DeletionRecord {
  return { start, end, matchers: [matchers] };
}

test('snapshots duplicate and deleted WAL samples and rejects missing series metadata', async () => {
  const store = new HeadSampleStore();
  store.push(
    sample('compact_planning_coverage', 10, 1),
    sample('compact_planning_coverage', 10, 2),
  );
  store.push(
    sample('deleted_compact_planning', 20, 3),
    sample('deleted_compact_planning', 20, 4),
  );
  const { service, snapshot } = await harness({
    sampleStore: store,
    isDeletedAt: (timestamp) => timestamp === 20,
  });
  expect(snapshot.compactionSampleIndexes).toEqual([1]);
  expect(snapshot.walSampleIndexByKeyAtSnapshot.size).toBe(2);
  let yielded = false;
  while (!yielded) {yielded = snapshot.shouldYield();}
  expect(yielded).toBe(true);
  expect(service).toBeDefined();

  const largeStore = new HeadSampleStore();
  for (let timestamp = 0; timestamp < 4_096; timestamp += 1) {
    largeStore.append(sample('large_compact_planning', timestamp));
  }
  const large = await harness({ sampleStore: largeStore });
  expect(large.snapshot.compactionSampleIndexes).toHaveLength(4_096);

  const missingId = {
    length: 1,
    seriesIdAt: () => undefined,
  } as unknown as HeadSampleStore;
  await expect(harness({ sampleStore: missingId })).rejects.toThrow(
    'Missing TSDB head series ID',
  );
  const missingLabels = {
    length: 1,
    seriesIdAt: () => 7,
    timestampAt: () => 30,
    labelsForSeriesId: () => undefined,
  } as unknown as HeadSampleStore;
  await expect(harness({ sampleStore: missingLabels })).rejects.toThrow(
    'Missing TSDB head labels',
  );
});

test('collects aligned windows and tracks out of range blocks by deletion coverage', async () => {
  const aligned = block('aligned', 0, 1_000);
  const minimum = Number.MAX_SAFE_INTEGER - 5;
  const deleted = block('deleted_extreme', minimum, Number.MAX_SAFE_INTEGER);
  const retained = block('retained_extreme', minimum, Number.MAX_SAFE_INTEGER);
  const deletedLabels = normalizeLabels([
    { name: '__name__', value: 'compact_planning_coverage' },
  ]);
  const retainedLabels = normalizeLabels([
    { name: '__name__', value: 'other_metric' },
  ]);
  const { state, service, snapshot } = await harness({
    blocks: [aligned, deleted, retained],
    deletions: [deletion(minimum, Number.MAX_SAFE_INTEGER - 1)],
  });
  state.blockIndexes.set(
    deleted.meta.ulid,
    blockIndex([
      {
        labels: deletedLabels,
        minTime: minimum,
        maxTime: Number.MAX_SAFE_INTEGER - 1,
      },
    ]),
  );
  state.blockIndexes.set(
    retained.meta.ulid,
    blockIndex([
      {
        labels: retainedLabels,
        minTime: minimum,
        maxTime: Number.MAX_SAFE_INTEGER - 1,
      },
    ]),
  );
  snapshot.shouldYield = () => true;
  await service.collectBlockWindowRanges(snapshot);
  expect(
    snapshot.blockWindowRanges.map(({ block: item }) => item.meta.ulid),
  ).toEqual(['aligned']);
  expect(snapshot.blockedBlockUlids).toEqual(new Set(['retained_extreme']));
  expect(
    service.isSeriesFullyDeleted(
      {
        labels: deletedLabels,
        minTime: minimum,
        maxTime: Number.MAX_SAFE_INTEGER - 1,
      },
      snapshot.deletionsSnapshot,
    ),
  ).toBe(true);
  expect(
    service.isSeriesFullyDeleted(
      {
        labels: retainedLabels,
        minTime: minimum,
        maxTime: Number.MAX_SAFE_INTEGER - 1,
      },
      snapshot.deletionsSnapshot,
    ),
  ).toBe(false);

  const missingIndex = await harness({ blocks: [deleted] });
  await expect(
    missingIndex.service.collectBlockWindowRanges(missingIndex.snapshot),
  ).rejects.toThrow('Missing query index for TSDB block deleted_extreme');
});

test('preserves failed overlap groups and stops safe window iteration at numeric limits', async () => {
  const { runtime, service, snapshot } = await harness();
  const failed = block('failed', 0, 1_000, { failed: true });
  const overlap = block('overlap', 1_000, 2_000);
  const isolated = block('isolated', 3_000, 3_000);
  const secondFailure = block('second_failure', 4_000, 4_000, { failed: true });
  snapshot.blockWindowRanges = [
    { block: failed, firstMinTime: 0, lastMinTime: 1_000 },
    { block: overlap, firstMinTime: 1_000, lastMinTime: 2_000 },
    { block: isolated, firstMinTime: 3_000, lastMinTime: 3_000 },
    { block: secondFailure, firstMinTime: 4_000, lastMinTime: 4_000 },
  ];
  await service.preserveFailedOverlappingRanges(snapshot);
  expect(snapshot.blockedBlockUlids).toEqual(
    new Set(['failed', 'overlap', 'second_failure']),
  );
  expect(snapshot.blockedCompactionWindows).toEqual(
    new Set([0, 1_000, 2_000, 4_000]),
  );

  snapshot.shouldYield = () => true;
  await service.addBlockedWindowRange(
    snapshot,
    Number.MAX_SAFE_INTEGER - 1,
    Number.MAX_SAFE_INTEGER - 1,
  );
  await service.addRewriteWindowRange(
    snapshot,
    Number.MAX_SAFE_INTEGER - 1,
    Number.MAX_SAFE_INTEGER - 1,
  );
  expect(
    snapshot.blockedCompactionWindows.has(Number.MAX_SAFE_INTEGER - 1),
  ).toBe(true);
  expect(snapshot.windowsToRewrite.has(Number.MAX_SAFE_INTEGER - 1)).toBe(true);
  expect(runtime.state.blockDurationMs).toBe(1_000);
});

test('orders blocks, groups deletion ranges, and activates only ranges overlapping a block', async () => {
  const later = block('later', 2_000, 3_000);
  const earlier = block('earlier', 0, 1_000);
  const sameMinTime = block('same_min_time', 0, 2_000);
  const { service, snapshot } = await harness({
    blocks: [later, earlier, sameMinTime],
  });
  await service.prepareBlockRewritePlan(snapshot);
  expect(
    snapshot.blockWindowRanges.map(({ block: item }) => item.meta.ulid),
  ).toEqual(['earlier', 'same_min_time', 'later']);
  expect(snapshot.deletionMatcherGroups).toEqual([]);

  const matchersByKey = new Map<string, DeletionMatcherGroup>();
  const first = service.getDeletionMatcherGroup(matchersByKey, metricMatcher);
  expect(service.getDeletionMatcherGroup(matchersByKey, metricMatcher)).toBe(
    first,
  );
  const otherMatchers: readonly LabelMatcher[] = [
    { name: '__name__', operator: '=', value: 'another_metric' },
  ];
  const other = service.getDeletionMatcherGroup(matchersByKey, otherMatchers);
  first.ranges = [
    { start: 1, end: 3 },
    { start: 3, end: 4 },
    { start: 5, end: 6 },
    { start: 9, end: 9 },
  ];
  other.ranges = [
    { start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER },
    { start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER },
  ];
  await service.mergeDeletionMatcherRanges(first, snapshot);
  await service.mergeDeletionMatcherRanges(other, snapshot);
  expect(first.ranges).toEqual([{ start: 1, end: 6 }, { start: 9, end: 9 }]);
  expect(other.ranges).toEqual([
    { start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER },
  ]);

  const deletionState = snapshot;
  deletionState.deletionsSnapshot = [
    { start: 1, end: 4, matchers: [metricMatcher, metricMatcher] },
    deletion(3, 6),
    deletion(7, 7, otherMatchers),
  ];
  deletionState.shouldYield = () => true;
  expect(
    (await service.groupCompactionDeletions(deletionState)).map(
      (group) => group.ranges,
    ),
  ).toEqual([[{ start: 1, end: 6 }], [{ start: 7, end: 7 }]]);
  const groups: DeletionMatcherGroup[] = [
    {
      matchers: metricMatcher,
      ranges: [
        { start: 10, end: 20 },
        { start: 120, end: 130 },
        { start: 300, end: 400 },
      ],
    },
    { matchers: otherMatchers, ranges: [{ start: 1, end: 10 }] },
  ];
  deletionState.deletionMatcherGroups = groups;
  const target = block('target', 100, 200);
  expect(
    await service.firstDeletionRangeAtOrAfter(
      groups[0]!.ranges,
      21,
      deletionState,
    ),
  ).toBe(1);
  expect(
    await service.activeDeletionGroupsForBlock(deletionState, target),
  ).toEqual([{ matchers: metricMatcher, ranges: [{ start: 120, end: 130 }] }]);
});

test('marks only overlapping deleted samples and applies block deletion batches', async () => {
  const { runtime, service, snapshot } = await harness();
  const target = block('target', 0, 1_000);
  const group: DeletionMatcherGroup = {
    matchers: metricMatcher,
    ranges: [
      { start: 0, end: 10 },
      { start: 120, end: 125 },
      { start: 201, end: 300 },
    ],
  };
  snapshot.shouldYield = () => true;
  expect(
    await service.markDeletedSeriesWindows(snapshot, target, group, {
      labels: normalizeLabels([
        { name: '__name__', value: 'compact_planning_coverage' },
      ]),
      minTime: 100,
      maxTime: 200,
    }),
  ).toBe(true);
  expect(snapshot.windowsToRewrite).toEqual(new Set([0]));
  expect(
    await service.markDeletedSeriesWindows(
      snapshot,
      target,
      { ...group, ranges: [{ start: 20, end: 90 }] },
      {
        labels: normalizeLabels([
          { name: '__name__', value: 'compact_planning_coverage' },
        ]),
        minTime: 100,
        maxTime: 200,
      },
    ),
  ).toBe(false);
  expect(
    await service.markDeletedSeriesWindows(
      snapshot,
      block('short_block', 0, 50),
      {
        ...group,
        ranges: [{ start: 90, end: 200 }],
      },
      {
        labels: normalizeLabels([
          { name: '__name__', value: 'compact_planning_coverage' },
        ]),
        minTime: 100,
        maxTime: 200,
      },
    ),
  ).toBe(false);

  const extreme = block(
    'extreme',
    Number.MAX_SAFE_INTEGER - 5,
    Number.MAX_SAFE_INTEGER,
  );
  const extremeGroup: DeletionMatcherGroup = {
    matchers: metricMatcher,
    ranges: [
      { start: Number.MAX_SAFE_INTEGER - 5, end: Number.MAX_SAFE_INTEGER - 1 },
    ],
  };
  expect(
    await service.markDeletedSeriesWindows(snapshot, extreme, extremeGroup, {
      labels: normalizeLabels([
        { name: '__name__', value: 'compact_planning_coverage' },
      ]),
      minTime: Number.MAX_SAFE_INTEGER - 5,
      maxTime: Number.MAX_SAFE_INTEGER - 1,
    }),
  ).toBe(true);

  const apply = vi
    .spyOn(service, 'applyBlockDeletionGroups')
    .mockResolvedValue();
  snapshot.existingBlocks = [
    block('batch', 0, 1_000, { numSeries: 512 }),
    block('remainder', 1_000, 2_000),
  ];
  await service.applyCompactionDeletions(snapshot);
  expect(apply).toHaveBeenCalledTimes(2);
  apply.mockRestore();

  const unindexed = block('unindexed', 500, 2_500);
  await expect(
    service.applyBlockDeletionGroups(snapshot, unindexed),
  ).rejects.toThrow('Missing query index');
  expect(snapshot.windowsToRewrite).toEqual(new Set([0, 1_000, 2_000]));
  const aligned = block('no_deletions', 3_000, 4_000);
  runtime.state.blockIndexes.set(aligned.meta.ulid, blockIndex([]));
  const activeSpy = vi
    .spyOn(service, 'activeDeletionGroupsForBlock')
    .mockResolvedValue([]);
  await expect(
    service.applyBlockDeletionGroups(snapshot, aligned),
  ).resolves.toBeUndefined();
  activeSpy.mockRestore();

  const processing = block('processing', 500, 2_500);
  const processingLabels = normalizeLabels([
    { name: '__name__', value: 'compact_planning_coverage' },
  ]);
  runtime.state.blockIndexes.set(processing.meta.ulid, blockIndex([
    { labels: processingLabels, minTime: 600, maxTime: 700 },
    { labels: processingLabels, minTime: 800, maxTime: 900 },
  ]));
  snapshot.deletionMatcherGroups = [
    { matchers: metricMatcher, ranges: [{ start: 600, end: 700 }] },
  ];
  await service.applyBlockDeletionGroups(snapshot, processing);
});
