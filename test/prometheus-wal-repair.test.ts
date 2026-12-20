import {
  mkdir, mkdtemp, readFile, readdir, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  cleanupInterruptedWalRepairs,
  maybeRepairTail,
  recoverCommittedPrometheusWalReplacement,
  recoverPrometheusWalDirectory,
  replacePrometheusWalDirectory,
} from '../src/tsdb/prometheus-wal-repair.js';

const directories: string[] = [];
const stageId = '12345678-1234-1234-1234-123456789abc';

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-repair-'));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

test('preserves interrupted repair archives and their existing manifests', async () => {
  const root = await temporaryDirectory();
  const missing = join(root, 'missing');
  await cleanupInterruptedWalRepairs(missing);
  const first = join(root, '.repair-first');
  const second = join(root, '.repair-second');
  await mkdir(first);
  await mkdir(second);
  await writeFile(join(first, '00000001'), 'damaged');
  await writeFile(join(first, 'extra'), 'ignored');
  await writeFile(join(second, 'recovery.json'), '{"original":true}');
  await cleanupInterruptedWalRepairs(root);
  const archives = (await readdir(root))
    .filter((name) => name.startsWith('.corrupt-interrupted-'));
  expect(archives).toHaveLength(2);
  const manifests = await Promise.all(archives.map(async (name) =>
    JSON.parse(await readFile(join(root, name, 'recovery.json'), 'utf8'))));
  expect(manifests).toContainEqual({ original: true });
  expect(manifests).toContainEqual(expect.objectContaining({
    version: 1, archivedSegments: ['00000001'],
  }));
});

test('archives the damaged tail and later segments before truncation', async () => {
  const root = await temporaryDirectory();
  const segment = join(root, '00000001');
  const later = join(root, '00000002');
  await writeFile(segment, 'valid-damaged');
  await writeFile(later, 'later');
  await maybeRepairTail(undefined);
  await maybeRepairTail({
    path: segment, size: 5, segmentIndex: 1, reason: 'checksum mismatch',
  });
  expect(await readFile(segment, 'utf8')).toBe('valid');
  await expect(readFile(later)).rejects.toMatchObject({ code: 'ENOENT' });
  const archive = (await readdir(root))
    .find((name) => name.startsWith('.corrupt-'))!;
  expect(await readFile(join(root, archive, '00000001'), 'utf8'))
    .toBe('valid-damaged');
  expect(await readFile(join(root, archive, '00000002'), 'utf8'))
    .toBe('later');
  expect(JSON.parse(await readFile(
    join(root, archive, 'recovery.json'), 'utf8',
  ))).toMatchObject({
    segmentIndex: 1, validBytes: 5, reason: 'checksum mismatch',
    archivedSegments: ['00000001', '00000002'],
  });
});

test('promotes a committed stage and recovers an interrupted replacement', async () => {
  const root = await temporaryDirectory();
  const directory = join(root, 'wal');
  const stageName = 'wal.stage-' + stageId;
  await mkdir(directory);
  await writeFile(join(directory, 'data'), 'old');
  await mkdir(join(root, stageName));
  await writeFile(join(root, stageName, 'data'), 'new');
  await recoverCommittedPrometheusWalReplacement(directory, stageName);
  expect(await readFile(join(directory, 'data'), 'utf8')).toBe('new');
  await recoverCommittedPrometheusWalReplacement(directory, stageName);
  const backup = join(root, 'wal.backup-1');
  await mkdir(backup);
  await writeFile(join(backup, 'data'), 'backup');
  await rm(directory, { recursive: true });
  await recoverPrometheusWalDirectory(directory);
  expect(await readFile(join(directory, 'data'), 'utf8')).toBe('backup');
  expect(await readdir(root)).toEqual(['wal']);
});

test('rejects invalid committed stages and preserves the active WAL', async () => {
  const root = await temporaryDirectory();
  const directory = join(root, 'wal');
  const stageName = 'wal.stage-' + stageId;
  await expect(recoverCommittedPrometheusWalReplacement(directory, '../wal'))
    .rejects.toThrow('invalid WAL replacement stage');
  await expect(recoverCommittedPrometheusWalReplacement(directory, stageName))
    .rejects.toThrow('both missing');
  await writeFile(join(root, stageName), 'file');
  await expect(recoverCommittedPrometheusWalReplacement(directory, stageName))
    .rejects.toThrow('not a directory');
  await rm(join(root, stageName));
  await writeFile(directory, 'file');
  await expect(recoverCommittedPrometheusWalReplacement(directory, stageName))
    .rejects.toThrow('active WAL path is not a directory');
  await rm(directory);
  await mkdir(directory);
  await expect(replacePrometheusWalDirectory(
    directory, join(root, 'missing'),
  )).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(directory)).toEqual([]);
});
