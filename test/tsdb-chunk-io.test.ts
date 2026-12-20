import { closeSync } from 'node:fs';
import { mkdtemp, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  AsyncChunkSegmentReadCache, ChunkSegmentReadWindow, FileRangeReader,
  maxChunkReadWindowsPerRead, maxOpenChunkSegmentsPerRead,
  SyncChunkSegmentReadCache,
} from '../src/tsdb/prometheus-block/chunk-io.js';
import {
  chunkSegmentHeaderSize, chunksMagic,
} from '../src/tsdb/prometheus-block/index-cache.js';

const directories: string[] = [];

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-chunk-io-'));
  directories.push(path);
  await mkdir(join(path, 'chunks'));
  return path;
}

async function writeSegment(path: string, index: number, contents?: Buffer) {
  const header = Buffer.alloc(chunkSegmentHeaderSize);
  header.writeUInt32BE(chunksMagic);
  header[4] = 1;
  await writeFile(join(path, 'chunks', String(index + 1).padStart(6, '0')),
    contents ?? Buffer.concat([header, Buffer.from([1, 2, 3, 4])]));
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })));
});

test('reuses windows and evicts least recently used segment files', async () => {
  const path = await directory();
  for (let i = 0; i <= maxOpenChunkSegmentsPerRead; i += 1) {
    await writeSegment(path, i);
  }
  const asyncCache = new AsyncChunkSegmentReadCache(path, true);
  const syncCache = new SyncChunkSegmentReadCache(path);
  try {
    const first = await asyncCache.get(0);
    const syncFirst = syncCache.get(0);
    for (let i = 1; i <= maxOpenChunkSegmentsPerRead; i += 1) {
      const segment = await asyncCache.get(i);
      expect(segment.size).toBe(chunkSegmentHeaderSize + 4);
      syncCache.get(i);
    }
    expect(first.file.fd).toBe(-1);
    expect((await asyncCache.get(0)).file).not.toBe(first.file);
    expect(syncCache.get(0)).not.toBe(syncFirst);
    expect((await asyncCache.get(0)).readWindow).toBeDefined();
    expect(maxChunkReadWindowsPerRead)
      .toBeLessThan(maxOpenChunkSegmentsPerRead);
  } finally {
    await asyncCache.close();
    syncCache.close();
  }
});

test('rejects short and invalid chunk headers in both caches', async () => {
  const path = await directory();
  await writeSegment(path, 0, Buffer.alloc(2));
  await writeSegment(path, 1, Buffer.alloc(chunkSegmentHeaderSize));
  const asyncCache = new AsyncChunkSegmentReadCache(path);
  const syncCache = new SyncChunkSegmentReadCache(path);
  for (const index of [0, 1]) {
    await expect(asyncCache.get(index)).rejects.toThrow('Invalid Prometheus');
    expect(() => syncCache.get(index)).toThrow('Invalid Prometheus');
  }
  await asyncCache.close();
  syncCache.close();
});

test('closes every async segment and reports individual or multiple failures', async () => {
  const path = await directory();
  await writeSegment(path, 0);
  await writeSegment(path, 1);
  for (const count of [1, 2]) {
    const cache = new AsyncChunkSegmentReadCache(path);
    const failures: Error[] = [];
    for (let index = 0; index < count; index += 1) {
      const { file } = await cache.get(index);
      const close = file.close.bind(file);
      const failure = new Error(`close ${index}`);
      failures.push(failure);
      vi.spyOn(file, 'close').mockImplementationOnce(async () => {
        await close();
        throw failure;
      });
    }
    const closing = cache.close();
    if (count === 1) {await expect(closing).rejects.toBe(failures[0]);}
    else {await expect(closing).rejects.toMatchObject({ errors: failures });}
    await expect(cache.close()).resolves.toBeUndefined();
  }
});

test('reports already closed synchronous segment files together', async () => {
  const path = await directory();
  await writeSegment(path, 0);
  await writeSegment(path, 1);
  for (const count of [1, 2]) {
    const cache = new SyncChunkSegmentReadCache(path);
    const descriptors = Array.from(
      { length: count }, (_, index) => cache.get(index).fd,
    );
    for (const fd of descriptors) {closeSync(fd);}
    if (count === 1) {expect(() => cache.close()).toThrow();}
    else {expect(() => cache.close()).toThrow(AggregateError);}
    expect(() => cache.close()).not.toThrow();
  }
});

test('reads bounded windows and decodes signed varints', async () => {
  const path = await directory();
  const filename = join(path, 'data');
  const data = Buffer.from([3, 0, 0, 0, 7, ...Array(10).fill(255)]);
  await writeFile(filename, data);
  const file = await open(filename, 'r');
  try {
    const window = new ChunkSegmentReadWindow(Buffer.alloc(4));
    expect(await window.read(file, data.length, 0, 0)).toHaveLength(0);
    expect(await window.read(file, data.length, 0, 5))
      .toEqual(data.subarray(0, 5));
    await expect(window.read(file, data.length, -1, 1))
      .rejects.toThrow('exceeds');
    const reader = new FileRangeReader(file, 0, data.length, filename,
      Buffer.alloc(4));
    expect(await reader.readVarintBigInt()).toBe(-2n);
    expect(await reader.readBytes(0)).toHaveLength(0);
    reader.seek(4);
    expect(await reader.readByte()).toBe(7);
    await expect(reader.readUvarintBigInt()).rejects.toThrow('64 bits');
    expect(() => reader.seek(0)).toThrow(RangeError);
    await expect(reader.readBytes(data.length)).rejects.toThrow('end');
  } finally {
    await file.close();
  }
});
