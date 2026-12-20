import {
  access, mkdir, mkdtemp, readdir, readFile, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createSample } from '../src/model/sample.js';
import type { DatabaseStorageStateContext } from
  '../src/tsdb/database/runtime.js';
import {
  DatabaseStorageStateService,
} from '../src/tsdb/database/services/storage-state.js';

const first = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const second = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const third = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-storage-state-'));
  directories.push(directory);
  const state = {
    blockDirectory: directory, storageDirectory: directory,
    blockDurationMs: 1_000,
    blockReadCounts: new Map<string, number>(),
    blockReadWaiters: new Map<string, Set<() => void>>(),
    closed: false, appendQueue: Promise.resolve(),
    appendNotifications: new Set<Promise<void>>(),
    blockQueue: Promise.resolve(),
    enableMemorySnapshotOnShutdown: false,
    compactionCommitRecoveryRequired: false,
    wal: { close: vi.fn(async () => undefined) },
    storageLocks: [] as { release: () => Promise<void> }[],
  };
  const service = new DatabaseStorageStateService(
    { state } as unknown as DatabaseStorageStateContext,
  );
  return { directory, state, service };
}

test('keeps committed outputs and cleans uncommitted compaction files',
  async () => {
    const { directory, service } = await fixture();
    await mkdir(join(directory, first));
    await mkdir(join(directory, third));
    await expect(service.recordPendingCompactionOutputs([])).rejects
      .toThrow('valid block ULIDs');
    await expect(service.recordPendingCompactionOutputs(['bad'])).rejects
      .toThrow('valid block ULIDs');
    await service.recordPendingCompactionOutputs([third]);
    await service.recordPendingCompactionOutputs([first, third]);
    await service.writeCompactionCommitJournal([first], [second], [second]);
    const commit = await service.readCompactionCommitJournal();
    expect(commit).toEqual({
      version: 3, outputs: [first], parents: [second], superseded: [second],
    });
    await expect(service.writeCompactionCommitJournal([first], [], [second]))
      .rejects.toThrow('still needs recovery');
    await service.cleanPendingCompactionOutputs();
    await expect(access(join(directory, first))).resolves.toBeUndefined();
    await expect(access(join(directory, third))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(join(directory, 'compaction-pending-outputs.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await service.clearCompactionCommitJournal();
    expect(await service.readCompactionCommitJournal()).toBeUndefined();
  });

test('validates commit relationships and WAL stage location', async () => {
  const { directory, service } = await fixture();
  for (const [outputs, parents, superseded] of [
    [[], [], []], [['bad'], [], []], [[first], [second], []],
    [[first], [], [first]], [[first], ['bad'], [second]],
  ]) {
    await expect(service.writeCompactionCommitJournal(
      outputs!, parents!, superseded!,
    )).rejects.toThrow('valid output');
  }
  await expect(service.writeCompactionCommitJournal(
    [], [], [], join(directory, 'bad-stage'),
  )).rejects.toThrow('WAL stage');
  const stage = join(
    directory, 'wal.stage-12345678-1234-1234-1234-123456789abc',
  );
  await service.writeCompactionCommitJournal([], [], [], stage);
  expect(await service.readCompactionCommitJournal())
    .toMatchObject({ walReplacementStage: stage.split('/').at(-1) });
});

test('waits for all block readers before removing a block', async () => {
  const { directory, state, service } = await fixture();
  const path = join(directory, first);
  await mkdir(path);
  const releaseFirst = service.acquireBlockReadLease(first);
  const releaseSecond = service.acquireBlockReadLease(first);
  const removing = service.removeObsoleteBlockPath(path);
  expect(state.blockReadWaiters.get(first)?.size).toBe(1);
  releaseFirst();
  releaseFirst();
  expect(state.blockReadCounts.get(first)).toBe(1);
  await expect(access(path)).resolves.toBeUndefined();
  releaseSecond();
  await removing;
  expect(state.blockReadWaiters.size).toBe(0);
  await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
  await service.waitForBlockReadLeases(first);
});

test('closes the WAL and releases every lock after failures', async () => {
  const { state, service } = await fixture();
  const walError = new Error('WAL close');
  const lockError = new Error('lock release');
  state.wal.close.mockRejectedValueOnce(walError);
  const release = vi.fn(async () => undefined);
  state.storageLocks.push({ release }, {
    release: async () => {throw lockError;},
  });
  await expect(service.close()).rejects.toMatchObject({
    errors: [walError, lockError],
  });
  expect(release).toHaveBeenCalledOnce();
  await expect(service.close()).resolves.toBeUndefined();
});

test('waits for block readers before closing the WAL', async () => {
  const { state, service } = await fixture();
  const release = service.acquireBlockReadLease(first);
  const closing = service.close();
  await Promise.resolve();
  expect(state.wal.close).not.toHaveBeenCalled();
  release();
  await closing;
  expect(state.wal.close).toHaveBeenCalledOnce();
});

test('removes interrupted block directories and keeps other entries',
  async () => {
  const { directory, service } = await fixture();
  const temporary = `.tmp-${first}-abcdef`;
  const deletion = '.tmp-delete-12345678-1234-1234-1234-123456789abc';
  const ordinary = `.tmp-${second}-abcdef`;
  await mkdir(join(directory, temporary));
  await mkdir(join(directory, deletion));
  await mkdir(join(directory, first));
  await writeFile(join(directory, ordinary), 'keep');
  await service.cleanInterruptedBlockDirectories();
  expect((await readdir(directory)).sort()).toEqual([ordinary, first].sort());
  await service.cleanInterruptedBlockDirectories();
  expect(await readFile(join(directory, ordinary), 'utf8')).toBe('keep');
});

test('accepts a missing block directory during cleanup', async () => {
  const { directory, service } = await fixture();
  await rm(directory, { recursive: true });
  await expect(service.cleanInterruptedBlockDirectories())
    .resolves.toBeUndefined();
});

test('reports block directory errors during cleanup', async () => {
  const { directory, state, service } = await fixture();
  const file = join(directory, 'not-a-directory');
  await writeFile(file, 'file');
  state.blockDirectory = file;
  vi.spyOn(service, 'cleanPendingCompactionOutputs').mockResolvedValueOnce();
  await expect(service.cleanInterruptedBlockDirectories()).rejects
    .toMatchObject({ code: 'ENOTDIR' });
});

test('checks maturity cooperatively for large head batches', async () => {
  const { service } = await fixture();
  const samples = Array.from({ length: 1_024 }, (_, index) => createSample({
    labels: [], timestamp: 1_000 + index % 1_000, value: 1,
  }));
  let yielded = false;
  setImmediate(() => {yielded = true;});
  expect(await service.hasMatureSample(samples, 1_999)).toBe(false);
  expect(yielded).toBe(true);
  expect(await service.hasMatureSample(samples, 2_000)).toBe(true);
});
