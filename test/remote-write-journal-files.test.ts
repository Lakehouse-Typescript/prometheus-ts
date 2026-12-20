import {
  access, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  cleanInterruptedJournalCompactions, decodeRemoteWriteJournalBody,
  preserveRemoteWriteJournalRecovery, readJournalLines,
  validateEnqueueJournalEntry, validateRemoteWriteJournalBody,
} from '../src/remote/write-manager-utils.js';
import { MAX_REMOTE_WRITE_REQUEST_BYTES } from
  '../src/remote/write-v1-snappy.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-journal-files-'));
  directories.push(path);
  return path;
}

test('reads journal lines across chunks with byte offsets and partial tails',
  async () => {
    const path = join(await directory(), 'queue.jsonl');
    const first = 'é'.repeat(40_000);
    await writeFile(path, `${first}\n\nlast`);
    const lines = [];
    for await (const line of readJournalLines(path)) {lines.push(line);}
    expect(lines.map(({ offset, terminated, oversized }) =>
      [offset, terminated, oversized])).toEqual([
      [0, true, false], [80_001, true, false], [80_002, false, false],
    ]);
    expect(lines.map(({ bytes }) => bytes.toString()))
      .toEqual([first, '', 'last']);
  });

test('skips oversized journal lines and continues at the next record',
  async () => {
    const path = join(await directory(), 'queue.jsonl');
    const maximumLine = Math.ceil(MAX_REMOTE_WRITE_REQUEST_BYTES / 3) * 4
      + 4_096;
    const oversizedLength = maximumLine + 1;
    const file = await open(path, 'w');
    try {
      await file.truncate(oversizedLength);
      await file.write(Buffer.from('\nnext'), 0, 5, oversizedLength);
    } finally {
      await file.close();
    }
    const records = [];
    for await (const record of readJournalLines(path)) {records.push(record);}
    expect(records.map(({ offset, bytes, terminated, oversized }) =>
      [offset, bytes.toString(), terminated, oversized])).toEqual([
      [0, '', true, true], [oversizedLength + 1, 'next', false, false],
    ]);
  }, 120_000);

test('cleans only interrupted journal work and preserves recovery archives',
  async () => {
    const root = await directory();
    const path = join(root, 'queue.jsonl');
    await writeFile(path, 'original\n');
    await writeFile(`${path}.tmp-old`, 'temporary');
    await mkdir(join(root, '.repair-queue.jsonl-old'));
    await writeFile(join(root, 'unrelated.tmp'), 'keep');
    await cleanInterruptedJournalCompactions(path);
    expect((await readdir(root)).sort())
      .toEqual(['queue.jsonl', 'unrelated.tmp']);
    await cleanInterruptedJournalCompactions(path);
    const archive = await preserveRemoteWriteJournalRecovery(
      path, 9, 2, [{ offset: 4, reason: 'invalid' }], 1,
    );
    expect(await readFile(join(archive, 'queue.jsonl'), 'utf8'))
      .toBe('original\n');
    const manifest = JSON.parse(
      await readFile(join(archive, 'recovery.json'), 'utf8'),
    );
    expect(manifest).toMatchObject({
      sourceJournal: 'queue.jsonl', corruptionCount: 2,
      corruptionDetailsTruncated: true, recoveredRecordCount: 1,
    });
    await access(path);
  });

test('requires canonical base64 and valid journal record fields', () => {
  for (const body of ['AB==', 'AAB=', 'abc', '!!!!', 'a===']) {
    expect(() => validateRemoteWriteJournalBody(body)).toThrow('Invalid');
  }
  expect(decodeRemoteWriteJournalBody('AA==')).toEqual(Buffer.from([0]));
  const entry = {
    type: 'enqueue' as const, id: 'one', body: 'AA==',
    samples: 1, histograms: 0, exemplars: 0,
  };
  expect(validateEnqueueJournalEntry(entry)).toBe(0);
  for (const invalid of [
    { ...entry, samples: -1 }, { ...entry, shard: -1 },
    { ...entry, minTimestamp: 2, maxTimestamp: 1 },
    { ...entry, mode: 'invalid' as never },
    { ...entry, protobufMessage: 'invalid' as never },
  ]) {
    expect(() => validateEnqueueJournalEntry(invalid)).toThrow();
  }
});
