import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { WriteAheadLog } from '../src/tsdb/wal-writer.js';

test('persists large bucketed sample and exemplar batches', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-wal-batches-'));
  const path = join(directory, 'wal');
  const { wal } = await WriteAheadLog.open(path, undefined, {
    bucketDurationMs: 10_000,
  });
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  try {
    const samples = Array.from({ length: 4_097 }, (_, index) => createSample({
      labels, timestamp: index + 1, value: index,
    }));
    const exemplars = Array.from({ length: 4_097 }, (_, index) =>
      createExemplar({
        seriesLabels: labels,
        labels: [{ name: 'trace_id', value: String(index) }],
        timestamp: index + 1, value: index,
      }));
    await wal.append([...samples, createSample({
      labels, timestamp: 10_001, value: 5,
    })], exemplars);
    const replay = await wal.read();
    expect(replay.samples).toHaveLength(4_098);
    expect(replay.samples.at(-1)?.timestamp).toBe(10_001);
    expect(replay.exemplars).toEqual(exemplars);
  } finally {
    await wal.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects writes after closing a bucketed WAL', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-wal-closed-'));
  const path = join(directory, 'wal');
  const { wal } = await WriteAheadLog.open(path, undefined, {
    bucketDurationMs: 1_000,
  });
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const sample = createSample({ labels, timestamp: 1_000, value: 1 });
  try {
    await wal.close();
    await expect(wal.append([sample])).rejects.toThrow('WAL is closed');
    await expect(wal.replace([sample])).rejects.toThrow('WAL is closed');
    await expect(wal.truncateBefore(2_000)).rejects.toThrow('WAL is closed');
    await expect(wal.close()).resolves.toBeUndefined();
    const reopened = await WriteAheadLog.open(path, undefined, {
      bucketDurationMs: 1_000,
    });
    try {
      expect(reopened.replay).toEqual([]);
    } finally {
      await reopened.wal.close();
    }
  } finally {
    await wal.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});
