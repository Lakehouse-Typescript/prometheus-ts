import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

const directories: string[] = [];
const denied = Object.assign(new Error('filesystem denied'), {
  code: 'EACCES',
});

afterEach(async () => {
  vi.doUnmock('node:fs/promises');
  vi.resetModules();
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-lock-failure-'));
  directories.push(path);
  return path;
}

async function loadLocks(
  fail: (operation: string, path: string) => boolean,
) {
  vi.resetModules();
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const original = await importOriginal<typeof import('node:fs/promises')>();
    const open: typeof original.open = async (...args) => {
      const path = String(args[0]);
      if (fail('open', path)) {throw denied;}
      const handle = await original.open(...args);
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'writeFile' || property === 'sync') {
            return async (...methodArgs: unknown[]) => {
              if (fail(property, path)) {throw denied;}
              const method = target[property] as (...values: unknown[]) =>
                Promise<unknown>;
              return method.apply(target, methodArgs);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const readFile: typeof original.readFile = (async (...args: unknown[]) => {
      if (fail('read', String(args[0]))) {throw denied;}
      return (original.readFile as unknown as (...values: unknown[]) =>
        Promise<unknown>)(...args);
    }) as typeof original.readFile;
    return { ...original, open, readFile };
  });
  return import('../src/tsdb/database/locking.js');
}

test('removes incomplete locks when persistence fails', async () => {
  for (const operation of ['open', 'writeFile', 'sync', 'directorySync']) {
    const path = await directory();
    const lockPath = join(path, 'LOCK');
    const locks = await loadLocks((method, file) =>
      (method === operation && file === lockPath)
      || (operation === 'directorySync' && method === 'sync' && file === path));
    await expect(locks.acquireStorageLock(path)).rejects.toBe(denied);
    await expect(readFile(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

test('preserves a stale lock when its recovery marker cannot be written', async () => {
  const path = await directory();
  const [boot, namespace] = await Promise.all([
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    import('node:fs/promises').then(({ readlink }) =>
      readlink('/proc/self/ns/pid')),
  ]);
  const owner = JSON.stringify({
    pid: 2_000_000_000, host: hostname(),
    processIdentity: `${boot.trim()}/${namespace}`, token: 'stale',
  });
  await writeFile(join(path, 'LOCK'), owner);
  const locks = await loadLocks((method, file) =>
    method === 'writeFile' && file.endsWith('LOCK.recovery'));
  await expect(locks.acquireStorageLock(path))
    .rejects.toThrow('Unable to persist the TSDB lock recovery marker');
  expect(await readFile(join(path, 'LOCK'), 'utf8')).toBe(owner);
  await expect(readFile(join(path, 'LOCK.recovery')))
    .rejects.toMatchObject({ code: 'ENOENT' });
});

test('retains ownership when reading the lock for release fails', async () => {
  const path = await directory();
  let denyRead = false;
  const locks = await loadLocks((method, file) =>
    denyRead && method === 'read' && file === join(path, 'LOCK'));
  const lock = await locks.acquireStorageLock(path);
  denyRead = true;
  await expect(lock.release()).rejects.toBe(denied);
  denyRead = false;
  await expect(lock.release()).resolves.toBeUndefined();
  await expect(readFile(lock.path)).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['LOCK', 'LOCK.recovery'])('retries after %s disappears',
  async (name) => {
    const path = await directory();
    const [boot, namespace] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      import('node:fs/promises').then(({ readlink }) =>
        readlink('/proc/self/ns/pid')),
    ]);
    const owner = JSON.stringify({
      pid: 2_000_000_000, host: hostname(),
      processIdentity: `${boot.trim()}/${namespace}`, token: 'old',
    });
    await writeFile(join(path, 'LOCK'), owner);
    if (name === 'LOCK.recovery') {await writeFile(join(path, name), owner);}
    let removed = false;
    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const original = await importOriginal<
        typeof import('node:fs/promises')
      >();
      return {
        ...original,
        readFile: async (...args: Parameters<typeof original.readFile>) => {
          if (!removed && String(args[0]) === join(path, name)) {
            removed = true;
            await original.rm(join(path, name));
          }
          return original.readFile(...args);
        },
      };
    });
    const { acquireStorageLock } =
      await import('../src/tsdb/database/locking.js');
    const lock = await acquireStorageLock(path);
    expect(removed).toBe(true);
    await lock.release();
  });
