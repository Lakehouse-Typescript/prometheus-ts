import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type {
  BlockCompactionState,
} from '../src/tsdb/database/compaction-state.js';
import type { DatabaseCompactRetentionContext } from
  '../src/tsdb/database/runtime.js';
import { DatabaseCompactRetentionService } from
  '../src/tsdb/database/services/compact-retention.js';
import type { PrometheusBlock } from '../src/tsdb/prometheus-block.js';
import { retentionCutoff } from '../src/tsdb/database/retention-cutoff.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

function block(ulid: string, minTime: number, maxTime: number) {
  return {
    meta: { ulid, minTime, maxTime, compaction: { level: 1 } },
  } as unknown as PrometheusBlock;
}

test('caps retention at the current time when blocks are in the future', () => {
  expect(retentionCutoff(20_000, 4_000, 10_000)).toBe(6_000);
  expect(retentionCutoff(8_000, 4_000, 10_000)).toBe(4_000);
  expect(retentionCutoff(20_000, 0, 10_000)).toBeUndefined();
});

test('retains blocked windows and applies time and size retention', async () => {
  const walDirectory = await mkdtemp(join(tmpdir(), 'prometheus-retention-'));
  directories.push(walDirectory);
  await writeFile(join(walDirectory, '00000001'), Buffer.alloc(20));
  const old = block('old', 0, 1_000);
  const rewritten = block('rewritten', 2_000, 3_000);
  const blocked = block('blocked', 3_200, 4_500);
  const created = block('created', 5_000, 6_000);
  const config = {
    blockDurationMs: 1_000, retentionDurationMs: 4_000,
    retentionSizeBytes: 0,
    wal: { filename: walDirectory },
    blockSizeBytesByUlid: new Map([
      ['old', 20n], ['rewritten', 20n], ['blocked', 40n], ['created', 70n],
    ]),
  };
  const service = new DatabaseCompactRetentionService(
    { state: config } as unknown as DatabaseCompactRetentionContext,
  );
  const state = {
    existingBlocks: [old, rewritten, blocked], createdBlocks: [created],
    windowsToRewrite: new Set([2_000]), blockedBlockUlids: new Set(['blocked']),
    blockWindowRanges: [
      { block: blocked, firstMinTime: 3_000, lastMinTime: 4_000 },
    ],
    blockedRetainedWindows: new Set<number>(), compactionSampleIndexes: [1, 2],
    shouldYield: () => true,
  } as unknown as BlockCompactionState;
  await service.selectRetainedCompactionBlocks(state);
  expect(state.effectiveRetentionCutoff).toBe(2_000);
  expect(state.retainedBlocks).toEqual([blocked, created]);
  expect(state.blockedRetainedWindows).toEqual(new Set([3_000, 4_000]));
  expect(state.retainedSnapshotSlots).toHaveLength(2);
  expect(state.hasRetainedBlockedBlocks).toBe(true);

  config.retentionSizeBytes = 100;
  state.blockedRetainedWindows.clear();
  await service.selectRetainedCompactionBlocks(state);
  expect(state.retainedBlocks).toEqual([created]);
  expect(state.sizeExpiredBlocks).toEqual([blocked]);
  expect(state.blockedRetainedWindows.size).toBe(0);
  expect(state.hasRetainedBlockedBlocks).toBe(false);

  await writeFile(join(walDirectory, '00000001'), Buffer.alloc(40));
  await service.selectRetainedCompactionBlocks(state);
  expect(state.retainedBlocks).toEqual([]);
  expect(state.sizeExpiredBlocks).toEqual([blocked, created]);
});
