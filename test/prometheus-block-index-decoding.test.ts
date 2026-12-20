import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  BinaryWriter, crc32c,
} from '../src/tsdb/prometheus-block/binary-format.js';
import {
  chunkMetadataAt,
  chunksByIndexSeries,
  hasPrometheusBlockSeriesChunkAt,
} from '../src/tsdb/prometheus-block/index-cache.js';
import { decodeIndexSeriesBody } from
  '../src/tsdb/prometheus-block/index-reading.js';
import { createPublicIndexSeries, readIndexSeries, readIndexSeriesSync } from
  '../src/tsdb/prometheus-block/index-postings.js';
import type { BlockToc } from '../src/tsdb/prometheus-block/index-reading.js';

test('builds and uses checkpoints for long series indexes', () => {
  const writer = new BinaryWriter();
  writer.writeUvarint(1);
  writer.writeUvarint(0);
  writer.writeUvarint(1);
  writer.writeUvarint(257);
  for (let index = 0; index < 257; index += 1) {
    if (index === 0) {writer.writeVarint(-1_000);}
    else {writer.writeUvarint(2);}
    writer.writeUvarint(10);
    if (index === 0) {writer.writeUvarint(10);}
    else {writer.writeVarint(3);}
  }
  const decoded = decodeIndexSeriesBody(
    16, writer.toBuffer(), ['__name__', 'requests'],
  );
  expect(decoded.labels).toEqual([{ name: '__name__', value: 'requests' }]);
  expect(decoded.chunks.checkpoints?.maxTimes).toHaveLength(3);
  for (const index of [0, 127, 128, 255, 256]) {
    const minTime = -1_000 + index * 12;
    expect(chunkMetadataAt(decoded.chunks, index)).toEqual({
      minTime, maxTime: minTime + 10, ref: BigInt(10 + index * 3),
    });
  }
  const series = createPublicIndexSeries(decoded);
  expect(chunksByIndexSeries.get(series)).toBe(decoded.chunks);
  expect(hasPrometheusBlockSeriesChunkAt(series, 536)).toBe(true);
  expect(hasPrometheusBlockSeriesChunkAt(series, 547)).toBe(false);
  expect(hasPrometheusBlockSeriesChunkAt(series, 3_000)).toBe(false);
});

test('rejects incomplete and trailing index chunk metadata', () => {
  const decode = (bytes: number[]) =>
    decodeIndexSeriesBody(16, Buffer.from(bytes), []);
  expect(() => decode([0, 1])).toThrow('exceeds its record length');
  expect(() => decode([0, 0, 1])).toThrow('Unexpected bytes');
  expect(() => decode([0, 2, 0, 1, 1, 0, 1, 0]))
    .toThrow('not in increasing order');
});

test('reads aligned index records and rejects damaged lengths and padding', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-index-records-'),
  );
  const path = join(directory, 'index');
  const toc: BlockToc = {
    symbols: 5, series: 16, labelIndices: 48, labelIndicesTable: 48,
    postings: 48, postingsTable: 48, offset: 48,
  };
  const body = Buffer.from([0, 1, 0, 1, 1]);
  const record = Buffer.alloc(16);
  record[0] = body.length;
  body.copy(record, 1);
  record.writeUInt32BE(crc32c(body), body.length + 1);
  const bytes = Buffer.alloc(48);
  record.copy(bytes, 16);
  record.copy(bytes, 32);
  try {
    await writeFile(path, bytes);
    const refs = [...readIndexSeriesSync(path, toc, [])].map(({ ref }) => ref);
    expect(refs).toEqual([1, 2]);
    const file = await open(path, 'r');
    try {
      const selected = [];
      for await (const series of readIndexSeries(file, toc, [], 2)) {
        selected.push(series.ref);
      }
      expect(selected).toEqual([2]);
      for (const ref of [-1, 0, 3, Number.MAX_SAFE_INTEGER]) {
        const records = [];
        for await (const series of readIndexSeries(file, toc, [], ref)) {
          records.push(series);
        }
        expect(records).toEqual([]);
      }
    } finally {
      await file.close();
    }

    const badPadding = Buffer.from(bytes);
    badPadding[26] = 1;
    await writeFile(path, badPadding);
    expect(() => [...readIndexSeriesSync(path, toc, [])])
      .toThrow('Nonzero padding');

    const incomplete = Buffer.from(bytes);
    incomplete[16] = 0x80;
    await writeFile(path, incomplete);
    const truncatedToc = { ...toc, labelIndices: 17 };
    expect(() => [...readIndexSeriesSync(path, truncatedToc, [])])
      .toThrow('Unexpected end of index series record length');

    const overflowing = Buffer.from(bytes);
    overflowing.fill(0xff, 16, 26);
    await writeFile(path, overflowing);
    expect(() => [...readIndexSeriesSync(path, toc, [])])
      .toThrow('Unsigned varint exceeds 64 bits');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
