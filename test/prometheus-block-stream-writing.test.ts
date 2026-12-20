import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type TimeSeries } from '../src/model/sample.js';
import {
  writeStoredPrometheusBlockForCompaction,
  writeStoredPrometheusBlockFromSeries,
} from '../src/tsdb/prometheus-block/block-writing.js';

const directories: string[] = [];
const ulid = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-stream-block-'));
  directories.push(path);
  return path;
}

function series(name: string, timestamp = 1_000): TimeSeries {
  const labels = normalizeLabels([{ name: '__name__', value: name }]);
  return { labels, samples: [createSample({ labels, timestamp, value: 1 })] };
}

function stream(...items: TimeSeries[]) {
  return async function* () {yield* items;};
}

test('writes ordered streamed blocks with compaction metadata', async () => {
  const path = await directory();
  const items = [series('a'), series('b', 1_500)];
  const block = await writeStoredPrometheusBlockFromSeries(
    path, stream(...items), { compactionLevel: 2, sources: [ulid] },
    true, ulid,
  );
  expect(block?.series).toEqual(items);
  expect(block?.meta).toMatchObject({
    minTime: 1_000, maxTime: 1_501,
    compaction: { level: 2, sources: [ulid] },
  });
  const other = await directory();
  const copied = await writeStoredPrometheusBlockForCompaction(
    other, items, { compactionLevel: 2 }, ulid,
  );
  expect(copied.meta.stats.numSeries).toBe(2);
});

test('cleans up empty, invalid, and interrupted streamed blocks', async () => {
  const path = await directory();
  expect(await writeStoredPrometheusBlockFromSeries(path, stream()))
    .toBeUndefined();
  await expect(writeStoredPrometheusBlockFromSeries(
    path, stream(series('b'), series('a')),
  )).rejects.toThrow('strictly ordered');
  for (const timeRange of [
    { minTime: 2_000, maxTime: 1_000 },
    { minTime: 1_001, maxTime: 2_000 },
    { minTime: 0, maxTime: 1_000 },
  ]) {
    await expect(writeStoredPrometheusBlockFromSeries(
      path, stream(series('a')), { timeRange },
    )).rejects.toThrow('time range');
  }
  const interrupted = async function* () {
    yield series('a');
    throw new Error('input interrupted');
  };
  await expect(writeStoredPrometheusBlockFromSeries(path, interrupted))
    .rejects.toThrow('input interrupted');
  expect(await readdir(path)).toEqual([]);
  await expect(writeStoredPrometheusBlockFromSeries(
    path, stream(series('a')), { compactionLevel: 0 },
  )).rejects.toThrow('compaction level');
  await expect(writeStoredPrometheusBlockFromSeries(
    path, stream(series('a')), { sources: ['invalid'] },
  )).rejects.toThrow('valid ULIDs');
});
