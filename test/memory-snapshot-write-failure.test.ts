import { mkdtemp, readFile, rm, type FileHandle, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { MemorySnapshot } from '../src/tsdb/memory-snapshot.js';

const { openMock } = vi.hoisted(() => ({ openMock: vi.fn() }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: openMock };
});

const { writeMemorySnapshot } = await import('../src/tsdb/memory-snapshot.js');
const directories: string[] = [];

afterEach(async () => {
  openMock.mockReset();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

test('closes the snapshot handle and removes the temporary file after a write failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-memory-snapshot-write-'));
  directories.push(directory);
  const failure = new Error('disk write failed');
  const handle = {
    writeFile: vi.fn(async () => { throw failure; }),
    sync: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as FileHandle;
  openMock.mockImplementationOnce(async (path: string) => {
    await writeFile(path, 'temporary');
    return handle;
  });
  const snapshot: MemorySnapshot = {
    version: 1,
    generation: 'generation-1',
    segmentIndex: 0,
    offset: 0,
    segmentChecksum: '0'.repeat(64),
    nextSeriesRef: '1',
    series: [],
    samples: [],
    exemplars: [],
    metadata: [],
  };

  await expect(writeMemorySnapshot(join(directory, 'memory-snapshot.json'), snapshot)).rejects.toBe(failure);

  expect(handle.close).toHaveBeenCalledOnce();
  expect(handle.sync).not.toHaveBeenCalled();
  await expect(readFile(String(openMock.mock.calls[0]?.[0]), 'utf8'))
    .rejects.toMatchObject({ code: 'ENOENT' });
});
