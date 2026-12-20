import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  isWalStageName, readCompactionCommitJournalFile,
  readDeletionJournal, readPendingCompactionOutputsFile,
  recoverPendingCompactionWalReplacement, writeAtomicJsonFile,
  writeDeletionJournal,
} from '../src/tsdb/database/services/storage-journals.js';

const first = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const second = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const stage = 'wal.stage-12345678-1234-1234-1234-123456789abc';
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'prometheus-journals-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function writeJournal(name: string, value: unknown) {
  await writeFile(join(directory, name), JSON.stringify(value));
}

test('reads and validates pending compaction outputs', async () => {
  const name = 'compaction-pending-outputs.json';
  expect(await readPendingCompactionOutputsFile(directory)).toBeUndefined();
  await writeJournal(name, { version: 1, outputs: [first, second] });
  expect(await readPendingCompactionOutputsFile(directory))
    .toEqual({ version: 1, outputs: [first, second] });
  for (const [value, message] of [
    [null, 'must contain an object'],
    [[], 'must contain an object'],
    [{ version: 2, outputs: [first] }, 'invalid format'],
    [{ version: 1, outputs: [] }, 'invalid format'],
    [{ version: 1, outputs: ['bad'] }, 'invalid format'],
    [{ version: 1, outputs: [first, first] }, 'duplicate block ULIDs'],
  ] as const) {
    await writeJournal(name, value);
    await expect(readPendingCompactionOutputsFile(directory)).rejects
      .toThrow(message);
  }
});

test('validates compaction versions, block sets and WAL stages', async () => {
  const name = 'compaction-commit.json';
  expect(isWalStageName(stage)).toBe(true);
  expect(isWalStageName('../wal')).toBe(false);
  expect(await readCompactionCommitJournalFile(directory)).toBeUndefined();
  await recoverPendingCompactionWalReplacement(directory, directory);
  await writeJournal(name, { version: 1, outputs: [second], parents: [first] });
  expect(await readCompactionCommitJournalFile(directory)).toEqual({
    version: 1, outputs: [second], parents: [first], superseded: [first],
  });
  await writeJournal(name, {
    version: 3, outputs: [], parents: [], superseded: [],
    walReplacementStage: stage,
  });
  expect(await readCompactionCommitJournalFile(directory)).toMatchObject({
    version: 3, walReplacementStage: stage,
  });
  for (const [value, message] of [
    [null, 'must contain an object'],
    [{ version: 4 }, 'unsupported format'],
    [{ version: 1, outputs: ['bad'], parents: [] }, 'invalid outputs'],
    [{ version: 1, outputs: [first, first], parents: [] }, 'duplicate outputs'],
    [{ version: 1, outputs: [], parents: [] }, 'invalid block set'],
    [{ version: 2, outputs: [], parents: [], superseded: [] },
      'invalid block set'],
    [{ version: 3, outputs: [], parents: [], superseded: [] },
      'invalid block set'],
    [{ version: 3, outputs: [], parents: [], superseded: [],
      walReplacementStage: '../wal' }, 'invalid WAL replacement stage'],
    [{ version: 2, outputs: [first], parents: [first],
      superseded: [first] }, 'invalid block set'],
    [{ version: 2, outputs: [second], parents: [first],
      superseded: [second] }, 'invalid block set'],
  ] as const) {
    await writeJournal(name, value);
    await expect(readCompactionCommitJournalFile(directory)).rejects
      .toThrow(message);
  }
});

test('validates deletion records and persists their removal', async () => {
  const name = 'deletions.json';
  const deletion = { start: 10, end: 20, matchers: [[
    { name: 'job', value: 'api', operator: '=' as const },
  ]] };
  expect(await readDeletionJournal(directory)).toEqual([]);
  await writeDeletionJournal(directory, [deletion]);
  expect(await readDeletionJournal(directory)).toEqual([deletion]);
  await writeDeletionJournal(directory, []);
  expect(await readDeletionJournal(directory)).toEqual([]);
  for (const [value, message] of [
    [[], 'must contain an object'],
    [{ version: 2, deletions: [] }, 'unsupported format'],
    [{ version: 1, deletions: [null] }, 'invalid deletion'],
    [{ version: 1, deletions: [{ ...deletion, start: 30 }] }, 'invalid range'],
    [{ version: 1, deletions: [{ ...deletion, matchers: [[]] }] },
      'empty matcher set'],
    [{ version: 1, deletions: [{ ...deletion, matchers: [[null]] }] },
      'invalid label matcher'],
    [{ version: 1, deletions: [{ ...deletion, matchers: [[
      { name: 'job', value: 'api', operator: 'bad' },
    ]] }] }, 'invalid label matcher'],
  ] as const) {
    await writeJournal(name, value);
    await expect(readDeletionJournal(directory)).rejects.toThrow(message);
  }
});

test('cleans temporary files after serialization and rename failures', async () => {
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  await expect(writeAtomicJsonFile(directory, 'state.json', cyclic)).rejects
    .toThrow();
  await mkdir(join(directory, 'target'));
  await expect(writeAtomicJsonFile(directory, 'target', { value: 1 })).rejects
    .toThrow();
  expect(await readdir(directory)).toEqual(['target']);
});

test('propagates file errors while reading journals', async () => {
  for (const [name, read] of [
    ['compaction-pending-outputs.json', readPendingCompactionOutputsFile],
    ['compaction-commit.json', readCompactionCommitJournalFile],
    ['deletions.json', readDeletionJournal],
  ] as const) {
    await mkdir(join(directory, name));
    await expect(read(directory)).rejects.toMatchObject({ code: 'EISDIR' });
  }
});
