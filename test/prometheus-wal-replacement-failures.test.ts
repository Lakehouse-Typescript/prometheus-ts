import {
  mkdir, mkdtemp, readFile, readdir, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'prometheus-ts-wal-replace-'));
  roots.push(root);
  const directory = join(root, 'wal');
  const stage = join(root, 'wal.stage-test');
  await mkdir(directory);
  await mkdir(stage);
  await writeFile(join(directory, 'data'), 'original');
  await writeFile(join(stage, 'data'), 'replacement');
  return { root, directory, stage };
}

afterEach(async () => {
  vi.doUnmock('node:fs/promises');
  vi.doUnmock('../src/tsdb/prometheus-wal-metadata.js');
  vi.resetModules();
  await Promise.all(roots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true })));
});

test('rolls an installed WAL back when directory sync fails', async () => {
  const { root, directory, stage } = await fixture();
  const failure = new Error('directory sync failed');
  let calls = 0;
  vi.doMock(
    '../src/tsdb/prometheus-wal-metadata.js', async (importOriginal) => {
    const original = await importOriginal<typeof import(
      '../src/tsdb/prometheus-wal-metadata.js'
    )>();
    return {
      ...original,
      syncDirectory: async (path: string) => {
        if (path === root && ++calls === 1) {throw failure;}
        return original.syncDirectory(path);
      },
    };
  });
  const { replacePrometheusWalDirectory } =
    await import('../src/tsdb/prometheus-wal-repair.js');
  await expect(replacePrometheusWalDirectory(directory, stage))
    .rejects.toBe(failure);
  expect(await readFile(join(directory, 'data'), 'utf8')).toBe('original');
  expect(await readFile(join(stage, 'data'), 'utf8')).toBe('replacement');
  expect((await readdir(root)).sort()).toEqual(['wal', 'wal.stage-test']);
  expect(calls).toBe(2);
});

test('reports rollback failures while preserving both WAL copies', async () => {
  const { root, directory, stage } = await fixture();
  const syncFailure = new Error('sync failed');
  const renameFailure = new Error('rollback rename failed');
  vi.doMock(
    '../src/tsdb/prometheus-wal-metadata.js', async (importOriginal) => {
    const original = await importOriginal<typeof import(
      '../src/tsdb/prometheus-wal-metadata.js'
    )>();
    return {
      ...original,
      syncDirectory: async (path: string) => {
        if (path === root) {throw syncFailure;}
        return original.syncDirectory(path);
      },
    };
  });
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      rename: async (...args: Parameters<typeof original.rename>) => {
        if (String(args[0]) === directory && String(args[1]) === stage) {
          throw renameFailure;
        }
        if (String(args[1]) === directory && String(args[0]) !== stage) {
          throw renameFailure;
        }
        return original.rename(...args);
      },
    };
  });
  const { replacePrometheusWalDirectory } =
    await import('../src/tsdb/prometheus-wal-repair.js');
  const result = await replacePrometheusWalDirectory(directory, stage)
    .catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  expect((result as AggregateError).errors)
    .toEqual([syncFailure, renameFailure, renameFailure, syncFailure]);
  const backup = (await readdir(root)).find((name) =>
    name.startsWith('wal.backup-'));
  expect(backup).toBeDefined();
  expect(await readFile(join(root, backup!, 'data'), 'utf8')).toBe('original');
  expect(await readFile(join(directory, 'data'), 'utf8')).toBe('replacement');
});

test('keeps a committed WAL when backup cleanup fails and recovers later', async () => {
  const { root, directory, stage } = await fixture();
  const failure = new Error('backup cleanup failed');
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...original,
      rm: async (...args: Parameters<typeof original.rm>) => {
        if (String(args[0]).startsWith(directory + '.backup-')) {throw failure;}
        return original.rm(...args);
      },
    };
  });
  const { replacePrometheusWalDirectory } =
    await import('../src/tsdb/prometheus-wal-repair.js');
  await replacePrometheusWalDirectory(directory, stage);
  expect(await readFile(join(directory, 'data'), 'utf8')).toBe('replacement');
  expect((await readdir(root)).some((name) => name.startsWith('wal.backup-')))
    .toBe(true);
  vi.doUnmock('node:fs/promises');
  vi.resetModules();
  const { recoverPrometheusWalDirectory } =
    await import('../src/tsdb/prometheus-wal-repair.js');
  await recoverPrometheusWalDirectory(directory);
  expect(await readdir(root)).toEqual(['wal']);
  expect(await readFile(join(directory, 'data'), 'utf8')).toBe('replacement');
});
