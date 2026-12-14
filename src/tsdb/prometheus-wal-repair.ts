import { copyFile, link, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { log } from '../util/logger.js';
import { parseSegmentIndex, segmentFiles } from './prometheus-wal-fragments.js';
import { syncDirectory } from './prometheus-wal-metadata.js';
import { type NativeReadResult } from './prometheus-wal-primitives.js';

export async function cleanupInterruptedWalRepairs(directory: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return;}
    throw error;
  }
  const repairs = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith('.repair-'));
  if (repairs.length === 0) {return;}
  for (const entry of repairs) {
    const repairDirectory = join(directory, entry.name);
    const manifestPath = join(repairDirectory, 'recovery.json');
    let hasManifest = true;
    try {
      await stat(manifestPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
      hasManifest = false;
    }
    if (!hasManifest) {
      const files = await readdir(repairDirectory, { withFileTypes: true });
      const manifest = await open(manifestPath, 'wx', 0o600);
      try {
        await manifest.writeFile(`${JSON.stringify({
          version: 1,
          createdAt: new Date().toISOString(),
          reason: 'Interrupted WAL recovery data preserved during startup',
          archivedSegments: files.filter((file) => file.isFile() && parseSegmentIndex(file.name) !== undefined)
            .map((file) => file.name),
        }, null, 2)}\n`);
        await manifest.sync();
      } finally {
        await manifest.close();
      }
      await syncDirectory(repairDirectory);
    }
    await rename(repairDirectory, join(directory, `.corrupt-interrupted-${randomUUID()}`));
  }
  await syncDirectory(directory);
  log('warn', `Preserved ${repairs.length} interrupted WAL recovery archive(s) in ${JSON.stringify(directory)}.`);
}

async function preserveWalRecoveryArchive(
  directory: string,
  repair: NonNullable<NativeReadResult['repair']>,
  laterSegments: readonly Readonly<{ path: string; index: number }>[],
): Promise<string> {
  const temporary = join(directory, `.repair-${randomUUID()}`);
  const archive = join(directory, `.corrupt-${randomUUID()}`);
  const segmentFilesToPreserve = [repair.path, ...laterSegments.map(({ path }) => path)];
  await mkdir(temporary, { mode: 0o700 });
  try {
    for (const [index, source] of segmentFilesToPreserve.entries()) {
      const destination = join(temporary, basename(source));
      if (index === 0) {
        await copyFile(source, destination);
      } else {
        // Later segments are unlinked after the archive is synced, so a hardlink preserves them without duplicating their blocks.
        await link(source, destination).catch(() => copyFile(source, destination));
      }
      const handle = await open(destination, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    const recovery = {
      version: 1,
      createdAt: new Date().toISOString(),
      segmentIndex: repair.segmentIndex ?? parseSegmentIndex(basename(repair.path)),
      validBytes: repair.size,
      reason: repair.reason ?? 'WAL recovery truncated the log at this offset',
      archivedSegments: segmentFilesToPreserve.map((path) => basename(path)),
    };
    const manifest = await open(join(temporary, 'recovery.json'), 'wx', 0o600);
    try {
      await manifest.writeFile(`${JSON.stringify(recovery, null, 2)}\n`);
      await manifest.sync();
    } finally {
      await manifest.close();
    }
    await syncDirectory(temporary);
    await rename(temporary, archive);
    await syncDirectory(directory);
    return archive;
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function maybeRepairTail(repair: NativeReadResult['repair']): Promise<void> {
  if (!repair) {return;}
  const directory = dirname(repair.path);
  const repairSegmentIndex = repair.segmentIndex ?? parseSegmentIndex(basename(repair.path));
  const laterSegments = repairSegmentIndex === undefined
    ? Object.freeze([])
    : (await segmentFiles(directory)).filter((segment) => segment.index > repairSegmentIndex);
  const archive = await preserveWalRecoveryArchive(directory, repair, laterSegments);
  for (const segment of laterSegments) {await rm(segment.path, { force: true });}
  if (laterSegments.length > 0) {await syncDirectory(directory);}
  const handle = await open(repair.path, 'r+');
  try {
    await handle.truncate(repair.size);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(directory);
  log('warn', `Prometheus WAL recovery kept records before byte ${repair.size} in segment ${repairSegmentIndex ?? basename(repair.path)}; archived damaged data at ${JSON.stringify(archive)}.`);
}

export async function replacePrometheusWalDirectory(directory: string, stage: string): Promise<void> {
  const parent = dirname(directory);
  const name = basename(directory);
  const backup = join(parent, name + '.backup-' + randomUUID());
  let movedOriginal = false;
  try {
    try {
      await rename(directory, backup);
      movedOriginal = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
    }
    await rename(stage, directory);
    try {
      await syncDirectory(parent);
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      try {
        await rename(directory, stage);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
      if (movedOriginal) {
        try {
          await rename(backup, directory);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      try {
        await syncDirectory(parent);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError([error, ...rollbackErrors], 'Unable to confirm or roll back Prometheus WAL replacement');
      }
      throw error;
    }
  } catch (error) {
    if (movedOriginal) {
      try {
        await stat(directory);
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code === 'ENOENT') {
          await rename(backup, directory);
          await syncDirectory(parent);
        }
      }
    }
    throw error;
  }
  if (movedOriginal) {
    try {
      await rm(backup, { recursive: true, force: true });
      await syncDirectory(parent);
    } catch (error) {
      // The new WAL is already durable; startup recovery removes any leftover backup.
      log('warn', `Prometheus WAL replacement committed; backup cleanup will be retried at startup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export async function recoverPrometheusWalDirectory(
  directory: string,
  options: Readonly<{ preserveStages?: boolean }> = {},
): Promise<void> {
  const parent = dirname(directory);
  const name = basename(directory);
  let entries;
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return;}
    throw error;
  }
  let exists = true;
  try {
    await stat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
    exists = false;
  }
  const backups = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith(name + '.backup-'))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (!exists && backups.length > 0) {
    const backup = backups.at(-1)!;
    await rename(join(parent, backup.name), directory);
    exists = true;
  }
  const cleanup = entries.filter((entry) => entry.isDirectory()
    && ((!options.preserveStages && entry.name.startsWith(name + '.stage-'))
      || (exists && entry.name.startsWith(name + '.backup-'))));
  await Promise.all(cleanup.map((entry) => rm(join(parent, entry.name), { recursive: true, force: true })));
  if (cleanup.length > 0) {await syncDirectory(parent);}
}

export async function recoverCommittedPrometheusWalReplacement(
  directory: string,
  stageName: string,
): Promise<void> {
  const stagePrefix = basename(directory) + '.stage-';
  const stageId = stageName.startsWith(stagePrefix) ? stageName.slice(stagePrefix.length) : '';
  if (basename(stageName) !== stageName
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(stageId)) {
    throw new TypeError('The TSDB compaction journal contains an invalid WAL replacement stage');
  }
  const stage = join(dirname(directory), stageName);
  let stageExists = true;
  try {
    const stageStat = await stat(stage);
    if (!stageStat.isDirectory()) {throw new TypeError('The committed WAL replacement stage is not a directory');}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
    stageExists = false;
  }
  if (stageExists) {
    await replacePrometheusWalDirectory(directory, stage);
    return;
  }
  try {
    const destination = await stat(directory);
    if (!destination.isDirectory()) {throw new TypeError('The active WAL path is not a directory');}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('The committed WAL replacement stage and active WAL are both missing', { cause: error });
    }
    throw error;
  }
  await recoverPrometheusWalDirectory(directory);
}
