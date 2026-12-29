import { open, readdir, readFile, readlink, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

type StorageLockOwner = {
  version?: unknown;
  pid?: unknown;
  host?: unknown;
  processIdentity?: unknown;
  processStartTime?: unknown;
  token?: unknown;
};

let processIdentityPromise: Promise<string | undefined> | undefined;
let processStartTimePromise: Promise<string | undefined> | undefined;

async function readProcessStartTime(pid: number): Promise<string | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const commandEnd = stat.lastIndexOf(')');
    if (commandEnd < 0) {
      return undefined;
    }
    const fields = stat
      .slice(commandEnd + 1)
      .trim()
      .split(/\s+/u);
    const startTime = fields[19];
    return startTime !== undefined && /^\d+$/u.test(startTime)
      ? startTime
      : undefined;
  } catch {
    return undefined;
  }
}

function getProcessStartTime(): Promise<string | undefined> {
  if (!processStartTimePromise) {
    processStartTimePromise = readProcessStartTime(process.pid);
  }
  return processStartTimePromise;
}

function getProcessIdentity(): Promise<string | undefined> {
  if (!processIdentityPromise) {
    processIdentityPromise = (async () => {
      try {
        const [bootId, pidNamespace] = await Promise.all([
          readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
          readlink('/proc/self/ns/pid'),
        ]);
        return `${bootId.trim()}/${pidNamespace}`;
      } catch {
        return undefined;
      }
    })();
  }
  return processIdentityPromise;
}

async function readStorageLockOwner(
  path: string,
): Promise<StorageLockOwner | undefined | null> {
  let contents: Buffer;
  try {
    contents = await readFile(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    return undefined;
  }
  try {
    const owner: unknown = JSON.parse(contents.toString('utf8'));
    return typeof owner === 'object' && owner !== null
      ? (owner as StorageLockOwner)
      : undefined;
  } catch {
    return undefined;
  }
}

async function isDeadLocalLockOwner(
  owner: StorageLockOwner | undefined,
  processIdentity: string | undefined,
): Promise<boolean> {
  if (
    owner === undefined ||
    !Number.isSafeInteger(owner.pid) ||
    (owner.pid as number) <= 0 ||
    owner.host !== hostname()
  ) {
    return false;
  }
  const pid = owner.pid as number;
  // A legacy lock cannot establish that the PID belongs to this runtime.
  if (owner.processIdentity === undefined) {
    return false;
  }
  if (
    typeof owner.processIdentity !== 'string' ||
    owner.processIdentity.length === 0 ||
    processIdentity === undefined
  ) {
    return false;
  }
  if (owner.processIdentity !== processIdentity) {
    const bootIdPattern = new RegExp(
      '^([0-9a-f]{8}-[0-9a-f]{4}-' +
        '[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/pid:\\[\\d+\\]$',
      'iu',
    );
    const bootId = (identity: string): string | undefined =>
      bootIdPattern.exec(identity)?.[1];
    const previousBoot = bootId(owner.processIdentity);
    const currentBoot = bootId(processIdentity);
    return (
      previousBoot !== undefined &&
      currentBoot !== undefined &&
      previousBoot !== currentBoot
    );
  }
  if (!processIsRunning(pid)) {
    return true;
  }
  if (
    typeof owner.processStartTime !== 'string' ||
    !/^\d+$/u.test(owner.processStartTime)
  ) {
    return false;
  }
  const currentStartTime = await readProcessStartTime(pid);
  return (
    currentStartTime !== undefined &&
    currentStartTime !== owner.processStartTime
  );
}

async function recoverDeadStorageLock(
  directory: string,
  path: string,
  staleToken: string,
  processIdentity: string | undefined,
  osLockProvesOwnerStopped = false,
): Promise<void> {
  const recoveryPath = `${path}.recovery`;
  const recoveryToken = randomUUID();
  const processStartTime = await getProcessStartTime();
  let recoveryHandle: Awaited<ReturnType<typeof open>>;
  while (true) {
    try {
      recoveryHandle = await open(recoveryPath, 'wx', 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const recoveryOwner = await readStorageLockOwner(recoveryPath);
      if (recoveryOwner === null) {
        continue;
      }
      if (
        typeof recoveryOwner?.token === 'string' &&
        (await isDeadLocalLockOwner(recoveryOwner, processIdentity))
      ) {
        const currentRecoveryOwner = await readStorageLockOwner(recoveryPath);
        if (
          currentRecoveryOwner?.token === recoveryOwner.token &&
          (await isDeadLocalLockOwner(currentRecoveryOwner, processIdentity))
        ) {
          await rm(recoveryPath, { force: true });
          await syncDirectory(directory);
          continue;
        }
      }
      throw new Error(
        'TSDB lock recovery is already in progress or needs manual recovery ' +
          `at ${JSON.stringify(recoveryPath)}; confirm its owner ` +
          'has stopped before removing the marker',
      );
    }
  }
  try {
    await recoveryHandle.writeFile(
      JSON.stringify({
        version: 2,
        pid: process.pid,
        host: hostname(),
        ...(processIdentity === undefined ? {} : { processIdentity }),
        ...(processStartTime === undefined ? {} : { processStartTime }),
        token: recoveryToken,
        lockToken: staleToken,
      }),
    );
    await recoveryHandle.sync();
    await recoveryHandle.close();
  } catch (error) {
    await recoveryHandle.close().catch(() => undefined);
    await rm(recoveryPath, { force: true }).catch(() => undefined);
    throw new Error(
      'Unable to persist the TSDB lock recovery marker at ' +
        JSON.stringify(recoveryPath),
      { cause: error },
    );
  }
  try {
    const currentOwner = await readStorageLockOwner(path);
    if (
      currentOwner?.token === staleToken &&
      ((osLockProvesOwnerStopped && currentOwner.version === 3) ||
        (await isDeadLocalLockOwner(currentOwner, processIdentity)))
    ) {
      await rm(path, { force: true });
      await syncDirectory(directory);
    }
  } finally {
    const recoveryOwner = await readStorageLockOwner(recoveryPath);
    if (recoveryOwner?.token === recoveryToken) {
      await rm(recoveryPath, { force: true });
      await syncDirectory(directory);
    }
  }
}

async function storageLockOwnerMessage(
  directory: string,
  path: string,
  owner: StorageLockOwner | undefined,
  processIdentity: string | undefined,
  hasOsLock: boolean,
): Promise<string | undefined> {
  if (hasOsLock && owner?.version === 3 && typeof owner.token === 'string') {
    await recoverDeadStorageLock(directory, path, owner.token, processIdentity,
      true);
    return undefined;
  }
  if (
    !owner ||
    !Number.isSafeInteger(owner.pid) ||
    (owner.pid as number) <= 0
  ) {
    return 'the lock owner could not be read';
  }
  const pid = owner.pid as number;
  if (typeof owner.host !== 'string' || owner.host.length === 0) {
    return `process ${pid} owns the lock, but its host was not recorded`;
  }
  if (owner.host !== hostname()) {
    return `process ${pid} on host ${JSON.stringify(owner.host)} owns the lock`;
  }
  if (
    typeof owner.token === 'string' &&
    owner.token.length > 0 &&
    (await isDeadLocalLockOwner(owner, processIdentity))
  ) {
    await recoverDeadStorageLock(directory, path, owner.token, processIdentity);
    return undefined;
  }
  if (owner.processIdentity === undefined) {
    if (processIsRunning(pid)) {
      return (
        `process ${pid} on host ${JSON.stringify(owner.host)}` +
        ' is still running'
      );
    }
    return (
      `process ${pid} on host ${JSON.stringify(owner.host)}` +
      ' left a legacy lock without a runtime identity'
    );
  }
  if (owner.processIdentity !== undefined) {
    if (
      typeof owner.processIdentity !== 'string' ||
      owner.processIdentity.length === 0
    ) {
      return (
        `process ${pid} on host ${JSON.stringify(owner.host)}` +
        ' has an invalid runtime identity'
      );
    }
    if (processIdentity === undefined) {
      return (
        `process ${pid} on host ${JSON.stringify(owner.host)}` +
        ' has a runtime identity that could not be verified'
      );
    }
    if (owner.processIdentity !== processIdentity) {
      return (
        `process ${pid} on host ${JSON.stringify(owner.host)}` +
        ' belongs to a different runtime identity'
      );
    }
  }
  if (await isDeadLocalLockOwner(owner, processIdentity)) {
    if (typeof owner.token !== 'string' || owner.token.length === 0) {
      return (
        `process ${pid} on host ${JSON.stringify(owner.host)}` +
        ' left a lock without an ownership token'
      );
    }
    await recoverDeadStorageLock(directory, path, owner.token, processIdentity);
    return undefined;
  }
  return (
    `process ${pid} on host ${JSON.stringify(owner.host)}` + ' is still running'
  );
}

async function handleStorageLockContention(
  directory: string,
  path: string,
  processIdentity: string | undefined,
): Promise<void> {
  let owner = await readStorageLockOwner(path);
  for (let attempt = 0; owner === undefined && attempt < 4; attempt += 1) {
    await delay(10);
    owner = await readStorageLockOwner(path);
  }
  if (owner === null) {
    return;
  }
  const ownerMessage = await storageLockOwnerMessage(
    directory,
    path,
    owner,
    processIdentity,
    true,
  );
  if (ownerMessage === undefined) {
    return;
  }
  throw new Error(
    `TSDB directory ${JSON.stringify(directory)} is locked because ` +
      `${ownerMessage}; verify the owner is stopped before removing ` +
      JSON.stringify(path),
  );
}

async function acquireStorageMarker(
  directory: string,
): Promise<StorageLock> {
  const path = join(directory, 'LOCK');
  const token = randomUUID();
  const [processIdentity, processStartTime] = await Promise.all([
    getProcessIdentity(),
    getProcessStartTime(),
  ]);
  let handle: Awaited<ReturnType<typeof open>>;
  while (true) {
    try {
      handle = await open(path, 'wx', 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      await handleStorageLockContention(directory, path, processIdentity);
    }
  }

  try {
    await handle.writeFile(
      JSON.stringify({
        version: 3,
        pid: process.pid,
        host: hostname(),
        ...(processIdentity === undefined ? {} : { processIdentity }),
        ...(processStartTime === undefined ? {} : { processStartTime }),
        token,
        createdAt: Date.now(),
      }),
    );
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
      if (released) {
        return;
      }
      let owner: { token?: unknown };
      try {
        owner = JSON.parse((await readFile(path)).toString('utf8')) as {
          token?: unknown;
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          released = true;
          return;
        }
        throw error;
      }
      if (owner.token !== token) {
        throw new Error(
          `TSDB lock ownership changed for ${JSON.stringify(path)}`,
        );
      }
      try {
        await rm(path);
        await syncDirectory(directory);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          throw error;
        }
      }
      released = true;
    },
  });
}

export async function acquireStorageLock(
  directory: string,
): Promise<StorageLock> {
  const { flockSync } = await import('fs-ext-extra-prebuilt');
  const handle = await open(join(directory, 'LOCK.os'), 'a+', 0o600);
  try {
    flockSync(handle.fd, 'exnb');
  } catch (error) {
    await handle.close();
    throw new Error(
      `TSDB directory ${JSON.stringify(directory)} is locked ` +
        'or cannot be locked',
      { cause: error },
    );
  }
  let prometheusHandle: Awaited<ReturnType<typeof open>> | undefined;
  if (process.platform === 'linux') {
    try {
      // Prometheus uses this file for its directory lock on Linux.
      prometheusHandle = await open(join(directory, 'lock'), 'a+', 0o600);
      flockSync(prometheusHandle.fd, 'exnb');
    } catch (error) {
      await prometheusHandle?.close();
      await handle.close();
      throw new Error('TSDB directory is locked by another process', {
        cause: error,
      });
    }
  }
  let marker: StorageLock;
  try {
    marker = await acquireStorageMarker(directory);
  } catch (error) {
    await prometheusHandle?.close();
    await handle.close();
    throw error;
  }
  let released = false;
  return Object.freeze({
    path: marker.path,
    token: marker.token,
    release: async () => {
      if (released) {return;}
      await marker.release();
      await prometheusHandle?.close();
      await handle.close();
      released = true;
    },
  });
}

export async function releaseStorageLocks(
  locks: readonly StorageLock[],
): Promise<unknown[]> {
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
