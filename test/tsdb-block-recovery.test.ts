import {
  access, mkdir, mkdtemp, readFile, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { writePrometheusBlock } from '../src/tsdb/prometheus-block.js';
import { recoverPendingCompactionWalReplacement } from
  '../src/tsdb/database/services/storage-journals.js';
import { WriteAheadLog } from '../src/tsdb/wal-writer.js';

const directories: string[] = [];

async function fixture() {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-block-recovery-'),
  );
  directories.push(directory);
  const blocks = join(directory, 'blocks');
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const series = [{ labels, samples: [
    createSample({ labels, timestamp: 1_000, value: 2 }),
  ] }];
  const timeRange = { minTime: 0, maxTime: 2_000 };
  const parent = await writePrometheusBlock(blocks, series, { timeRange });
  const child = await writePrometheusBlock(blocks, series, {
    timeRange, compactionLevel: 2,
    parents: [{
      ulid: parent.meta.ulid, minTime: 0, maxTime: 2_000,
    }],
    sources: parent.meta.compaction.sources,
  });
  return { directory, blocks, labels, parent, child };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

test.each([false, true])(
  'keeps verified parents after interrupted compaction, damaged output %s',
  async (damageOutput) => {
    const { directory, parent, child } = await fixture();
    if (damageOutput) {await rm(join(child.directory, 'index'));}
    const database = await TimeSeriesDatabase.open({ directory });
    try {
      expect(database.blockMetadata().map(({ ulid }) => ulid))
        .toEqual([parent.meta.ulid]);
      await expect(access(child.directory)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await database.close();
    }
  },
);

test('finishes a committed compaction and removes its journal', async () => {
  const { directory, blocks, parent, child } = await fixture();
  const journal = join(blocks, 'compaction-commit.json');
  await writeFile(journal, JSON.stringify({
    version: 1, outputs: [child.meta.ulid], parents: [parent.meta.ulid],
  }));
  const database = await TimeSeriesDatabase.open({ directory });
  try {
    expect(database.blockMetadata().map(({ ulid }) => ulid))
      .toEqual([child.meta.ulid]);
    await expect(access(parent.directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await database.close();
  }
});

test('preserves blocks when a commit journal cannot be verified', async () => {
  const { directory, blocks, parent, child } = await fixture();
  const journal = join(blocks, 'compaction-commit.json');
  const missing = '00000000000000000000000001';
  await writeFile(journal, JSON.stringify({
    version: 1, outputs: [missing], parents: [parent.meta.ulid],
  }));
  await expect(TimeSeriesDatabase.open({ directory }))
    .rejects.toThrow('Committed TSDB compaction output is missing');
  await writeFile(journal, JSON.stringify({
    version: 1, outputs: [child.meta.ulid], parents: [missing],
  }));
  await expect(TimeSeriesDatabase.open({ directory }))
    .rejects.toThrow('does not match its output block parents');
  await access(parent.directory);
  await access(child.directory);
});

test('reports unreadable blocks and cleans temporary metadata', async () => {
  const { directory, blocks, parent, child } = await fixture();
  await rm(child.directory, { recursive: true });
  await writeFile(join(parent.directory, 'meta.json.tmp-1'), 'temporary');
  const database = await TimeSeriesDatabase.open({ directory });
  await database.close();
  await expect(access(join(parent.directory, 'meta.json.tmp-1')))
    .rejects.toMatchObject({ code: 'ENOENT' });
  await mkdir(join(blocks, '00000000000000000000000001'));
  await mkdir(join(blocks, '00000000000000000000000002'));
  await expect(TimeSeriesDatabase.open({ directory }))
    .rejects.toThrow('Unable to read TSDB blocks');
});

test('removes blocks marked deletable when opening', async () => {
  const { directory, parent, child } = await fixture();
  await writeFile(join(child.directory, 'meta.json'), JSON.stringify({
    ...child.meta,
    compaction: { ...child.meta.compaction, deletable: true },
  }));
  const database = await TimeSeriesDatabase.open({ directory });
  try {
    expect(database.blockMetadata().map(({ ulid }) => ulid))
      .toEqual([parent.meta.ulid]);
    await expect(access(child.directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  } finally {
    await database.close();
  }
});

test('preserves blocks whose metadata identifies a different directory',
  async () => {
    const { directory, parent, child } = await fixture();
    await writeFile(join(child.directory, 'meta.json'), JSON.stringify({
      ...child.meta, ulid: '00000000000000000000000001',
    }));
    await expect(TimeSeriesDatabase.open({ directory })).rejects.toMatchObject({
      cause: expect.objectContaining({
        message: expect.stringContaining('does not match directory'),
      }),
    });
    await access(parent.directory);
    await access(child.directory);
  });

test('verifies a shared parent once before discarding interrupted outputs',
  async () => {
    const { directory, blocks, labels, parent, child } = await fixture();
    const otherChild = await writePrometheusBlock(blocks, [{
      labels, samples: [createSample({ labels, timestamp: 1_000, value: 2 })],
    }], {
      timeRange: { minTime: 0, maxTime: 2_000 }, compactionLevel: 2,
      parents: [{ ulid: parent.meta.ulid, minTime: 0, maxTime: 2_000 }],
      sources: parent.meta.compaction.sources,
    });
    const database = await TimeSeriesDatabase.open({ directory });
    try {
      expect(database.blockMetadata().map(({ ulid }) => ulid))
        .toEqual([parent.meta.ulid]);
      await expect(access(child.directory)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(access(otherChild.directory)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await database.close();
    }
  });

test('preserves interrupted outputs when a parent chunk cannot be read',
  async () => {
    const { directory, parent, child } = await fixture();
    await rm(join(parent.directory, 'chunks', '000001'));
    await expect(TimeSeriesDatabase.open({ directory }))
      .rejects.toThrow('overlapping compaction blocks');
    await access(parent.directory);
    await access(child.directory);
  });

test('verifies committed output parents before installing a staged WAL',
  async () => {
    const { directory, blocks, labels, parent, child } = await fixture();
    const walPath = join(directory, 'wal');
    const { wal } = await WriteAheadLog.open(walPath);
    const original = createSample({ labels, timestamp: 2_500, value: 3 });
    const replacement = createSample({ labels, timestamp: 3_000, value: 4 });
    await wal.append([original]);
    const stage = await wal.prepareReplacement([replacement]);
    await wal.close({ preservePreparedReplacements: true });
    const journal = join(blocks, 'compaction-commit.json');
    const missingParent = '00000000000000000000000001';
    const commit = {
      version: 3, outputs: [child.meta.ulid], parents: [missingParent],
      superseded: [missingParent], walReplacementStage: basename(stage),
    };
    await writeFile(journal, JSON.stringify(commit));
    await expect(recoverPendingCompactionWalReplacement(blocks, walPath))
      .rejects.toThrow('does not match its output block parents');
    await access(stage);
    await access(parent.directory);
    await writeFile(journal, JSON.stringify({
      ...commit, parents: [parent.meta.ulid], superseded: [parent.meta.ulid],
    }));
    const database = await TimeSeriesDatabase.open({ directory });
    try {
      expect(database.blockMetadata().map(({ ulid }) => ulid))
        .toEqual([child.meta.ulid]);
      const selected = database.selectRange(
        [{ name: '__name__', operator: '=', value: 'requests' }],
        { start: 0, end: 4_000 },
      );
      expect(selected[0]!.samples.map(({ timestamp }) => timestamp))
        .toEqual([1_000, 3_000]);
      await expect(access(stage)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(journal)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await database.close();
    }
  });
