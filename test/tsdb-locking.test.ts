import {
  access,
  mkdtemp,
  readFile,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  acquireStorageLock,
  processIsRunning,
} from '../src/tsdb/database/locking.js';

const deadPid = 2_147_483_647;

async function currentRuntimeIdentity(): Promise<string | undefined> {
  try {
    const [bootId, pidNamespace] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      readlink('/proc/self/ns/pid'),
    ]);
    return `${bootId.trim()}/${pidNamespace}`;
  } catch {
    return undefined;
  }
}

describe('TSDB storage locks', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-lock-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test('preserves legacy locks and recovers dead v2 owners', async () => {
    const path = join(directory, 'LOCK');
    const legacyOwner = {
      version: 1,
      pid: deadPid,
      host: hostname(),
      token: 'stale-owner',
    };
    await writeFile(path, JSON.stringify(legacyOwner));

    await expect(acquireStorageLock(directory))
      .rejects.toThrow('legacy lock without a runtime identity');
    await expect(readFile(path, 'utf8'))
      .resolves.toBe(JSON.stringify(legacyOwner));

    const processIdentity = await currentRuntimeIdentity();
    if (processIdentity === undefined) {return;}
    await writeFile(path, JSON.stringify({
      version: 2,
      pid: deadPid,
      host: hostname(),
      processIdentity,
      token: 'stale-owner',
    }));

    const lock = await acquireStorageLock(directory);
    const owner = JSON.parse(
      await readFile(path, 'utf8'),
    ) as Record<string, unknown>;
    expect(owner).toMatchObject({
      pid: process.pid,
      host: hostname(),
      token: lock.token,
    });
    await expect(access(`${path}.recovery`))
      .rejects.toMatchObject({ code: 'ENOENT' });

    await lock.release();
    await lock.release();
    await expect(readFile(path, 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('preserves locks owned by a running local process or another host', async () => {
    const path = join(directory, 'LOCK');
    const owners = [
      { pid: process.pid, host: hostname(), token: 'active-owner' },
      { pid: process.pid, host: 'another-host', token: 'remote-owner' },
    ];

    for (const owner of owners) {
      await writeFile(path, JSON.stringify(owner));
      await expect(acquireStorageLock(directory))
        .rejects.toThrow('is locked because');
      await expect(readFile(path, 'utf8')).resolves.toBe(JSON.stringify(owner));
      await rm(path);
    }
  });

  test('does not remove a dead owner while another process holds recovery', async () => {
    const path = join(directory, 'LOCK');
    const recoveryPath = `${path}.recovery`;
    const processIdentity = await currentRuntimeIdentity();
    if (processIdentity === undefined) {return;}
    await writeFile(path, JSON.stringify({
      version: 2,
      pid: deadPid,
      host: hostname(),
      processIdentity,
      token: 'stale-owner',
    }));
    await writeFile(recoveryPath, JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: 'active-recovery',
    }));

    await expect(acquireStorageLock(directory))
      .rejects.toThrow('recovery is already in progress');
    await expect(readFile(path, 'utf8')).resolves.toContain('stale-owner');
    await expect(readFile(recoveryPath, 'utf8'))
      .resolves.toContain('active-recovery');
  });

  test('reports active and missing process ids accurately', () => {
    expect(processIsRunning(process.pid)).toBe(true);
    expect(processIsRunning(deadPid)).toBe(false);
  });
});
