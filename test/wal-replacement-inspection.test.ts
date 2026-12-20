import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { replacePrometheusWalDirectory } from '../src/tsdb/prometheus-wal.js';
import { WriteAheadLog } from '../src/tsdb/wal-writer.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

const directories: string[] = [];
const logs: WriteAheadLog[] = [];
const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const sample = (timestamp: number) =>
  createSample({ labels, timestamp, value: timestamp });

afterEach(async () => {
  vi.restoreAllMocks();
  const actual = await vi.importActual<typeof import('node:fs/promises')>(
    'node:fs/promises',
  );
  vi.mocked(stat).mockReset().mockImplementation(actual.stat);
  await Promise.all(logs.splice(0).map((log) => log.close()));
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

async function openLog() {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-wal-inspect-'));
  directories.push(directory);
  const path = join(directory, 'wal');
  const { wal } = await WriteAheadLog.open(path);
  logs.push(wal);
  await wal.append([sample(1)]);
  const stage = await wal.prepareReplacement([sample(2)]);
  const hook = wal as unknown as {
    replaceWalDirectory(stage: string): Promise<void>;
  };
  const actual = await vi.importActual<typeof import('node:fs/promises')>(
    'node:fs/promises',
  );
  return { wal, path, stage, hook, stat: actual.stat };
}

test('reports an unreadable stage and retains it for retry', async () => {
  const { wal, stage, hook, stat: actualStat } = await openLog();
  const replacementError = new Error('replacement failed');
  const inspectionError = Object.assign(new Error('stage unavailable'), {
    code: 'EACCES',
  });
  vi.spyOn(hook, 'replaceWalDirectory').mockRejectedValueOnce(replacementError);
  let inspected = false;
  vi.mocked(stat).mockImplementation(((...args: Parameters<typeof stat>) => {
    const [path] = args;
    if (path === stage && !inspected) {
      inspected = true;
      return Promise.reject(inspectionError);
    }
    return actualStat(...args);
  }) as typeof stat);
  await expect(wal.commitPreparedReplacement(stage, {
    preserveStageOnFailure: true,
  })).rejects.toMatchObject({ errors: [replacementError, inspectionError] });
  vi.mocked(stat).mockReset();
  vi.mocked(stat).mockImplementation(actualStat);
  expect((await wal.read()).samples).toEqual([sample(1)]);
  await wal.commitPreparedReplacement(stage);
  expect((await wal.read()).samples).toEqual([sample(2)]);
});

test('reports a destination inspection failure after a replacement',
  async () => {
    const { wal, path, stage, hook, stat: actualStat } = await openLog();
    const replacementError = new Error('cleanup failed');
    const inspectionError = Object.assign(
      new Error('destination unavailable'), { code: 'EACCES' },
    );
    let replaced = false;
    vi.spyOn(hook, 'replaceWalDirectory').mockImplementationOnce(
      async (source) => {
        await replacePrometheusWalDirectory(path, source);
        replaced = true;
        throw replacementError;
      },
    );
    vi.mocked(stat).mockImplementation(((...args: Parameters<typeof stat>) => {
      const [target] = args;
      if (target === path && replaced) {
        replaced = false;
        return Promise.reject(inspectionError);
      }
      return actualStat(...args);
    }) as typeof stat);
    await expect(wal.commitPreparedReplacement(stage))
      .rejects.toMatchObject({ errors: [replacementError, inspectionError] });
    vi.mocked(stat).mockReset();
    vi.mocked(stat).mockImplementation(actualStat);
    expect((await wal.read()).samples).toEqual([sample(2)]);
  });
