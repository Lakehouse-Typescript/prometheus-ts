import { mkdtemp, open, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { DatabaseStorageStateContext } from
  '../src/tsdb/database/runtime.js';
import { DatabaseStorageStateService } from
  '../src/tsdb/database/services/storage-state.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename) };
});

const directories: string[] = [];
const output = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const parent = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

afterEach(async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>(
    'node:fs/promises',
  );
  vi.mocked(open).mockReset().mockImplementation(actual.open);
  vi.mocked(rename).mockReset().mockImplementation(actual.rename);
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

test.each(['sync', 'rename'] as const)(
  'removes the temporary commit journal after a %s failure',
  async (failurePoint) => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-commit-io-'));
    directories.push(directory);
    const service = new DatabaseStorageStateService({
      state: { blockDirectory: directory, storageDirectory: directory },
    } as unknown as DatabaseStorageStateContext);
    const failure = new Error(`${failurePoint} failed`);
    if (failurePoint === 'rename') {
      vi.mocked(rename).mockRejectedValueOnce(failure);
    } else {
      const actual = await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const handle = await actual.open(...args);
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(failure);
        return handle;
      });
    }
    await expect(service.writeCompactionCommitJournal(
      [output], [parent], [parent],
    ))
      .rejects.toBe(failure);
    expect(await readdir(directory)).toEqual([]);
    expect(await service.readCompactionCommitJournal()).toBeUndefined();
    await service.writeCompactionCommitJournal([output], [parent], [parent]);
    expect(await service.readCompactionCommitJournal()).toMatchObject({
      outputs: [output], parents: [parent], superseded: [parent],
    });
  },
);
