import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

const directories: string[] = [];

afterEach(async () => {
  vi.doUnmock('node:fs/promises');
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

test('propagates non-missing errors while inspecting native WAL and legacy paths', async () => {
  const unreadable = await mkdtemp(join(tmpdir(), 'prometheus-ts-wal-unreadable-'));
  const statFailureDirectory = await mkdtemp(join(tmpdir(), 'prometheus-ts-wal-stat-error-'));
  directories.push(unreadable, statFailureDirectory);
  const statFailurePath = join(statFailureDirectory, '000000001');
  const readdirFailure = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const statFailure = Object.assign(new Error('stat denied'), { code: 'EACCES' });

  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    const readdir = async (...args: unknown[]): Promise<unknown> => {
      if (String(args[0]) === unreadable) {throw readdirFailure;}
      return (original.readdir as unknown as (...args: unknown[]) => Promise<unknown>)(...args);
    };
    const stat = async (...args: unknown[]): Promise<unknown> => {
      if (String(args[0]) === statFailurePath) {throw statFailure;}
      return (original.stat as unknown as (...args: unknown[]) => Promise<unknown>)(...args);
    };
    return {
      ...original,
      readdir: readdir as typeof original.readdir,
      stat: stat as typeof original.stat,
    };
  });

  const { readWriteAheadLog, WriteAheadLog } = await import('../src/tsdb/wal.js');
  await expect(readWriteAheadLog(unreadable)).rejects.toMatchObject({ code: 'EACCES' });
  await expect(WriteAheadLog.open(statFailureDirectory)).rejects.toMatchObject({ code: 'EACCES' });
});
