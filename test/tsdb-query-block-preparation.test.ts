import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  readPrometheusBlockIndex, writePrometheusBlock,
} from '../src/tsdb/prometheus-block.js';
import {
  DatabaseQueryPreparationStateService,
} from '../src/tsdb/database/services/query-preparation-state.js';
import type { DeletionRecord } from '../src/tsdb/database/options.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const matchers = [
  { name: '__name__', operator: '=' as const, value: 'requests' },
];
const sample = (timestamp: number) => createSample({
  labels, timestamp, value: timestamp,
});

async function fixture(timestamps: readonly (readonly number[])[]) {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-query-block-'));
  directories.push(directory);
  const blocks = [];
  for (const times of timestamps) {
    blocks.push(await writePrometheusBlock(directory, [{
      labels, samples: times.map(sample),
    }]));
  }
  const blockIndexes = new Map();
  for (const block of blocks) {
    blockIndexes.set(block.meta.ulid, await readPrometheusBlockIndex(
      block.directory, { lazySeries: true },
    ));
  }
  const release = vi.fn();
  const acquire = vi.fn(() => release);
  const runtime = {
    state: { blocks, blockIndexes, deletions: [] as DeletionRecord[] },
    storageState: { validateRange: vi.fn(), acquireBlockReadLease: acquire },
  };
  const service = new DatabaseQueryPreparationStateService(runtime as never);
  const context = { checkTimeout: vi.fn(), onPreparedSampleUnits: vi.fn() };
  return { service, runtime, context, acquire, release };
}

test('reuses one block for a single selector and merges overlapping selectors',
  async () => {
    const { service, context, acquire, release } =
      await fixture([[10, 20, 30]]);
    const selectors = [
      { start: 0, end: 20, matchers }, { start: 20, end: 40, matchers },
    ];
    const single = service.createPreparedQueryState(
      selectors.slice(0, 1), context,
    );
    await service.prepareBlockSamples(single);
    expect([...single.preparedSeriesByMatcherKey.values()][0]?.[0]?.samples)
      .toEqual([sample(10), sample(20)]);

    const multiple = service.createPreparedQueryState(selectors, context);
    await service.prepareBlockSamples(multiple);
    expect([...multiple.preparedByFingerprint.values()][0]?.samples)
      .toEqual([sample(10), sample(20), sample(30)]);
    expect(multiple.preparedSeriesAreLabelOrdered).toBe(true);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
  });

test('filters deletions while merging overlapping blocks and releases leases',
  async () => {
    const { service, runtime, context, release } = await fixture([
      [10, 20, 30], [20, 30, 40],
    ]);
    runtime.state.deletions.push({ start: 20, end: 20, matchers: [matchers] });
    const state = service.createPreparedQueryState([
      { start: 0, end: 50, matchers },
    ], context);
    await service.prepareBlockSamples(state);
    await service.normalizePreparedSeries(state);
    service.flushPreparedSampleReservations(state);
    expect([...state.preparedByFingerprint.values()][0]?.samples)
      .toEqual([sample(10), sample(30), sample(40)]);
    expect(state.preparedSeriesAreLabelOrdered).toBe(false);
    expect(release).toHaveBeenCalledTimes(2);
  });

test('releases all block leases when a block cannot be read', async () => {
  const { service, runtime, context, release } = await fixture([[10], [20]]);
  runtime.state.blocks[1] = {
    ...runtime.state.blocks[1]!, directory: '/missing-query-block-directory',
  };
  const state = service.createPreparedQueryState([
    { start: 0, end: 50, matchers },
  ], context);
  await expect(service.prepareBlockSamples(state)).rejects.toThrow();
  expect(release).toHaveBeenCalledTimes(2);
});
