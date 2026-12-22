import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { appendRemoteWrite } from '../src/server/remote-write-append.js';
import { DuplicateSampleError, TimeSeriesDatabase } from '../src/tsdb/index.js';

function sample(name: string, timestamp: number, value: number) {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: name }]),
    timestamp, value,
  });
}

test.skipIf(process.platform !== 'linux')(
  'recovers a crashed writer across runtime identities', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-lock-crash-'));
    const child = spawn(process.execPath, [
      '--import', 'tsx', '--input-type=module', '-e',
      "import { TimeSeriesDatabase } from './src/tsdb/database.ts';" +
        'await TimeSeriesDatabase.open(' +
        '{ directory: process.env.TEST_DIRECTORY });' +
        "process.stdout.write('ready'); setInterval(() => {}, 1000);",
    ], { env: { ...process.env, TEST_DIRECTORY: directory } });
    const exit = once(child, 'exit');
    try {
      await Promise.race([
        once(child.stdout, 'data'),
        exit.then(() => {throw new Error('Writer exited before opening');}),
      ]);
      await expect(TimeSeriesDatabase.open({ directory })).rejects.toThrow();
      const marker = join(directory, 'LOCK');
      const owner = JSON.parse(await readFile(marker, 'utf8')) as object;
      await writeFile(marker, JSON.stringify({
        ...owner, host: 'previous-container', processIdentity: 'old-runtime',
      }));
      child.kill('SIGKILL');
      await exit;
      const database = await TimeSeriesDatabase.open({ directory });
      await database.close();
    } finally {
      child.kill('SIGKILL');
      await exit;
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000,
);

test('opens root blocks and rejects ambiguous block directories', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-root-blocks-'));
  const fixture = new URL('./fixtures/prometheus-3.17/block', import.meta.url);
  try {
    await cp(fixture, directory, { recursive: true });
    const database = await TimeSeriesDatabase.open({ directory });
    try {
      expect(database.selectRawRange([], {
        start: 1_700_000_000_000, end: 1_700_000_002_000,
      })).toHaveLength(2);
    } finally {
      await database.close();
    }
    await cp(fixture, join(directory, 'blocks'), { recursive: true });
    await expect(TimeSeriesDatabase.open({ directory }))
      .rejects.toThrow('blocks exist in both');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects conflicting block writes and keeps valid remote samples',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-partial-'));
    let database = await TimeSeriesDatabase.open({
      directory, outOfOrderTimeWindowMs: 10_000,
    });
    try {
      await database.append([sample('requests', 1_000, 1)]);
      await database.exportBlock();
      await expect(database.append([sample('requests', 1_000, 9)]))
        .rejects.toBeInstanceOf(DuplicateSampleError);
      const result = await appendRemoteWrite(database, [
        sample('requests', 1_000, 9), sample('requests', 2_000, 2),
        sample('other', 2_000, 3),
      ], [], []);
      expect(result).toMatchObject({
        floats: 2, histograms: 0, exemplars: 0,
        error: expect.any(DuplicateSampleError),
      });
      await database.close();
      database = await TimeSeriesDatabase.open({ directory });
      const values = database.selectRawRange([], { start: 0, end: 3_000 })
        .flatMap((series) => series.samples.map((entry) => entry.value));
      expect(values.sort()).toEqual([1, 2, 3]);
    } finally {
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
