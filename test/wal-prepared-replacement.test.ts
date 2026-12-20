import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  PrometheusWriteAheadLog, replacePrometheusWalDirectory,
} from '../src/tsdb/prometheus-wal.js';
import {
  recoverCommittedPrometheusWalReplacement,
} from '../src/tsdb/prometheus-wal-repair.js';
import { WriteAheadLog } from '../src/tsdb/wal-writer.js';

const directories: string[] = [];
const openWals: WriteAheadLog[] = [];
const labels = normalizeLabels([{ name: '__name__', value: 'requests_total' }]);
const sample = (timestamp: number, value: number) =>
  createSample({ labels, timestamp, value });

async function openWal(bucketDurationMs?: number) {
  const root = await mkdtemp(join(tmpdir(), 'prometheus-ts-wal-stage-'));
  directories.push(root);
  const path = join(root, 'wal');
  const { wal } = await WriteAheadLog.open(path, undefined,
    bucketDurationMs === undefined ? {} : { bucketDurationMs });
  openWals.push(wal);
  return { wal, path, root };
}

function replacementHook(wal: WriteAheadLog) {
  return wal as unknown as {
    replaceWalDirectory(stage: string): Promise<void>;
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(openWals.splice(0).map((wal) => wal.close()));
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

test('stages, appends, commits and discards replacements', async () => {
  const { wal, root } = await openWal();
  await wal.append([sample(1_000, 1)]);
  const stage = await wal.prepareReplacement([sample(2_000, 2)]);
  await wal.appendPreparedReplacement(stage, [sample(3_000, 3)], [], []);
  await wal.commitPreparedReplacement(stage);
  await expect(access(stage)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await wal.read()).samples)
    .toEqual([sample(2_000, 2), sample(3_000, 3)]);
  const discarded = await wal.prepareReplacement([sample(4_000, 4)]);
  await wal.discardPreparedReplacement(discarded);
  await wal.discardPreparedReplacement(discarded);
  await expect(access(discarded)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(wal.appendPreparedReplacement(join(root, 'missing'), [], [], []))
    .rejects.toThrow('unavailable');
});

test('streams replayed samples into a compact store', async () => {
  const { wal, path } = await openWal();
  await wal.append([sample(1_000, 1), sample(2_000, 2)]);
  await wal.close();
  const replayed = [] as ReturnType<typeof sample>[];
  const opened = await WriteAheadLog.open(path, undefined, {
    onReplaySample: (entry) => replayed.push(entry),
  });
  openWals.push(opened.wal);
  expect(opened.replay).toEqual([]);
  expect(replayed).toEqual([sample(1_000, 1), sample(2_000, 2)]);
  await expect(WriteAheadLog.open(path, undefined, {
    bucketDurationMs: 1_000, onReplaySample: () => undefined,
  })).rejects.toThrow('onReplaySample is unavailable for bucketed WAL replay');
});

test('restores the active WAL after a failed replacement and retries a stage',
  async () => {
    const { wal } = await openWal();
    await wal.append([sample(1_000, 1)]);
    const stage = await wal.prepareReplacement([sample(2_000, 2)]);
    const error = new Error('rename failed');
    const hook = vi.spyOn(replacementHook(wal), 'replaceWalDirectory')
      .mockRejectedValueOnce(error);
    await expect(wal.commitPreparedReplacement(stage, {
      preserveStageOnFailure: true,
    })).rejects.toBe(error);
    expect((await wal.read()).samples).toEqual([sample(1_000, 1)]);
    await expect(access(stage)).resolves.toBeUndefined();
    hook.mockRestore();
    await wal.commitPreparedReplacement(stage);
    expect((await wal.read()).samples).toEqual([sample(2_000, 2)]);
  });

test('recognizes a replacement that became active before cleanup failed',
  async () => {
    const { wal, path } = await openWal();
    const stage = await wal.prepareReplacement([sample(2_000, 2)]);
    vi.spyOn(replacementHook(wal), 'replaceWalDirectory')
      .mockImplementation(async (source) => {
        await replacePrometheusWalDirectory(path, source);
        throw new Error('cleanup failed');
      });
    await wal.commitPreparedReplacement(stage);
    expect((await wal.read()).samples).toEqual([sample(2_000, 2)]);
  });

test('reopens the active WAL when closing it reports an error', async () => {
  const { wal } = await openWal();
  await wal.append([sample(1_000, 1)]);
  const stage = await wal.prepareReplacement([sample(2_000, 2)]);
  const close = PrometheusWriteAheadLog.prototype.close;
  const failure = new Error('WAL sync failed during close');
  vi.spyOn(PrometheusWriteAheadLog.prototype, 'close')
    .mockImplementationOnce(async function (this: PrometheusWriteAheadLog) {
      await close.call(this);
      throw failure;
    });
  await expect(wal.commitPreparedReplacement(stage, {
    preserveStageOnFailure: true,
  })).rejects.toBe(failure);
  await wal.append([sample(3_000, 3)]);
  expect((await wal.read()).samples).toEqual([
    sample(1_000, 1), sample(3_000, 3),
  ]);
  await wal.commitPreparedReplacement(stage);
  expect((await wal.read()).samples).toEqual([sample(2_000, 2)]);
});

test('rejects missing stages and stages on bucketed WALs', async () => {
  const { wal, root } = await openWal();
  const unknown = join(root, 'unknown-stage');
  await mkdir(unknown);
  await expect(wal.commitPreparedReplacement(unknown))
    .rejects.toThrow('unavailable');
  const bucketed = await openWal(1_000);
  await expect(bucketed.wal.prepareReplacement([]))
    .rejects.toThrow('bucketed WALs');
});

test('closes once and rejects staged operations after closing', async () => {
  const { wal } = await openWal();
  await wal.append([sample(1_000, 1)]);
  const stage = await wal.prepareReplacement([sample(2_000, 2)]);
  const firstClose = wal.close();
  expect(wal.close()).toBe(firstClose);
  await firstClose;
  await expect(wal.append([sample(3_000, 3)])).rejects.toThrow('WAL is closed');
  await expect(wal.prepareReplacement([])).rejects.toThrow('WAL is closed');
  await expect(wal.appendPreparedReplacement(stage, [], [], []))
    .rejects.toThrow('WAL is closed');
  await expect(wal.commitPreparedReplacement(stage))
    .rejects.toThrow('WAL is closed');
  await expect(wal.replace([])).rejects.toThrow('WAL is closed');
  expect((await wal.read()).samples).toEqual([sample(1_000, 1)]);
});

test('removes a partially written stage when preparation fails', async () => {
  const { wal, root } = await openWal();
  await wal.append([sample(1_000, 1)]);
  const append = PrometheusWriteAheadLog.prototype.appendBatched;
  const failure = new Error('stage write failed');
  vi.spyOn(PrometheusWriteAheadLog.prototype, 'appendBatched')
    .mockImplementationOnce(
      async function (this: PrometheusWriteAheadLog, ...args) {
        await append.apply(this, args);
        throw failure;
      },
    );
  await expect(wal.prepareReplacement([sample(2_000, 2)]))
    .rejects.toBe(failure);
  expect(await readdir(root)).toEqual(['wal']);
  expect((await wal.read()).samples).toEqual([sample(1_000, 1)]);
});

test('discards the stage when appending replacement exemplars fails', async () => {
  const { wal, root } = await openWal();
  await wal.append([sample(1_000, 1)]);
  const failure = new Error('stage append failed');
  const append = PrometheusWriteAheadLog.prototype.appendBatched;
  vi.spyOn(PrometheusWriteAheadLog.prototype, 'appendBatched')
    .mockImplementation(function (this: PrometheusWriteAheadLog, ...args) {
      if (args[0].length === 0) {return Promise.reject(failure);}
      return append.apply(this, args);
    });
  await expect(wal.replace([sample(2_000, 2)])).rejects.toBe(failure);
  expect(await readdir(root)).toEqual(['wal']);
  expect((await wal.read()).samples).toEqual([sample(1_000, 1)]);
});

test('reports both replacement and reopening failures', async () => {
  const { wal, path } = await openWal();
  await wal.append([sample(1_000, 1)]);
  const stage = await wal.prepareReplacement([sample(2_000, 2)]);
  const failure = new Error('replacement failed');
  const reopening = new Error('reopening failed');
  const hooks = wal as unknown as {
    replaceWalDirectory(stage: string): Promise<void>;
    openCore(): Promise<PrometheusWriteAheadLog>;
  };
  vi.spyOn(hooks, 'replaceWalDirectory').mockRejectedValueOnce(failure);
  vi.spyOn(hooks, 'openCore').mockRejectedValueOnce(reopening);
  const result = await wal.commitPreparedReplacement(stage)
    .catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  expect((result as AggregateError).errors).toEqual([failure, reopening]);
  await expect(access(stage)).rejects.toMatchObject({ code: 'ENOENT' });
  const reopened = await WriteAheadLog.open(path);
  openWals.push(reopened.wal);
  expect(reopened.replay).toEqual([sample(1_000, 1)]);
});

test('recovers a preserved stage after closing and accepts a repeated commit',
  async () => {
    const { wal, path } = await openWal();
    await wal.append([sample(1_000, 1)]);
    const stage = await wal.prepareReplacement([sample(2_000, 2)]);
    await wal.close({ preservePreparedReplacements: true });
    openWals.splice(openWals.indexOf(wal), 1);
    await expect(access(stage)).resolves.toBeUndefined();
    await recoverCommittedPrometheusWalReplacement(path, basename(stage));
    const reopened = await WriteAheadLog.open(path);
    openWals.push(reopened.wal);
    expect(reopened.replay).toEqual([sample(2_000, 2)]);
    await reopened.wal.commitPreparedReplacement(stage);
    expect((await reopened.wal.read()).samples).toEqual([sample(2_000, 2)]);
  });
