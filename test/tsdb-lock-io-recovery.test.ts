import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { acquireStorageLock } from '../src/tsdb/database/locking.js';

const faults = vi.hoisted(() => ({
  path: '',
  operation: '' as '' | 'open' | 'write' | 'sync' | 'remove' | 'disappear',
  error: new Error('filesystem failure'),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const path = String(args[0]);
      if (path === faults.path && faults.operation === 'open') {
        throw faults.error;
      }
      const file = await actual.open(...args);
      if (path !== faults.path) {return file;}
      return new Proxy(file, {
        get(target, property) {
          if (property === 'writeFile' && faults.operation === 'write') {
            return async () => {throw faults.error;};
          }
          if (property === 'sync' && faults.operation === 'sync') {
            return async () => {throw faults.error;};
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (String(args[0]) === faults.path && faults.operation === 'remove') {
        throw faults.error;
      }
      if (String(args[0]) === faults.path && faults.operation === 'disappear') {
        await actual.rm(...args);
      }
      return actual.rm(...args);
    },
  };
});

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-lock-io-'));
  directories.push(path);
  return path;
}

afterEach(async () => {
  faults.path = '';
  faults.operation = '';
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

test('cleans failed lock acquisition and permits a later retry', async () => {
  const path = await directory();
  const lockPath = join(path, 'LOCK');
  for (const [target, operation] of [
    [lockPath, 'open'], [lockPath, 'write'], [lockPath, 'sync'], [path, 'sync'],
  ] as const) {
    faults.path = target;
    faults.operation = operation;
    await expect(acquireStorageLock(path)).rejects.toBe(faults.error);
    await expect(readFile(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  faults.operation = '';
  const lock = await acquireStorageLock(path);
  await lock.release();
});

test('retries failed release and tolerates a lock removed during release', async () => {
  const path = await directory();
  const lock = await acquireStorageLock(path);
  faults.path = lock.path;
  faults.operation = 'remove';
  await expect(lock.release()).rejects.toBe(faults.error);
  await expect(readFile(lock.path)).resolves.toBeDefined();
  faults.operation = 'disappear';
  await expect(lock.release()).resolves.toBeUndefined();
  await expect(lock.release()).resolves.toBeUndefined();
});

test.skipIf(process.platform !== 'linux')('retains stale locks', async () => {
  const path = await directory();
  const lock = await acquireStorageLock(path);
  const owner = JSON.parse(await readFile(lock.path, 'utf8')) as {
    processIdentity?: string;
  };
  await lock.release();
  expect(owner.processIdentity).toBeDefined();
  const stale = JSON.stringify({
    ...owner, pid: 2_000_000_000, token: 'previous-owner',
  });
  await writeFile(lock.path, stale);
  faults.path = `${lock.path}.recovery`;
  for (const operation of ['open', 'write', 'sync'] as const) {
    faults.operation = operation;
    await expect(acquireStorageLock(path)).rejects.toThrow();
    await expect(readFile(lock.path, 'utf8')).resolves.toBe(stale);
    await expect(readFile(faults.path))
      .rejects.toMatchObject({ code: 'ENOENT' });
  }
  faults.operation = '';
  const recovered = await acquireStorageLock(path);
  await recovered.release();
});
