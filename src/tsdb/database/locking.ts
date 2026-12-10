import { open, readdir, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { type StorageLock } from './early.js';

export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function syncTree(path: string): Promise<void> {
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      await syncTree(child);
    } else if (entry.isFile()) {
      const file = await open(child, 'r');
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    }
  }
  await syncDirectory(path);
}

export function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function acquireStorageLock(directory: string): Promise<StorageLock> {
  const path = join(directory, 'LOCK');
  const token = randomUUID();
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {throw error;}
    let ownerMessage = 'the lock owner could not be read';
    try {
      const owner = JSON.parse((await readFile(path)).toString('utf8')) as { pid?: unknown; host?: unknown };
      if (Number.isSafeInteger(owner.pid) && (owner.pid as number) > 0) {
        const pid = owner.pid as number;
        if (typeof owner.host !== 'string' || owner.host.length === 0) {
          ownerMessage = `process ${pid} owns the lock, but its host was not recorded`;
        } else if (owner.host !== hostname()) {
          ownerMessage = `process ${pid} on host ${JSON.stringify(owner.host)} owns the lock`;
        } else {
          ownerMessage = processIsRunning(pid)
            ? `process ${pid} on host ${JSON.stringify(owner.host)} is still running`
            : `process ${pid} on host ${JSON.stringify(owner.host)} left a lock after stopping`;
        }
      }
    } catch {
      // Keep the ownership message conservative when the file is incomplete or unreadable.
    }
    throw new Error(`TSDB directory ${JSON.stringify(directory)} is locked because ${ownerMessage}; verify the owner is stopped before removing ${JSON.stringify(path)}`);
  }

  try {
    await handle.writeFile(JSON.stringify({ version: 1, pid: process.pid, host: hostname(), token, createdAt: Date.now() }));
    await handle.sync();
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    await syncDirectory(directory);
  } catch (error) {
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  }

  let released = false;
  return Object.freeze({
    path,
    token,
    release: async () => {
      if (released) {return;}
      let owner: { token?: unknown };
      try {
        owner = JSON.parse((await readFile(path)).toString('utf8')) as { token?: unknown };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          released = true;
          return;
        }
        throw error;
      }
      if (owner.token !== token) {throw new Error(`TSDB lock ownership changed for ${JSON.stringify(path)}`);}
      try {
        await rm(path);
        await syncDirectory(directory);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {throw error;}
      }
      released = true;
    },
  });
}

export async function releaseStorageLocks(locks: readonly StorageLock[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const lock of [...locks].reverse()) {
    try {
      await lock.release();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}
