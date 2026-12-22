import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { StorageLock } from '../src/tsdb/database/early.js';
import {
  acquireStorageLock,
  processIsRunning,
  releaseStorageLocks,
  syncDirectory,
  syncTree,
} from '../src/tsdb/database/locking.js';

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-lock-coverage-'),
  );
  directories.push(directory);
  return directory;
}

async function processIdentity(): Promise<string> {
  const [bootId, namespace] = await Promise.all([
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    readlink('/proc/self/ns/pid'),
  ]);
  return `${bootId.trim()}/${namespace}`;
}

async function writeOwner(directory: string, owner: unknown): Promise<void> {
  await writeFile(join(directory, 'LOCK'), JSON.stringify(owner));
}

test('syncs directories and nested files and checks running process outcomes', async () => {
  const directory = await temporaryDirectory();
  const nested = join(directory, 'nested');
  await mkdir(nested);
  await writeFile(join(nested, 'data'), 'durable');
  await symlink('missing-target', join(directory, 'ignored-link'));
  await expect(syncTree(directory)).resolves.toBeUndefined();
  await expect(syncDirectory(directory)).resolves.toBeUndefined();
  expect(processIsRunning(process.pid)).toBe(true);
  expect(processIsRunning(2_000_000_000)).toBe(false);

  vi.spyOn(process, 'kill').mockImplementation((() => {
    throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
  }) as typeof process.kill);
  expect(processIsRunning(2_000_000_001)).toBe(true);
});

test('acquires a lock, releases it idempotently, and handles a removed lock', async () => {
  const directory = await temporaryDirectory();
  const lock = await acquireStorageLock(directory);
  const owner = JSON.parse(await readFile(lock.path, 'utf8')) as Record<
    string,
    unknown
  >;
  expect(owner).toMatchObject({
    version: 3,
    pid: process.pid,
    host: hostname(),
    token: lock.token,
  });
  await lock.release();
  await lock.release();
  await expect(readFile(lock.path)).rejects.toMatchObject({ code: 'ENOENT' });

  const removedDirectory = await temporaryDirectory();
  const removedLock = await acquireStorageLock(removedDirectory);
  await rm(removedLock.path);
  await expect(removedLock.release()).resolves.toBeUndefined();
});

test('reports unreadable, remote, malformed, active, and legacy lock owners', async () => {
  const identity = await processIdentity();
  const cases: readonly Readonly<{
    owner: unknown;
    message: string;
    raw?: string;
  }>[] = [
    {
      owner: { pid: 'bad', host: hostname() },
      message: 'the lock owner could not be read',
    },
    { owner: { pid: process.pid }, message: 'host was not recorded' },
    {
      owner: { pid: process.pid, host: 'another-host' },
      message: 'on host "another-host" owns the lock',
    },
    {
      owner: { pid: process.pid, host: hostname(), processIdentity: 5 },
      message: 'invalid runtime identity',
    },
    {
      owner: {
        pid: process.pid,
        host: hostname(),
        processIdentity: 'different-runtime',
      },
      message: 'different runtime identity',
    },
    {
      owner: { pid: process.pid, host: hostname() },
      message: 'is still running',
    },
    {
      owner: {
        pid: process.pid,
        host: hostname(),
        processIdentity: identity,
        processStartTime: 'bad',
      },
      message: 'is still running',
    },
    { owner: null, message: 'the lock owner could not be read' },
    {
      owner: undefined,
      raw: '{invalid json',
      message: 'the lock owner could not be read',
    },
  ];
  for (const entry of cases) {
    const directory = await temporaryDirectory();
    if (entry.raw !== undefined) {
      await writeFile(join(directory, 'LOCK'), entry.raw);
    } else {
      await writeOwner(directory, entry.owner);
    }
    await expect(acquireStorageLock(directory)).rejects.toThrow(entry.message);
  }

  const deadDirectory = await temporaryDirectory();
  const legacyOwner = {
    version: 1, pid: 2_000_000_002, host: hostname(), token: 'legacy-token',
  };
  await writeOwner(deadDirectory, legacyOwner);
  await expect(acquireStorageLock(deadDirectory))
    .rejects.toThrow('legacy lock without a runtime identity');
  await expect(readFile(join(deadDirectory, 'LOCK'), 'utf8'))
    .resolves.toBe(JSON.stringify(legacyOwner));

  const noTokenDirectory = await temporaryDirectory();
  await writeOwner(noTokenDirectory, {
    pid: 2_000_000_003,
    host: hostname(),
    processIdentity: identity,
  });
  await expect(acquireStorageLock(noTokenDirectory)).rejects.toThrow(
    'without an ownership token',
  );
});

test('recovers stale lock tokens and rejects an existing recovery marker', async () => {
  const identity = await processIdentity();
  const deadDirectory = await temporaryDirectory();
  await writeOwner(deadDirectory, {
    version: 2,
    pid: 2_000_000_004,
    host: hostname(),
    processIdentity: identity,
    token: 'stale-token',
  });
  const recovered = await acquireStorageLock(deadDirectory);
  expect(recovered.token).not.toBe('stale-token');
  await expect(readFile(`${recovered.path}.recovery`)).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await recovered.release();

  const restartedDirectory = await temporaryDirectory();
  await writeOwner(restartedDirectory, {
    version: 2, pid: process.pid, host: hostname(), processIdentity: identity,
    processStartTime: '0', token: 'old-process-token',
  });
  const restarted = await acquireStorageLock(restartedDirectory);
  expect(restarted.token).not.toBe('old-process-token');
  await restarted.release();

  const markerDirectory = await temporaryDirectory();
  await writeOwner(markerDirectory, {
    version: 2,
    pid: 2_000_000_005,
    host: hostname(),
    processIdentity: identity,
    token: 'stale-token',
  });
  await writeFile(
    join(markerDirectory, 'LOCK.recovery'),
    JSON.stringify({ token: 'another-recovery' }),
  );
  await expect(acquireStorageLock(markerDirectory)).rejects.toThrow(
    'lock recovery is already in progress',
  );
});

test('recovers stale recovery markers from a previous boot', async () => {
  const identity = await processIdentity();
  const previousBoot = identity.replace(/^[0-9a-f]/u,
    (first) => first === '0' ? '1' : '0');
  const directory = await temporaryDirectory();
  const owner = {
    pid: process.pid, host: hostname(), processIdentity: previousBoot,
    token: 'old-boot',
  };
  await writeOwner(directory, owner);
  await writeFile(join(directory, 'LOCK.recovery'), JSON.stringify(owner));
  const lock = await acquireStorageLock(directory);
  expect(lock.token).not.toBe(owner.token);
  await lock.release();
  await expect(readFile(join(directory, 'LOCK.recovery')))
    .rejects.toMatchObject({ code: 'ENOENT' });
});

test('preserves invalid lock contents when releasing ownership fails', async () => {
  const directory = await temporaryDirectory();
  const lock = await acquireStorageLock(directory);
  await writeFile(lock.path, '{invalid');
  await expect(lock.release()).rejects.toBeInstanceOf(SyntaxError);
  expect(await readFile(lock.path, 'utf8')).toBe('{invalid');
  await expect(acquireStorageLock(join(directory, 'missing')))
    .rejects.toMatchObject({ code: 'ENOENT' });
});

test('reports changed ownership and releases all locks in reverse order', async () => {
  const directory = await temporaryDirectory();
  const lock = await acquireStorageLock(directory);
  await writeOwner(directory, { token: 'replacement-token' });
  await expect(lock.release()).rejects.toThrow('ownership changed');

  const events: string[] = [];
  const locks = [
    {
      path: 'first',
      token: 'one',
      release: vi.fn(async () => {
        events.push('first');
      }),
    },
    {
      path: 'broken',
      token: 'two',
      release: vi.fn(async () => {
        events.push('broken');
        throw new Error('release failed');
      }),
    },
    {
      path: 'last',
      token: 'three',
      release: vi.fn(async () => {
        events.push('last');
      }),
    },
  ] as unknown as readonly StorageLock[];
  const errors = await releaseStorageLocks(locks);
  expect(events).toEqual(['last', 'broken', 'first']);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ message: 'release failed' });
});
