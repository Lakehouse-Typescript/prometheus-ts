import {
  access, mkdir, mkdtemp, readFile, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import * as locking from '../src/tsdb/database/locking.js';
import {
  DatabaseStorageStateService,
} from '../src/tsdb/database/services/storage-state.js';
import { WriteAheadLog } from '../src/tsdb/wal.js';

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-open-cleanup-'));
  directories.push(path);
  return path;
}

test('releases storage locks when opening the WAL and reports cleanup errors',
  async () => {
    const path = await directory();
    const openError = new Error('WAL open failed');
    const releaseError = new Error('Lock release failed');
    const release = locking.releaseStorageLocks;
    vi.spyOn(WriteAheadLog, 'open').mockRejectedValueOnce(openError);
    vi.spyOn(locking, 'releaseStorageLocks').mockImplementationOnce(
      async (locks) => {
        await release(locks);
        return [releaseError];
      },
    );
    await expect(TimeSeriesDatabase.open({ directory: path }))
      .rejects.toMatchObject({ errors: [openError, releaseError] });
    await expect(access(join(path, 'LOCK'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(access(join(path, 'blocks', 'LOCK')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

test('closes the WAL and releases locks after restoring fails', async () => {
  const path = await directory();
  const restoreError = new Error('Deletion journal unreadable');
  const closeError = new Error('WAL close failed');
  const releaseError = new Error('Lock cleanup failed');
  const close = WriteAheadLog.prototype.close;
  const release = locking.releaseStorageLocks;
  vi.spyOn(DatabaseStorageStateService.prototype, 'readDeletionJournal')
    .mockRejectedValueOnce(restoreError);
  vi.spyOn(WriteAheadLog.prototype, 'close').mockImplementationOnce(
    async function () {
      await close.call(this);
      throw closeError;
    },
  );
  vi.spyOn(locking, 'releaseStorageLocks').mockImplementationOnce(
    async (locks) => {
      await release(locks);
      throw releaseError;
    },
  );
  await expect(TimeSeriesDatabase.open({ directory: path }))
    .rejects.toMatchObject({
      errors: [restoreError, closeError, releaseError],
    });
  await expect(access(join(path, 'LOCK'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  const reopened = await TimeSeriesDatabase.open({ directory: path });
  await reopened.close();
});

test('releases the first lock when the block lock fails', async () => {
  const path = await directory();
  const blockDirectory = await directory();
  const openError = new Error('Block lock unavailable');
  const releaseError = new Error('Lock release failed');
  const acquire = locking.acquireStorageLock;
  const release = locking.releaseStorageLocks;
  vi.spyOn(locking, 'acquireStorageLock')
    .mockImplementationOnce(acquire)
    .mockRejectedValueOnce(openError);
  vi.spyOn(locking, 'releaseStorageLocks').mockImplementationOnce(
    async (locks) => {
      await release(locks);
      return [releaseError];
    },
  );
  await expect(TimeSeriesDatabase.open({ directory: path, blockDirectory }))
    .rejects.toMatchObject({ errors: [openError, releaseError] });
  await expect(access(join(path, 'LOCK'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('preserves unreadable blocks when opening fails', async () => {
  const path = await directory();
  const blocks = join(path, 'blocks');
  const output = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const parent = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  await mkdir(join(blocks, output), { recursive: true });
  await writeFile(join(blocks, output, 'unfinished'), 'data');
  await expect(TimeSeriesDatabase.open({ directory: path }))
    .rejects.toThrow('Unable to read TSDB block');
  const commit = JSON.stringify({
    version: 2, outputs: [output], parents: [parent], superseded: [parent],
  });
  await writeFile(join(blocks, 'compaction-commit.json'), commit);
  await expect(TimeSeriesDatabase.open({ directory: path }))
    .rejects.toMatchObject({
      message: expect.stringContaining('compaction output is missing'),
      errors: [expect.objectContaining({
        message: expect.stringContaining('Unable to read committed'),
      })],
    });
  expect(await readFile(join(blocks, output, 'unfinished'), 'utf8'))
    .toBe('data');
  expect(await readFile(join(blocks, 'compaction-commit.json'), 'utf8'))
    .toBe(commit);
  await expect(access(join(path, 'LOCK'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});
