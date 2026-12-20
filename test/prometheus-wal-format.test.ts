import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, test } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { createNativeHistogramSample, CUSTOM_BUCKET_SCHEMA } from '../src/model/histogram.js';
import { labelsFingerprint, normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata, createStoredMetricMetadata } from '../src/model/metadata.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { readMemorySnapshot, type MemorySnapshot } from '../src/tsdb/memory-snapshot.js';
import { WalReplayStatus } from '../src/tsdb/wal-replay-status.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { readNativeWal } from '../src/tsdb/prometheus-wal-replay.js';
import {
  PrometheusWriteAheadLog,
  recoverPrometheusWalDirectory,
  readPrometheusWriteAheadLog,
  replacePrometheusWalDirectory,
  writePrometheusWriteAheadLog,
} from '../src/tsdb/prometheus-wal.js';
import { WriteAheadLog } from '../src/tsdb/wal.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-wal-format-'));
  directories.push(path);
  return path;
}

function sample(metric: string, timestamp: number, value: number, labels: Readonly<Record<string, string>> = {}) {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: metric }, ...Object.entries(labels).map(([name, value]) => ({ name, value }))]),
    timestamp,
    value,
  });
}

function histogramSample(
  metric: string,
  timestamp: number,
  representation: 'integer' | 'float',
  schema = 0,
  startTimestamp?: number,
  stale = false,
  counterResetHint?: 'unknown' | 'reset' | 'no-reset' | 'gauge',
) {
  const custom = schema === CUSTOM_BUCKET_SCHEMA;
  const positiveSpans = custom ? [{ offset: 0, length: 3 }] : [];
  const integerCount = histogramCount(stale, custom, 0n, 3n, 1n);
  const integerDeltas = stale || !custom ? [] : [1n, 0n, 0n];
  const floatCount = histogramCount(stale, custom, 0, 3, 1);
  const floatCounts = stale || !custom ? [] : [1, 1, 1];
  const histogram = representation === 'integer'
    ? {
        representation,
        schema,
        count: integerCount,
        sum: stale ? Number.NaN : 2,
        zeroCount: stale || custom ? 0n : 1n,
        zeroThreshold: 0,
        positiveSpans: stale ? [] : positiveSpans,
        negativeSpans: [],
        positiveDeltas: integerDeltas,
        negativeDeltas: [],
        customValues: custom ? [0.5, 1] : [],
        counterResetHint: counterResetHint ?? (stale ? 'unknown' as const : 'gauge' as const),
      }
    : {
        representation,
        schema,
        count: floatCount,
        sum: stale ? Number.NaN : 2,
        zeroCount: stale || custom ? 0 : 1,
        zeroThreshold: 0,
        positiveSpans: stale ? [] : positiveSpans,
        negativeSpans: [],
        positiveCounts: floatCounts,
        negativeCounts: [],
        customValues: custom ? [0.5, 1] : [],
        counterResetHint: counterResetHint ?? 'no-reset' as const,
      };
  return createNativeHistogramSample({
    labels: normalizeLabels([{ name: '__name__', value: metric }]),
    timestamp,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    ...(stale ? { stale: true as const } : {}),
    histogram,
  });
}

function histogramCount<T>(stale: boolean, custom: boolean, staleValue: T, customValue: T, regularValue: T): T {
  if (stale) {return staleValue;}
  if (custom) {return customValue;}
  return regularValue;
}

function uvarint(value: number | bigint): Buffer {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) {byte |= 0x80;}
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function signedVarint(value: number): Buffer {
  const signed = BigInt(value);
  return uvarint(Number(BigInt.asUintN(64, (signed << 1n) ^ (signed >> 63n))));
}

function bigEndian64(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}

function bigEndianInt64(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(BigInt(value));
  return bytes;
}

function walSeriesRecord(ref: number, labels: readonly { name: string; value: string }[]): Buffer {
  return Buffer.concat([
    Buffer.from([1]),
    bigEndian64(ref),
    uvarint(labels.length),
    ...labels.flatMap((label) => {
      const name = Buffer.from(label.name, 'utf8');
      const value = Buffer.from(label.value, 'utf8');
      return [uvarint(name.length), name, uvarint(value.length), value];
    }),
  ]);
}

function emptyIntegerHistogramV2Record(ref: number, timestamp: number, startTimestamp: number): Buffer {
  return Buffer.concat([
    Buffer.from([12]), signedVarint(ref), signedVarint(timestamp), signedVarint(startTimestamp),
    Buffer.from([0]), signedVarint(0), Buffer.alloc(8), uvarint(0), uvarint(0), Buffer.alloc(8),
    uvarint(0), uvarint(0), uvarint(0), uvarint(0),
  ]);
}

function snappyLiteral(input: Buffer): Buffer {
  const length = input.length - 1;
  if (length < 60) {return Buffer.concat([uvarint(input.length), Buffer.from([length << 2]), input]);}
  let remaining = length;
  const lengthBytes: number[] = [];
  while (remaining > 0) {
    lengthBytes.push(remaining & 0xff);
    remaining >>>= 8;
  }
  return Buffer.concat([
    uvarint(input.length),
    Buffer.from([(59 + lengthBytes.length) << 2, ...lengthBytes]),
    input,
  ]);
}

function snappyWithCopies(input: Buffer): Buffer {
  const chunks: Buffer[] = [uvarint(input.length)];
  const previous = new Map<number, number>();
  let cursor = 0;
  let literalStart = 0;
  const addLiteral = (start: number, end: number): void => {
    const length = end - start;
    if (length === 0) {return;}
    if (length < 61) {chunks.push(Buffer.from([(length - 1) << 2]), input.subarray(start, end));}
    else {
      let remaining = length - 1;
      const lengthBytes: number[] = [];
      while (remaining > 0) {
        lengthBytes.push(remaining & 0xff);
        remaining >>>= 8;
      }
      chunks.push(Buffer.from([(59 + lengthBytes.length) << 2, ...lengthBytes]), input.subarray(start, end));
    }
  };
  const addCopy = (offset: number, length: number): void => {
    while (length > 0) {
      const copyLength = Math.min(length, offset <= 2_047 ? 11 : 64);
      if (offset <= 2_047 && copyLength >= 4 && copyLength <= 11) {
        chunks.push(Buffer.from([1 | ((copyLength - 4) << 2) | ((offset >>> 8) << 5), offset & 0xff]));
      } else {
        chunks.push(Buffer.from([
          ((copyLength - 1) << 2) | (offset <= 65_535 ? 2 : 3),
          offset & 0xff,
          (offset >>> 8) & 0xff,
          ...(offset > 65_535 ? [(offset >>> 16) & 0xff, (offset >>> 24) & 0xff] : []),
        ]));
      }
      length -= copyLength;
    }
  };

  while (cursor + 4 <= input.length) {
    const key = input.readUInt32LE(cursor);
    const prior = previous.get(key);
    previous.set(key, cursor);
    let matchLength = 0;
    if (prior !== undefined && cursor - prior <= 0xffff_ffff) {
      while (cursor + matchLength < input.length && input[prior + (matchLength % (cursor - prior))] === input[cursor + matchLength]) {
        matchLength += 1;
      }
    }
    if (prior === undefined || matchLength < 4) {
      cursor += 1;
      continue;
    }
    addLiteral(literalStart, cursor);
    const offset = cursor - prior;
    addCopy(offset, matchLength);
    for (let index = 1; index < matchLength && cursor + index + 4 <= input.length; index += 1) {
      previous.set(input.readUInt32LE(cursor + index), cursor + index);
    }
    cursor += matchLength;
    literalStart = cursor;
  }
  addLiteral(literalStart, input.length);
  return Buffer.concat(chunks);
}

async function replaceFirstRecordWithSnappy(directory: string, compressed: Buffer): Promise<void> {
  await writePrometheusWriteAheadLog(directory, [sample('snappy_invalid', 1, 1)]);
  const segmentName = (await readdir(directory)).find((name) => /^\d{6,}$/u.test(name));
  if (!segmentName) {throw new Error('WAL segment was not written');}
  const segmentPath = join(directory, segmentName);
  const bytes = await readFile(segmentPath);
  if (firstWalRecord(bytes).length === 0) {throw new Error('WAL first record was not written');}
  await writeFile(segmentPath, frameWalRecord(compressed, 0x08));
}

function firstWalRecord(bytes: Buffer): Buffer {
  let offset = 0;
  const parts: Buffer[] = [];
  let length = 0;
  while (offset < bytes.length) {
    const pageEnd = Math.min((Math.floor(offset / (32 * 1024)) + 1) * (32 * 1024), bytes.length);
    if (pageEnd - offset < 7 || bytes[offset] === 0) {
      offset = pageEnd;
      continue;
    }
    const type = (bytes[offset] ?? 0) & 0x07;
    const fragmentLength = bytes.readUInt16BE(offset + 1);
    parts.push(bytes.subarray(offset + 7, offset + 7 + fragmentLength));
    length += fragmentLength;
    offset += 7 + fragmentLength;
    if (type === 1 || type === 4) {return Buffer.concat(parts, length);}
  }
  throw new Error('WAL first record is incomplete');
}

function frameWalRecord(record: Buffer, compression: number): Buffer {
  const frames: Buffer[] = [];
  let offset = 0;
  let pageUsed = 0;
  let first = true;
  while (offset < record.length) {
    if (32 * 1024 - pageUsed <= 7) {
      frames.push(Buffer.alloc(32 * 1024 - pageUsed));
      pageUsed = 0;
    }
    const available = 32 * 1024 - pageUsed;
    const payloadLength = Math.min(record.length - offset, available - 7);
    const last = offset + payloadLength === record.length;
    const frame = Buffer.alloc(7 + payloadLength);
    let fragmentType = first ? 2 : 3;
    if (last) {fragmentType = first ? 1 : 4;}
    frame[0] = fragmentType | compression;
    frame.writeUInt16BE(payloadLength, 1);
    frame.writeUInt32BE(crc32c(record.subarray(offset, offset + payloadLength)), 3);
    record.copy(frame, 7, offset, offset + payloadLength);
    frames.push(frame);
    offset += payloadLength;
    pageUsed += frame.length;
    if (pageUsed === 32 * 1024) {pageUsed = 0;}
    first = false;
  }
  return Buffer.concat(frames);
}

function walFragment(type: number, payload: Buffer): Buffer {
  const frame = Buffer.alloc(7 + payload.length);
  frame[0] = type;
  frame.writeUInt16BE(payload.length, 1);
  frame.writeUInt32BE(crc32c(payload), 3);
  payload.copy(frame, 7);
  return frame;
}

function snappyCopyKinds(input: Buffer): number[] {
  let offset = 0;
  let expectedLength = 0;
  let shift = 0;
  while (true) {
    const byte = input[offset++];
    if (byte === undefined) {throw new Error('Snappy stream is missing its length');}
    expectedLength |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {break;}
    shift += 7;
  }
  const kinds: number[] = [];
  let outputLength = 0;
  while (offset < input.length && outputLength < expectedLength) {
    const tag = input[offset++];
    if (tag === undefined) {break;}
    const kind = tag & 0x03;
    if (kind === 0) {
      let length = tag >>> 2;
      if (length < 60) {length += 1;}
      else {
        const byteCount = length - 59;
        length = 0;
        for (let index = 0; index < byteCount; index += 1) {length += (input[offset + index] ?? 0) * (2 ** (8 * index));}
        offset += byteCount;
        length += 1;
      }
      offset += length;
      outputLength += length;
      continue;
    }
    kinds.push(kind);
    const length = kind === 1 ? 4 + ((tag >>> 2) & 0x07) : 1 + (tag >>> 2);
    if (kind === 1) {offset += 1;}
    else if (kind === 2) {offset += 2;}
    else {offset += 4;}
    outputLength += length;
  }
  return kinds;
}

function deterministicFiller(length: number): string {
  let value = 0x5eed;
  let output = '';
  for (let index = 0; index < length; index += 1) {
    value = (value * 16_807) % 2_147_483_647;
    output += String.fromCharCode(33 + (value % 90));
  }
  return output;
}

function crc32c(input: Buffer): number {
  let value = 0xffffffff;
  for (const byte of input) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {value = (value >>> 1) ^ ((value & 1) ? 0x82f63b78 : 0);}
  }
  return (value ^ 0xffffffff) >>> 0;
}

describe('Prometheus WAL framing', () => {
  test('ignores empty WAL record variants, unknown types, and unresolved series references', async () => {
    const directory = await temporaryDirectory();
    const emptyRecords = [2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13].map((type) => Buffer.from([type]));
    const floatWithoutSeries = Buffer.concat([
      Buffer.from([2]), bigEndian64(1), bigEndianInt64(100), signedVarint(0), signedVarint(0), bigEndian64(1),
    ]);
    const floatV2WithoutSeries = Buffer.concat([
      Buffer.from([11]), uvarint(1), signedVarint(100), signedVarint(0), bigEndian64(1),
    ]);
    const exemplarWithoutSeries = Buffer.concat([
      Buffer.from([4]), bigEndian64(1), bigEndianInt64(100), signedVarint(0), signedVarint(0), bigEndian64(1), uvarint(0),
    ]);
    const metadataWithoutSeries = Buffer.concat([
      Buffer.from([6]), uvarint(1), Buffer.from([0]), uvarint(2),
      uvarint(4), Buffer.from('HELP'), uvarint(1), Buffer.from('h'),
      uvarint(4), Buffer.from('UNIT'), uvarint(1), Buffer.from('s'),
    ]);
    const histogramWithoutSeries = emptyIntegerHistogramV2Record(1, 100, 0);
    const records = [
      ...emptyRecords,
      Buffer.from([5, 0xff]),
      floatWithoutSeries,
      floatV2WithoutSeries,
      histogramWithoutSeries,
      exemplarWithoutSeries,
      metadataWithoutSeries,
    ];
    await writeFile(join(directory, '000000'), Buffer.concat(records.map((record) => frameWalRecord(record, 0))));
    await expect(readPrometheusWriteAheadLog(directory)).resolves.toMatchObject({ replay: [], replayExemplars: [], replayMetadata: [] });
  });

  test('keeps the next series reference above older replayed references', async () => {
    const directory = await temporaryDirectory();
    const records = [
      walSeriesRecord(2, [{ name: '__name__', value: 'series_two' }]),
      walSeriesRecord(1, [{ name: '__name__', value: 'series_one' }]),
    ];
    await writeFile(join(directory, '000000'), Buffer.concat(records.map((record) => frameWalRecord(record, 0))));
    expect((await readPrometheusWriteAheadLog(directory)).replay).toEqual([]);
  });

  test('replays Snappy-compressed records and records spanning pages', async () => {
    const compressedDirectory = await temporaryDirectory();
    const originalSample = sample('compressed_metric', 123, 4, { source: 'snappy' });
    await writePrometheusWriteAheadLog(compressedDirectory, [originalSample]);
    const segmentName = (await readdir(compressedDirectory)).find((name) => /^\d{6,}$/u.test(name));
    if (!segmentName) {throw new Error('WAL segment was not written');}
    const segmentPath = join(compressedDirectory, segmentName);
    const bytes = await readFile(segmentPath);
    const firstLength = bytes.readUInt16BE(1);
    const firstRecord = bytes.subarray(7, 7 + firstLength);
    const compressed = snappyWithCopies(firstRecord);
    const frame = Buffer.alloc(7 + compressed.length);
    frame[0] = (bytes[0] ?? 0) | 0x08;
    frame.writeUInt16BE(compressed.length, 1);
    frame.writeUInt32BE(crc32c(compressed), 3);
    compressed.copy(frame, 7);
    await writeFile(segmentPath, Buffer.concat([frame, bytes.subarray(7 + firstLength)]));
    expect((await readPrometheusWriteAheadLog(compressedDirectory)).replay).toContainEqual(originalSample);

    const invalidSnappyRecords = [
      [uvarint(1), Buffer.from([1])],
      [uvarint(4), Buffer.from([1])],
      [uvarint(4), Buffer.from([2])],
      [uvarint(4), Buffer.from([3])],
      [uvarint(1), Buffer.from([4, 0])],
      [uvarint(1), Buffer.from([0, 65, 66])],
      [uvarint(1_073_741_825), Buffer.alloc(0)],
    ].map((chunks) => Buffer.concat(chunks));
    for (const invalid of invalidSnappyRecords) {
      const invalidDirectory = await temporaryDirectory();
      await replaceFirstRecordWithSnappy(invalidDirectory, invalid);
      await expect(readPrometheusWriteAheadLog(invalidDirectory)).rejects.toThrow();
    }

    const fragmentedDirectory = await temporaryDirectory();
    const longLabelSample = sample('fragmented_metric', 456, 8, { description: 'x'.repeat(40_000) });
    const opened = await WriteAheadLog.open(fragmentedDirectory);
    await opened.wal.append([longLabelSample]);
    await opened.wal.close();
    const replayed = await readPrometheusWriteAheadLog(fragmentedDirectory);
    expect(replayed.replay).toHaveLength(1);
    expect(replayed.replay[0]?.labels).toContainEqual({ name: 'description', value: 'x'.repeat(40_000) });
  });

  test('decodes every Snappy copy width and extended literal lengths', async () => {
    const repeatedMarker = '}|~{';
    const cases = [
      { name: 'short copies', value: 'x'.repeat(160), copyKind: 1 },
      { name: 'two-byte offsets', value: repeatedMarker + deterministicFiller(3_000) + repeatedMarker, copyKind: 2 },
      { name: 'four-byte offsets', value: repeatedMarker + deterministicFiller(70_000) + repeatedMarker, copyKind: 3 },
    ];

    for (const entry of cases) {
      const directory = await temporaryDirectory();
      await writePrometheusWriteAheadLog(directory, [sample('snappy_valid', 1, 1, { description: entry.value })]);
      const segmentName = (await readdir(directory)).find((name) => /^\d{6,}$/u.test(name));
      if (!segmentName) {throw new Error('WAL segment was not written');}
      const segmentPath = join(directory, segmentName);
      const bytes = await readFile(segmentPath);
      const rawRecord = firstWalRecord(bytes);
      const compressed = snappyWithCopies(rawRecord);
      expect(snappyCopyKinds(compressed), entry.name).toContain(entry.copyKind);
      await writeFile(segmentPath, frameWalRecord(compressed, 0x08));
      expect((await readPrometheusWriteAheadLog(directory)).replay).toEqual([]);
    }

    const literalDirectory = await temporaryDirectory();
    await writePrometheusWriteAheadLog(literalDirectory, [sample('snappy_literal', 1, 1, { description: 'extended '.repeat(100) })]);
    const literalSegment = (await readdir(literalDirectory)).find((name) => /^\d{6,}$/u.test(name));
    if (!literalSegment) {throw new Error('WAL segment was not written');}
    const literalPath = join(literalDirectory, literalSegment);
    const literalBytes = await readFile(literalPath);
    const compressedLiteral = snappyLiteral(firstWalRecord(literalBytes));
    await writeFile(literalPath, frameWalRecord(compressedLiteral, 0x08));
    expect((await readPrometheusWriteAheadLog(literalDirectory)).replay).toEqual([]);
  });

  test('decodes Zstandard-compressed WAL records', async () => {
    const directory = await temporaryDirectory();
    await writePrometheusWriteAheadLog(directory, [sample('zstd_valid', 1, 1)]);
    const segmentName = (await readdir(directory)).find((name) => /^\d{6,}$/u.test(name));
    if (!segmentName) {throw new Error('WAL segment was not written');}
    const segmentPath = join(directory, segmentName);
    const bytes = await readFile(segmentPath);
    const compressed = zstdCompressSync(firstWalRecord(bytes));
    await writeFile(segmentPath, frameWalRecord(compressed, 0x10));

    await expect(readPrometheusWriteAheadLog(directory)).resolves.toMatchObject({ replay: [] });
  });

  test('round trips legacy and start-timestamp sample records across histogram representations', async () => {
    const directory = await temporaryDirectory();
    const samples = [
      sample('float_v1', 100, 1),
      createSample({ labels: normalizeLabels([{ name: '__name__', value: 'float_v2' }]), timestamp: 200, startTimestamp: 150, value: 2 }),
      createSample({ labels: normalizeLabels([{ name: '__name__', value: 'float_v2' }]), timestamp: 300, startTimestamp: 150, value: 3 }),
      createSample({ labels: normalizeLabels([{ name: '__name__', value: 'float_v2' }]), timestamp: 400, startTimestamp: 175, value: 4 }),
      histogramSample('integer_v1', 500, 'integer'),
      histogramSample('float_histogram_v1', 600, 'float'),
      histogramSample('custom_integer_v1', 700, 'integer', CUSTOM_BUCKET_SCHEMA),
      histogramSample('custom_float_v1', 800, 'float', CUSTOM_BUCKET_SCHEMA),
      histogramSample('integer_v2', 900, 'integer', 0, 800),
      histogramSample('integer_v2', 1_000, 'integer', 0, 800),
      histogramSample('integer_v2', 1_100, 'integer', 0, 950),
      histogramSample('float_histogram_v2', 1_200, 'float', 0, 1_000),
      histogramSample('float_histogram_v2', 1_300, 'float', 0, 1_000),
      histogramSample('stale_histogram', 1_400, 'integer', 0, undefined, true),
      histogramSample('stale_histogram_v2', 1_450, 'integer', 0, 1_400, true),
      histogramSample('reset_histogram', 1_500, 'integer', 0, undefined, false, 'reset'),
      histogramSample('high_schema_integer', 1_550, 'integer', 9),
      histogramSample('high_schema_float', 1_575, 'float', 9),
      createSample({ labels: normalizeLabels([{ name: '__name__', value: 'stale_float' }]), timestamp: 1_590, value: Number.NaN, stale: true }),
      createNativeHistogramSample({
        labels: normalizeLabels([{ name: '__name__', value: 'negative_integer_histogram' }]),
        timestamp: 1_600,
        histogram: {
          representation: 'integer', schema: 0, count: 1n, sum: -1, zeroCount: 0n, zeroThreshold: 0,
          positiveSpans: [], negativeSpans: [{ offset: 0, length: 1 }],
          positiveDeltas: [], negativeDeltas: [1n], customValues: [], counterResetHint: 'unknown',
        },
      }),
      createNativeHistogramSample({
        labels: normalizeLabels([{ name: '__name__', value: 'negative_float_histogram' }]),
        timestamp: 1_700,
        histogram: {
          representation: 'float', schema: 0, count: 1, sum: -1, zeroCount: 0, zeroThreshold: 0,
          positiveSpans: [], negativeSpans: [{ offset: 0, length: 1 }],
          positiveCounts: [], negativeCounts: [1], customValues: [], counterResetHint: 'unknown',
        },
      }),
    ];

    await writePrometheusWriteAheadLog(directory, samples);
    const replay = await readPrometheusWriteAheadLog(directory);

    expect(replay.replay).toHaveLength(samples.length);
    expect(replay.replay.filter((entry) => entry.labels[0]?.value === 'float_v2').map((entry) => entry.startTimestamp))
      .toEqual([150, 150, 175]);
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'integer_v2'))
      .toMatchObject({ startTimestamp: 800, histogram: { representation: 'integer', counterResetHint: 'gauge' } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'float_histogram_v2'))
      .toMatchObject({ startTimestamp: 1_000, histogram: { representation: 'float', counterResetHint: 'no-reset' } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'custom_integer_v1'))
      .toMatchObject({ histogram: { schema: CUSTOM_BUCKET_SCHEMA, customValues: [0.5, 1] } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'custom_float_v1'))
      .toMatchObject({ histogram: { representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, customValues: [0.5, 1] } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'stale_histogram'))
      .toMatchObject({ stale: true, histogram: { counterResetHint: 'unknown' } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'stale_histogram_v2'))
      .toMatchObject({ stale: true, startTimestamp: 1_400 });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'high_schema_integer'))
      .toMatchObject({ histogram: { schema: 8 } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'high_schema_float'))
      .toMatchObject({ histogram: { schema: 8 } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'stale_float'))
      .toMatchObject({ stale: true });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'reset_histogram'))
      .toMatchObject({ histogram: { counterResetHint: 'reset' } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'negative_integer_histogram'))
      .toMatchObject({ histogram: { negativeDeltas: [1n] } });
    expect(replay.replay.find((entry) => entry.labels[0]?.value === 'negative_float_histogram'))
      .toMatchObject({ histogram: { negativeCounts: [1] } });
  });

  test('resumes replay from a checksummed in-memory snapshot', async () => {
    const directory = await temporaryDirectory();
    const snapshotPath = join(directory, 'memory-snapshot.json');
    const first = sample('snapshot_first', 100, 1);
    const second = sample('snapshot_second', 200, 2);
    const snapshotExemplar = createExemplar({
      seriesLabels: first.labels,
      labels: normalizeLabels([{ name: 'trace_id', value: 'snapshot-trace' }]),
      timestamp: 125,
      value: 1,
    });
    const metadata = createStoredMetricMetadata({
      metadata: createMetricMetadata({ metricFamilyName: 'snapshot_first', type: 'counter', help: 'first', unit: 'items' }),
      source: 'scrape',
    });
    const opened = await PrometheusWriteAheadLog.open(directory);
    await opened.wal.append([first], [], [metadata]);
    await opened.wal.createMemorySnapshot(snapshotPath, { samples: [first], exemplars: [snapshotExemplar], metadata: [metadata] });
    const snapshot = await readMemorySnapshot(snapshotPath);
    expect(snapshot).toBeDefined();
    await opened.wal.append([second]);
    await opened.wal.close();

    const resumed = await PrometheusWriteAheadLog.open(directory, undefined, snapshot);
    expect(resumed.replay.replay).toEqual([first, second]);
    expect(resumed.replay.replayExemplars).toEqual([snapshotExemplar]);
    expect(resumed.replay.replayMetadata).toEqual([metadata]);
    await resumed.wal.close();

    const fallback = await PrometheusWriteAheadLog.open(directory, undefined, { ...snapshot!, generation: 'stale-generation' });
    expect(fallback.replay.replay).toEqual([first, second]);
    expect(fallback.replay.replayMetadata).toEqual([metadata]);
    await fallback.wal.close();

    const sampleWithoutSeries = { ...snapshot!, samples: [sample('snapshot_orphan', 300, 3)] } as MemorySnapshot;
    const sampleFallback = await PrometheusWriteAheadLog.open(directory, undefined, sampleWithoutSeries);
    expect(sampleFallback.replay.replay).toEqual([first, second]);
    await sampleFallback.wal.close();

    const orphanExemplar = createExemplar({
      seriesLabels: normalizeLabels([{ name: '__name__', value: 'snapshot_orphan' }]),
      labels: normalizeLabels([{ name: 'trace_id', value: 'trace' }]),
      timestamp: 300,
      value: 3,
    });
    const exemplarWithoutSeries = { ...snapshot!, samples: [], exemplars: [orphanExemplar] } as MemorySnapshot;
    const exemplarFallback = await PrometheusWriteAheadLog.open(directory, undefined, exemplarWithoutSeries);
    expect(exemplarFallback.replay.replay).toEqual([first, second]);
    await exemplarFallback.wal.close();

    for (const invalidPosition of [
      { ...snapshot!, segmentIndex: snapshot!.segmentIndex + 100 },
      { ...snapshot!, offset: Number.MAX_SAFE_INTEGER },
      { ...snapshot!, offset: snapshot!.offset + 1 },
      { ...snapshot!, segmentChecksum: '0'.repeat(64) },
    ]) {
      const positionFallback = await PrometheusWriteAheadLog.open(directory, undefined, invalidPosition);
      expect(positionFallback.replay.replay).toEqual([first, second]);
      await positionFallback.wal.close();
    }

    const emptyPrefixSnapshot = {
      ...snapshot!,
      offset: 0,
      segmentChecksum: createHash('sha256').update(Buffer.alloc(0)).digest('hex'),
      nextSeriesRef: '1',
      series: [],
      samples: [],
      exemplars: [],
      metadata: [],
    } as MemorySnapshot;
    const prefixResume = await PrometheusWriteAheadLog.open(directory, undefined, emptyPrefixSnapshot);
    expect(prefixResume.replay.replay).toEqual([first, second]);
    await prefixResume.wal.close();
  });

  test('skips earlier WAL segments when resuming a later segment snapshot', async () => {
    const directory = await temporaryDirectory();
    const first = sample('snapshot_previous_segment', 10, 1);
    const second = sample('snapshot_active_segment', 20, 2);
    const third = sample('snapshot_after_offset', 30, 3);
    await writePrometheusWriteAheadLog(directory, [first]);
    await writeFile(join(directory, '000001'), Buffer.alloc(0));

    const opened = await PrometheusWriteAheadLog.open(directory);
    await opened.wal.append([second]);
    const snapshotPath = join(directory, 'later-segment-snapshot.json');
    await opened.wal.createMemorySnapshot(snapshotPath, { samples: [first, second], exemplars: [], metadata: [] });
    const snapshot = await readMemorySnapshot(snapshotPath);
    expect(snapshot).toBeDefined();
    await opened.wal.append([third]);
    await opened.wal.close();

    const resumed = await PrometheusWriteAheadLog.open(directory, undefined, snapshot);
    expect(resumed.replay.replay).toEqual([first, second, third]);
    await resumed.wal.close();
  });

  test('reports WAL replay progress for empty and populated segment sets', async () => {
    const emptyDirectory = await temporaryDirectory();
    const emptyStatus = new WalReplayStatus();
    const empty = await PrometheusWriteAheadLog.open(emptyDirectory, emptyStatus);
    expect(emptyStatus.snapshot()).toEqual({ min: 0, max: 0, current: 0 });
    await empty.wal.close();

    const populatedDirectory = await temporaryDirectory();
    await writePrometheusWriteAheadLog(populatedDirectory, [sample('replay_progress', 1, 1)]);
    const populatedStatus = new WalReplayStatus();
    const populated = await PrometheusWriteAheadLog.open(populatedDirectory, populatedStatus);
    expect(populatedStatus.snapshot()).toEqual({ min: 0, max: 0, current: 0 });
    await populated.wal.close();
  });

  test('writes eight-digit WAL names and migrates legacy six-digit segments on open', async () => {
    const canonicalDirectory = await temporaryDirectory();
    const first = sample('canonical_wal_first', 10, 1);
    const second = sample('canonical_wal_second', 20, 2);
    await writePrometheusWriteAheadLog(canonicalDirectory, [first]);
    expect(await readdir(canonicalDirectory)).toContain('00000000');
    expect(await readdir(canonicalDirectory)).not.toContain('000000');

    const canonical = await PrometheusWriteAheadLog.open(canonicalDirectory);
    await canonical.wal.append([second]);
    await canonical.wal.close();
    expect((await readPrometheusWriteAheadLog(canonicalDirectory)).replay).toEqual([first, second]);

    const legacyDirectory = await temporaryDirectory();
    const legacyFirst = sample('legacy_wal_first', 30, 3);
    const legacySecond = sample('legacy_wal_second', 40, 4);
    await writePrometheusWriteAheadLog(legacyDirectory, [legacyFirst]);
    await rename(join(legacyDirectory, '00000000'), join(legacyDirectory, '000000'));
    expect((await readPrometheusWriteAheadLog(legacyDirectory)).replay).toEqual([legacyFirst]);

    const legacy = await PrometheusWriteAheadLog.open(legacyDirectory);
    await legacy.wal.append([legacySecond]);
    await legacy.wal.close();
    const legacyNames = await readdir(legacyDirectory);
    expect(legacyNames).toContain('00000000');
    expect(legacyNames).not.toContain('000000');
    expect((await readPrometheusWriteAheadLog(legacyDirectory)).replay).toEqual([legacyFirst, legacySecond]);
  });

  test('rejects duplicate WAL segment indices across filename widths', async () => {
    const directory = await temporaryDirectory();
    await writePrometheusWriteAheadLog(directory, [sample('duplicate_segment', 1, 1)]);
    const bytes = await readFile(join(directory, '00000000'));
    await writeFile(join(directory, '000000'), bytes);

    await expect(readPrometheusWriteAheadLog(directory)).rejects.toThrow('Multiple Prometheus WAL files use segment index 0');
    await expect(PrometheusWriteAheadLog.open(directory)).rejects.toThrow('Multiple Prometheus WAL files use segment index 0');
  });

  test('replays WAL metadata after the sidecar is unavailable and sorts segment listings', async () => {
    const directory = await temporaryDirectory();
    const metadata = createStoredMetricMetadata({
      metadata: createMetricMetadata({ metricFamilyName: 'wal_only_metadata', type: 'gauge', help: 'WAL only', unit: 'widgets' }),
      source: 'scrape',
    });
    const opened = await PrometheusWriteAheadLog.open(directory);
    await opened.wal.append([], [], [metadata]);
    await opened.wal.append([], [], [metadata]);
    await opened.wal.close();
    await rm(join(directory, 'metadata-sources.json'));
    await expect(readPrometheusWriteAheadLog(directory)).resolves.toMatchObject({
      replayMetadata: [expect.objectContaining({ source: 'remote_write', metadata: metadata.metadata })],
    });

    const listing = await temporaryDirectory();
    await Promise.all([
      writeFile(join(listing, '000010'), Buffer.alloc(0)),
      writeFile(join(listing, '000002'), Buffer.alloc(0)),
      writeFile(join(listing, '000000001'), Buffer.alloc(0)),
      writeFile(join(listing, '999999999999999999999999'), Buffer.alloc(0)),
      mkdir(join(listing, '000003')),
      mkdir(join(listing, 'checkpoint.10')),
      mkdir(join(listing, 'checkpoint.2')),
      mkdir(join(listing, 'checkpoint.not-a-number')),
      mkdir(join(listing, 'checkpoint.9007199254740992')),
      writeFile(join(listing, 'checkpoint.3'), Buffer.alloc(0)),
    ]);
    await expect(readPrometheusWriteAheadLog(listing)).resolves.toMatchObject({ replay: [] });
  });

  test('ignores unrecognized metadata fields while keeping the family metadata', async () => {
    const directory = await temporaryDirectory();
    const series = walSeriesRecord(1, [{ name: '__name__', value: 'metadata_extra_field' }]);
    const metadata = Buffer.concat([
      Buffer.from([6]), uvarint(1), Buffer.from([0]), uvarint(1),
      uvarint(5), Buffer.from('OTHER'), uvarint(5), Buffer.from('value'),
    ]);
    await writeFile(join(directory, '000000'), Buffer.concat([frameWalRecord(series, 0), frameWalRecord(metadata, 0)]));

    await expect(readPrometheusWriteAheadLog(directory)).resolves.toMatchObject({
      replayMetadata: [expect.objectContaining({ metadata: { metricFamilyName: 'metadata_extra_field', type: 'unknown', help: '', unit: '' } })],
    });
  });

  test('repairs a truncated final fragment and rejects corruption in a complete segment', async () => {
    const directory = await temporaryDirectory();
    await writePrometheusWriteAheadLog(directory, [sample('repairable', 1, 2)]);
    const segmentName = (await readdir(directory)).find((name) => /^\d{6,}$/u.test(name));
    if (!segmentName) {throw new Error('WAL segment was not written');}
    const segmentPath = join(directory, segmentName);
    const validBytes = await readFile(segmentPath);
    await writeFile(segmentPath, Buffer.concat([validBytes, Buffer.alloc(3)]));
    await expect(readPrometheusWriteAheadLog(directory)).resolves.toMatchObject({ replay: [expect.objectContaining({ timestamp: 1 })] });

    const opened = await PrometheusWriteAheadLog.open(directory);
    expect(opened.replay.replay).toHaveLength(1);
    await opened.wal.close();
    expect((await readFile(segmentPath)).length).toBe(validBytes.length);

    const corrupted = Buffer.from(validBytes);
    corrupted[3] = (corrupted[3] ?? 0) ^ 0xff;
    await writeFile(segmentPath, corrupted);
    await expect(readPrometheusWriteAheadLog(directory)).rejects.toThrow('checksum mismatch');
  });

  test('recovers a middle WAL record during database startup and archives the damaged suffix', async () => {
    const directory = await temporaryDirectory();
    const walDirectory = join(directory, 'wal');
    const samples = [
      sample('recovery_prefix', 1, 1),
      sample('recovery_corrupt', 2, 2),
      sample('recovery_suffix', 3, 3),
    ];
    const opened = await PrometheusWriteAheadLog.open(walDirectory);
    for (const value of samples) {await opened.wal.append([value]);}
    await opened.wal.close();

    const segmentPath = join(walDirectory, '00000000');
    const original = await readFile(segmentPath);
    const sampleRecordOffsets: number[] = [];
    for (let offset = 0; offset + 7 <= original.length;) {
      const fragmentType = (original[offset] ?? 0) & 0x07;
      const fragmentLength = original.readUInt16BE(offset + 1);
      const end = offset + 7 + fragmentLength;
      if (end > original.length) {throw new Error('WAL test segment contains an incomplete frame');}
      if (fragmentType === 1 && original[offset + 7] === 2) {sampleRecordOffsets.push(offset);}
      offset = end;
    }
    expect(sampleRecordOffsets).toHaveLength(3);

    const damaged = Buffer.from(original);
    damaged[sampleRecordOffsets[1]! + 3] ^= 1;
    await writeFile(segmentPath, damaged);

    const replayStatus = new WalReplayStatus();
    const database = await TimeSeriesDatabase.open({ directory, walReplayStatus: replayStatus });
    try {
      expect(database.selectSeries([]).flatMap(({ samples: seriesSamples }) =>
        seriesSamples.map(({ timestamp }) => timestamp))).toEqual([1]);
      expect(replayStatus.corruptionRecoveryCount).toBe(1);
    } finally {
      await database.close();
    }

    const archiveName = (await readdir(walDirectory)).find((name) => name.startsWith('.corrupt-'));
    expect(archiveName).toBeDefined();
    const archiveDirectory = join(walDirectory, archiveName!);
    const recovery = JSON.parse(await readFile(join(archiveDirectory, 'recovery.json'), 'utf8')) as {
      segmentIndex: number;
      validBytes: number;
      archivedSegments: string[];
    };
    expect(recovery).toEqual({
      version: 1,
      createdAt: expect.any(String),
      segmentIndex: 0,
      validBytes: sampleRecordOffsets[1],
      reason: expect.stringContaining('checksum mismatch'),
      archivedSegments: ['00000000'],
    });
    expect(await readFile(join(archiveDirectory, '00000000'))).toEqual(damaged);
    await expect(readPrometheusWriteAheadLog(walDirectory)).resolves.toMatchObject({
      replay: [expect.objectContaining({ labels: samples[0]!.labels, timestamp: 1, value: 1 })],
    });
  });

  test('repairs truncated headers, records, checksums, and page tails', async () => {
    const cases: readonly Readonly<{ name: string; bytes: Buffer }>[] = [
      { name: 'short header', bytes: Buffer.from([1, 0, 0]) },
      { name: 'zero page terminator', bytes: Buffer.from([0, 0, 0, 0, 0, 0, 0]) },
      { name: 'incomplete record', bytes: walFragment(2, Buffer.from([1])) },
      { name: 'fragment crossing the page', bytes: Buffer.from([1, 0, 100, 0, 0, 0, 0, 0]) },
      { name: 'short header after an incomplete record', bytes: Buffer.concat([walFragment(2, Buffer.from([1])), Buffer.from([1, 0, 0])]) },
      { name: 'zero tail after an incomplete record', bytes: Buffer.concat([walFragment(2, Buffer.from([1])), Buffer.alloc(3)]) },
      { name: 'page terminator after an incomplete record', bytes: Buffer.concat([walFragment(2, Buffer.from([1])), Buffer.alloc(7)]) },
      { name: 'fragment crossing a page after an incomplete record', bytes: Buffer.concat([walFragment(2, Buffer.from([1])), Buffer.from([4, 0, 100, 0, 0, 0, 0, 0])]) },
      { name: 'bad final checksum', bytes: (() => {
        const damaged = walFragment(1, Buffer.from([1]));
        damaged[3] = (damaged[3] ?? 0) ^ 0xff;
        return damaged;
      })() },
      { name: 'bad final continuation checksum', bytes: (() => {
        const first = walFragment(2, Buffer.from([1]));
        const last = walFragment(4, Buffer.from([2]));
        last[3] = (last[3] ?? 0) ^ 0xff;
        return Buffer.concat([first, last]);
      })() },
    ];

    for (const { name, bytes } of cases) {
      const directory = await temporaryDirectory();
      const segmentPath = join(directory, '000000');
      await writeFile(segmentPath, bytes);
      const opened = await PrometheusWriteAheadLog.open(directory).catch((error: unknown) => {
        throw new Error(`Failed to repair ${name}: ${String(error)}`);
      });
      await opened.wal.close();
      expect((await readFile(join(directory, '00000000'))).length).toBe(0);
    }

    const validDirectory = await temporaryDirectory();
    await writePrometheusWriteAheadLog(validDirectory, [sample('tail_zeroes', 1, 1)]);
    const segmentName = (await readdir(validDirectory)).find((name) => /^\d{6,}$/u.test(name));
    if (!segmentName) {throw new Error('WAL segment was not written');}
    const segmentPath = join(validDirectory, segmentName);
    const valid = await readFile(segmentPath);
    await writeFile(segmentPath, Buffer.concat([valid, Buffer.alloc(3)]));
    const opened = await PrometheusWriteAheadLog.open(validDirectory);
    await opened.wal.close();
    expect((await readFile(segmentPath)).length).toBe(valid.length);

    const pagePadded = Buffer.concat([valid, Buffer.alloc(32 * 1024 - valid.length)]);
    await writeFile(segmentPath, pagePadded);
    await expect(readPrometheusWriteAheadLog(validDirectory)).resolves.toMatchObject({ replay: [expect.objectContaining({ timestamp: 1 })] });

    await writeFile(segmentPath, Buffer.concat([valid, Buffer.from([0, 0, 0, 0, 0, 0, 0, 1])]));
    await expect(readPrometheusWriteAheadLog(validDirectory)).rejects.toThrow('page terminator is followed by non-empty data');
  });

  test('rejects unsafe and oversized values in WAL records', async () => {
    const malformedRecords: readonly Readonly<{ record: Buffer; message: string }>[] = [
      { record: Buffer.concat([Buffer.from([1]), bigEndian64(1), uvarint(1_000_001)]), message: 'WAL label count is too large' },
      { record: Buffer.concat([Buffer.from([1]), bigEndian64(1), uvarint(1), uvarint((1n << 64n) - 1n)]), message: 'WAL string length exceeds JavaScript safe integer precision' },
      { record: Buffer.concat([Buffer.from([1]), bigEndian64(1), uvarint(1), uvarint(2), Buffer.from('x')]), message: 'WAL record ended before all fields were read' },
      {
        record: Buffer.concat([
          Buffer.from([7]), bigEndian64(1), bigEndianInt64(1), signedVarint(0), signedVarint(0),
          Buffer.from([0]), signedVarint(0), Buffer.alloc(8), uvarint(0), uvarint(0), Buffer.alloc(8), uvarint(1),
          signedVarint(Number.MAX_SAFE_INTEGER + 1),
        ]),
        message: 'WAL span offset exceeds JavaScript safe integer precision',
      },
      {
        record: Buffer.concat([
          Buffer.from([7]), bigEndian64(1), bigEndianInt64(1), signedVarint(0), signedVarint(0),
          Buffer.from([0]), signedVarint(0), Buffer.alloc(8), uvarint(0), uvarint(0), Buffer.alloc(8), uvarint(1_000_001),
        ]),
        message: 'WAL span count is too large',
      },
      {
        record: Buffer.concat([
          Buffer.from([7]), bigEndian64(1), bigEndianInt64(1), signedVarint(0), signedVarint(0),
          Buffer.from([0]), signedVarint(0), Buffer.alloc(8), uvarint(0), uvarint(0), Buffer.alloc(8), uvarint(0), uvarint(0), uvarint(1_000_001),
        ]),
        message: 'WAL positive bucket count is too large',
      },
      {
        record: Buffer.concat([
          Buffer.from([7]), bigEndian64(1), bigEndianInt64(1), signedVarint(0), signedVarint(0),
          Buffer.from([0]), signedVarint(0), Buffer.alloc(8), uvarint(0), uvarint(0), Buffer.alloc(8), uvarint(0), uvarint(0), uvarint(0), uvarint(1_000_001),
        ]),
        message: 'WAL negative bucket count is too large',
      },
    ];

    for (const { record, message } of malformedRecords) {
      const directory = await temporaryDirectory();
      await writeFile(join(directory, '000000'), frameWalRecord(record, 0));
      await expect(readPrometheusWriteAheadLog(directory)).rejects.toThrow(message);
    }

    const customHistogram = Buffer.concat([
      Buffer.from([7]), bigEndian64(1), bigEndianInt64(1), signedVarint(0), signedVarint(0),
      Buffer.from([0]), signedVarint(CUSTOM_BUCKET_SCHEMA), Buffer.alloc(8), uvarint(0), uvarint(0), Buffer.alloc(8),
      uvarint(0), uvarint(0), uvarint(0), uvarint(0), uvarint(1_000_001),
    ]);
    const customDirectory = await temporaryDirectory();
    await writeFile(join(customDirectory, '000000'), frameWalRecord(customHistogram, 0));
    await expect(readPrometheusWriteAheadLog(customDirectory)).rejects.toThrow('WAL custom value count is too large');
  });

  test('rejects values outside the WAL integer encodings before writing', async () => {
    const integerHistogram = histogramSample('invalid_integer_encoding', 1, 'integer');
    const withHistogram = (updates: Readonly<Record<string, unknown>>): Sample => ({
      ...integerHistogram,
      histogram: { ...integerHistogram.histogram, ...updates },
    } as unknown as Sample);
    const tooLarge = Number(1n << 63n);
    const tooSmall = -tooLarge - 2_048;
    const invalidSamples: readonly Readonly<{ entry: Sample; message: string }>[] = [
      { entry: withHistogram({ zeroCount: -1n }), message: 'WAL unsigned varint is outside uint64 range' },
      { entry: withHistogram({ zeroCount: 1n << 64n }), message: 'WAL unsigned varint is outside uint64 range' },
      { entry: withHistogram({ schema: tooLarge }), message: 'WAL signed varint is outside int64 range' },
      { entry: withHistogram({ schema: tooSmall }), message: 'WAL signed varint is outside int64 range' },
      { entry: withHistogram({ positiveSpans: [{ offset: 0, length: -1 }] }), message: 'WAL unsigned varint is outside uint64 range' },
      { entry: withHistogram({ positiveSpans: [{ offset: 0, length: 2 ** 64 }] }), message: 'WAL unsigned varint is outside uint64 range' },
      { entry: withHistogram({ positiveSpans: [{ offset: tooLarge, length: 0 }] }), message: 'WAL signed varint is outside int64 range' },
      { entry: withHistogram({ negativeSpans: [{ offset: tooSmall, length: 0 }] }), message: 'WAL signed varint is outside int64 range' },
      { entry: { ...sample('timestamp_too_large', 1, 1), timestamp: tooLarge }, message: 'WAL timestamp is outside int64 range' },
      { entry: { ...sample('timestamp_too_small', 1, 1), timestamp: tooSmall }, message: 'WAL timestamp is outside int64 range' },
      { entry: { ...sample('start_too_large', 1, 1), startTimestamp: tooLarge }, message: 'WAL signed varint is outside int64 range' },
      { entry: { ...sample('start_too_small', 1, 1), startTimestamp: tooSmall }, message: 'WAL signed varint is outside int64 range' },
    ];

    for (const { entry, message } of invalidSamples) {
      const directory = await temporaryDirectory();
      const { wal } = await PrometheusWriteAheadLog.open(directory);
      await expect(wal.append([entry])).rejects.toThrow(message);
      await wal.close();
    }

    for (const reference of [-1n, 1n << 64n]) {
      const directory = await temporaryDirectory();
      const { wal } = await PrometheusWriteAheadLog.open(directory);
      const known = sample('invalid_reference_encoding', 1, 1);
      const internals = wal as unknown as { seriesRefs: Map<string, bigint> };
      internals.seriesRefs.set(labelsFingerprint(known.labels), reference);
      await expect(wal.append([known])).rejects.toThrow('WAL reference is outside uint64 range');
      await wal.close();
    }
  });

  test('pads a nearly full WAL page and rolls fixed-size segments', async () => {
    const pageSize = 32 * 1024;
    const segmentSize = 128 * 1024 * 1024;
    const nearlyFullDirectory = await temporaryDirectory();
    const initialized = await PrometheusWriteAheadLog.open(nearlyFullDirectory);
    await initialized.wal.close();
    const segmentPath = join(nearlyFullDirectory, '00000000');
    await truncate(segmentPath, segmentSize - pageSize);

    const nearlyFull = await PrometheusWriteAheadLog.open(nearlyFullDirectory);
    const large = sample('wal_near_segment_end', 1, 1, { payload: 'x'.repeat(40_000) });
    await nearlyFull.wal.append([large]);
    await nearlyFull.wal.close();
    expect(await readdir(nearlyFullDirectory)).toContain('00000001');
    expect((await readPrometheusWriteAheadLog(nearlyFullDirectory)).replay).toEqual([large]);

    const partialPageDirectory = await temporaryDirectory();
    const partialInitial = await PrometheusWriteAheadLog.open(partialPageDirectory);
    await partialInitial.wal.close();
    const partialSegmentPath = join(partialPageDirectory, '00000000');
    await truncate(partialSegmentPath, segmentSize - 10);
    const partialHandle = await open(partialSegmentPath, 'r+');
    const finalPagePayload = Buffer.alloc(pageSize - 17, 1);
    finalPagePayload[0] = 5;
    const finalPageRecord = walFragment(1, finalPagePayload);
    await partialHandle.write(finalPageRecord, 0, finalPageRecord.length, segmentSize - pageSize);
    await partialHandle.close();
    const partial = await PrometheusWriteAheadLog.open(partialPageDirectory);
    const afterPartialRollover = sample('wal_after_partial_page', 2, 2);
    await partial.wal.append([afterPartialRollover]);
    await partial.wal.close();
    expect(await readdir(partialPageDirectory)).toContain('00000001');
    expect((await readPrometheusWriteAheadLog(partialPageDirectory)).replay).toEqual([afterPartialRollover]);

    const fullDirectory = await temporaryDirectory();
    const fullInitial = await PrometheusWriteAheadLog.open(fullDirectory);
    await fullInitial.wal.close();
    await truncate(join(fullDirectory, '00000000'), segmentSize);
    const full = await PrometheusWriteAheadLog.open(fullDirectory);
    const afterRollover = sample('wal_after_full_segment', 2, 2);
    await full.wal.append([afterRollover]);
    await full.wal.close();
    expect(await readdir(fullDirectory)).toContain('00000001');
    expect((await readPrometheusWriteAheadLog(fullDirectory)).replay).toEqual([afterRollover]);
  }, 120_000);

  test('pads the small inter-record gap left at the end of a WAL page', async () => {
    const directory = await temporaryDirectory();
    const description = 'x'.repeat(32_704);
    const value = sample('wal_small_page_gap', 1, 1, { description });
    await writePrometheusWriteAheadLog(directory, [value]);
    expect((await readPrometheusWriteAheadLog(directory)).replay).toEqual([value]);
  });

  test('decodes zero start-timestamp markers and rejects invalid markers and timestamps', async () => {
    const directory = await temporaryDirectory();
    const series = walSeriesRecord(1, [{ name: '__name__', value: 'markers' }]);
    const samples = Buffer.concat([
      Buffer.from([11]), signedVarint(1), signedVarint(100), signedVarint(100), bigEndian64(1),
      signedVarint(0), signedVarint(1), Buffer.from([0]), bigEndian64(2),
    ]);
    await writeFile(join(directory, '000000'), Buffer.concat([frameWalRecord(series, 0), frameWalRecord(samples, 0)]));
    const replay = await readPrometheusWriteAheadLog(directory);
    expect(replay.replay.map((entry) => entry.startTimestamp)).toEqual([100, undefined]);

    const invalidMarker = Buffer.from(samples);
    invalidMarker[invalidMarker.length - 9] = 3;
    const invalidDirectory = await temporaryDirectory();
    await writeFile(join(invalidDirectory, '000000'), Buffer.concat([frameWalRecord(series, 0), frameWalRecord(invalidMarker, 0)]));
    await expect(readPrometheusWriteAheadLog(invalidDirectory)).rejects.toThrow('Invalid WAL start timestamp marker 3');

    const unsafeTimestamp = Buffer.concat([
      Buffer.from([2]), bigEndian64(1), bigEndianInt64(Number.MAX_SAFE_INTEGER + 1),
      signedVarint(0), signedVarint(0), bigEndian64(1),
    ]);
    const unsafeDirectory = await temporaryDirectory();
    await writeFile(join(unsafeDirectory, '000000'), Buffer.concat([frameWalRecord(series, 0), frameWalRecord(unsafeTimestamp, 0)]));
    await expect(readPrometheusWriteAheadLog(unsafeDirectory)).rejects.toThrow('WAL sample timestamp is outside JavaScript safe integer precision');

    const zeroStartDirectory = await temporaryDirectory();
    await writeFile(join(zeroStartDirectory, '000000'), Buffer.concat([
      frameWalRecord(walSeriesRecord(1, [{ name: '__name__', value: 'zero_histogram_start' }]), 0),
      frameWalRecord(emptyIntegerHistogramV2Record(1, 200, 0), 0),
    ]));
    const zeroStartReplay = await readPrometheusWriteAheadLog(zeroStartDirectory);
    expect(zeroStartReplay.replay).toHaveLength(1);
    expect(zeroStartReplay.replay[0]).toMatchObject({ timestamp: 200, histogram: { representation: 'integer' } });
    expect(zeroStartReplay.replay[0]).not.toHaveProperty('startTimestamp');

    const unsupportedReset = Buffer.concat([
      Buffer.from([7]), bigEndian64(1), bigEndianInt64(100), signedVarint(0), signedVarint(0), Buffer.from([4]),
    ]);
    const resetDirectory = await temporaryDirectory();
    await writeFile(join(resetDirectory, '000000'), frameWalRecord(unsupportedReset, 0));
    await expect(readPrometheusWriteAheadLog(resetDirectory)).rejects.toThrow('Unsupported Prometheus histogram reset hint 4');
  });

  test('rejects malformed WAL fragment sequences and honors tombstones', async () => {
    const malformed = [
      { bytes: walFragment(0x21, Buffer.from([1])), error: 'reserved flags' },
      { bytes: walFragment(3, Buffer.from([1])), error: 'continuation has no first fragment' },
      { bytes: Buffer.concat([walFragment(2, Buffer.from([1])), walFragment(1, Buffer.from([1]))]), error: 'starts before the previous record is complete' },
      { bytes: Buffer.concat([walFragment(2 | 0x08, Buffer.from([1])), walFragment(4, Buffer.from([1]))]), error: 'different compression' },
      { bytes: walFragment(2, Buffer.from([1])), error: 'Incomplete WAL record at end' },
      { bytes: Buffer.from([1, 0, 10, 0, 0, 0, 0]), error: 'crosses a page boundary' },
      { bytes: Buffer.from([1, 0, 0]), error: 'Truncated WAL fragment header' },
    ];
    for (const entry of malformed) {
      const directory = await temporaryDirectory();
      await writePrometheusWriteAheadLog(directory, [sample('malformed_source', 1, 1)]);
      const segmentName = (await readdir(directory)).find((name) => /^\d{6,}$/u.test(name));
      if (!segmentName) {throw new Error('WAL segment was not written');}
      await writeFile(join(directory, segmentName), entry.bytes);
      await expect(readPrometheusWriteAheadLog(directory)).rejects.toThrow(entry.error);
    }

    const directory = await temporaryDirectory();
    const stored = sample('deleted_by_wal_tombstone', 100, 7);
    await writePrometheusWriteAheadLog(directory, [stored]);
    const segmentName = (await readdir(directory)).find((name) => /^\d{6,}$/u.test(name));
    if (!segmentName) {throw new Error('WAL segment was not written');}
    const segmentPath = join(directory, segmentName);
    const original = await readFile(segmentPath);
    const tombstone = Buffer.concat([Buffer.from([3]), bigEndian64(1), signedVarint(100), signedVarint(100)]);
    await writeFile(segmentPath, Buffer.concat([original, frameWalRecord(tombstone, 0)]));
    expect((await readPrometheusWriteAheadLog(directory)).replay).toEqual([]);

    const compactReplay: Sample[] = [];
    const compactResult = await readNativeWal(
      directory,
      false,
      undefined,
      undefined,
      undefined,
      (entry) => compactReplay.push(entry),
    );
    expect(compactResult.replay).toEqual([]);
    expect(compactReplay).toEqual([]);
  });

  test('replays compact WAL samples through the callback and yields at the batch boundary', async () => {
    const directory = await temporaryDirectory();
    const samples = Array.from({ length: 1_025 }, (_, index) =>
      sample('compact_replay', index, index, { series: String(index) }),
    );
    await writePrometheusWriteAheadLog(directory, samples);

    const replayed: Sample[] = [];
    const result = await readNativeWal(
      directory,
      false,
      undefined,
      undefined,
      undefined,
      (entry) => replayed.push(entry),
    );

    expect(result.replay).toEqual([]);
    expect(replayed).toHaveLength(samples.length);
    expect(replayed[0]).toMatchObject({ timestamp: 0, value: 0 });
    expect(replayed.at(-1)).toMatchObject({ timestamp: 1_024, value: 1_024 });
  });

  test('falls back from invalid snapshots and rebuilds state before a damaged record', async () => {
    const directory = await temporaryDirectory();
    const stored = sample('replay_before_invalid_record', 100, 7);
    await writePrometheusWriteAheadLog(directory, [stored]);
    const segmentPath = join(directory, '00000000');
    const original = await readFile(segmentPath);
    const snapshot: MemorySnapshot = {
      version: 1,
      generation: 'replay-coverage',
      segmentIndex: 0,
      offset: original.length,
      segmentChecksum: createHash('sha256').update(original).digest('hex'),
      nextSeriesRef: '2',
      series: [],
      samples: [stored],
      exemplars: [],
      metadata: [],
    };

    const invalidSnapshotFallback = await readNativeWal(
      directory, false, undefined, snapshot, 'replay-coverage',
    );
    expect(invalidSnapshotFallback.replay).toEqual([stored]);

    await writeFile(
      segmentPath,
      Buffer.concat([original, frameWalRecord(Buffer.from([6, 1]), 0)]),
    );
    await expect(readNativeWal(directory, false)).rejects.toThrow();
    const repairedWithoutSnapshot = await readNativeWal(directory, true);
    expect(repairedWithoutSnapshot.replay).toEqual([stored]);
    expect(repairedWithoutSnapshot.repair).toMatchObject({
      size: original.length,
      segmentIndex: 0,
    });

    const resumableSnapshot: MemorySnapshot = {
      ...snapshot,
      series: [{ ref: '1', labels: stored.labels }],
    };
    const repairedFromSnapshot = await readNativeWal(
      directory, true, undefined, resumableSnapshot, 'replay-coverage',
    );
    expect(repairedFromSnapshot.replay).toEqual([stored]);
    expect(repairedFromSnapshot.repair).toMatchObject({
      size: original.length,
      segmentIndex: 0,
    });
  });

  test('rejects invalid compressed records and unsigned varints', async () => {
    const malformed = [
      { compression: 0x18, record: Buffer.from([0]), message: 'conflicting compression flags' },
      { compression: 0x08, record: Buffer.from([4, 1, 0]), message: 'Invalid Snappy back-reference' },
      {
        compression: 0,
        record: Buffer.concat([Buffer.from([2]), bigEndian64(1), bigEndian64(100), Buffer.alloc(10, 0x80)]),
        message: 'WAL unsigned varint exceeds 64 bits',
      },
    ] as const;
    for (const { compression, record, message } of malformed) {
      const directory = await temporaryDirectory();
      await writeFile(join(directory, '000000'), frameWalRecord(record, compression));
      await expect(readPrometheusWriteAheadLog(directory)).rejects.toThrow(message);
    }

    const missing = join(await temporaryDirectory(), 'missing-wal');
    await expect(readPrometheusWriteAheadLog(missing)).resolves.toMatchObject({ replay: [] });
  });

  test('keeps the WAL usable when source sidecar persistence fails after metadata is durable', async () => {
    const directory = await temporaryDirectory();
    const status = new WalReplayStatus();
    const { wal } = await PrometheusWriteAheadLog.open(directory, status);
    await mkdir(join(directory, 'metadata-sources.json'));
    const metadata = createStoredMetricMetadata({
      metadata: createMetricMetadata({ metricFamilyName: 'wal_failure', type: 'gauge', help: 'Failure path', unit: '' }),
      source: 'scrape',
    });

    await wal.append([], [], [metadata]);
    expect(status.metadataSourceSidecarWriteFailureCount).toBe(1);
    const persistedSample = sample('wal_failure', 1, 1);
    await wal.append([persistedSample]);
    await wal.close();
    await expect(readPrometheusWriteAheadLog(directory)).resolves.toMatchObject({
      replay: [persistedSample],
      replayMetadata: [expect.objectContaining({ source: 'remote_write', metadata: metadata.metadata })],
    });
    const recovered = await PrometheusWriteAheadLog.open(directory, status);
    expect(status.metadataSourceSidecarRecoveryCount).toBe(1);
    expect(recovered.replay.replay).toEqual([persistedSample]);
    await recovered.wal.close();
  });

  test('rejects snapshots whose WAL segment was truncated after append', async () => {
    const directory = await temporaryDirectory();
    const { wal } = await PrometheusWriteAheadLog.open(directory);
    const value = sample('truncated_snapshot_segment', 1, 1);
    await wal.append([value]);
    await truncate(join(directory, '00000000'), 0);

    await expect(wal.createMemorySnapshot(join(directory, 'snapshot.json'), { samples: [value], exemplars: [], metadata: [] }))
      .rejects.toThrow('snapshot position exceeds its segment size');
    await wal.close();
  });

  test('rejects sparse append inputs before changing WAL state', async () => {
    const directory = await temporaryDirectory();
    const { wal } = await PrometheusWriteAheadLog.open(directory);
    const first = sample('sparse_append_first', 1, 1);
    const last = sample('sparse_append_last', 2, 2);

    const sparseSamples = new Array<typeof first>(3);
    sparseSamples[0] = first;
    sparseSamples[2] = last;
    await expect(wal.append(sparseSamples)).rejects.toThrow('sample array has a missing entry at index 1');

    const exemplar = createExemplar({
      seriesLabels: first.labels,
      labels: normalizeLabels([{ name: 'trace_id', value: 'sparse' }]),
      timestamp: 1,
      value: 1,
    });
    const sparseExemplars = new Array<typeof exemplar>(3);
    sparseExemplars[0] = exemplar;
    sparseExemplars[2] = exemplar;
    await expect(wal.append([], sparseExemplars)).rejects.toThrow('exemplar array has a missing entry at index 1');

    const metadata = createStoredMetricMetadata({
      source: 'scrape',
      metadata: createMetricMetadata({ metricFamilyName: 'sparse_metadata', type: 'gauge', help: '', unit: '' }),
    });
    const sparseMetadata = new Array<typeof metadata>(3);
    sparseMetadata[0] = metadata;
    sparseMetadata[2] = metadata;
    await expect(wal.append([], [], sparseMetadata)).rejects.toThrow('metadata array has a missing entry at index 1');

    const valid = sample('after_sparse_append', 3, 3);
    await wal.append([valid]);
    await wal.close();
    expect((await readPrometheusWriteAheadLog(directory)).replay).toEqual([valid]);
  });

  test('recovers replacement backups and validates metadata sidecars', async () => {
    const parent = await temporaryDirectory();
    const directory = join(parent, 'data');
    const original = sample('wal_original', 1, 1);
    const metadata = createStoredMetricMetadata({
      metadata: createMetricMetadata({ metricFamilyName: 'wal_original', type: 'gauge', help: 'Original', unit: '' }),
      source: 'scrape',
    });
    await writePrometheusWriteAheadLog(directory, [original], [], [metadata]);
    const missingStage = join(parent, 'missing-stage');
    await expect(replacePrometheusWalDirectory(directory, missingStage)).rejects.toThrow();
    expect((await readPrometheusWriteAheadLog(directory)).replay).toEqual([original]);

    const backup = join(parent, 'data.backup-recovery');
    await rename(directory, backup);
    const abandonedStage = join(parent, 'data.stage-abandoned');
    await mkdir(abandonedStage);
    await recoverPrometheusWalDirectory(directory);
    expect((await readPrometheusWriteAheadLog(directory)).replay).toEqual([original]);
    expect(await readdir(parent)).not.toContain('data.stage-abandoned');

    await writeFile(join(directory, 'metadata-sources.json'), '{"version":2,"metadata":[]}');
    await expect(readPrometheusWriteAheadLog(directory)).resolves.toMatchObject({
      replay: [original],
      replayMetadata: [expect.objectContaining({ source: 'remote_write', metadata: metadata.metadata })],
    });

    for (const contents of [
      'null',
      '{"version":1,"metadata":[null]}',
      '{"version":1,"metadata":[{"source":"scrape","metadata":null}]}',
      '{"version":1,"metadata":[{"source":"scrape","metadata":{"metricFamilyName":1,"type":"gauge","help":"h","unit":""}}]}',
    ]) {
      await writeFile(join(directory, 'metadata-sources.json'), contents);
      await expect(readPrometheusWriteAheadLog(directory)).resolves.toMatchObject({
        replay: [original],
        replayMetadata: [expect.objectContaining({ source: 'remote_write', metadata: metadata.metadata })],
      });
    }

    await expect(recoverPrometheusWalDirectory(join(parent, 'absent-parent', 'wal'))).resolves.toBeUndefined();

    const freshDirectory = join(parent, 'fresh-wal');
    const freshStage = join(parent, 'fresh-stage');
    await mkdir(freshStage);
    await replacePrometheusWalDirectory(freshDirectory, freshStage);
    expect(await readdir(freshDirectory)).toEqual([]);
    await recoverPrometheusWalDirectory(freshDirectory);

    const existingTarget = join(parent, 'existing-target');
    const replacementStage = join(parent, 'replacement-stage');
    await mkdir(existingTarget);
    await mkdir(replacementStage);
    await replacePrometheusWalDirectory(existingTarget, replacementStage);
    expect(await readdir(existingTarget)).toEqual([]);

    const multipleBackupTarget = join(parent, 'multiple');
    await mkdir(join(parent, 'multiple.backup-a'));
    await mkdir(join(parent, 'multiple.backup-b'));
    await recoverPrometheusWalDirectory(multipleBackupTarget);
    expect(await readdir(parent)).toContain('multiple');
  });

  test('replaces malformed WAL generation identifiers with a valid UUID', async () => {
    const directory = await temporaryDirectory();
    const generationPath = join(directory, '.prometheus-ts-generation');
    await writeFile(generationPath, 'not-a-uuid');
    const opened = await PrometheusWriteAheadLog.open(directory);
    await opened.wal.close();
    expect(await readFile(generationPath, 'utf8')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
    );
  });

  test('replays checkpoint segments before newer live segments', async () => {
    const directory = await temporaryDirectory();
    const checkpointPath = join(directory, 'checkpoint.000005');
    const checkpointSample = sample('checkpoint_metric', 10, 1);
    await writePrometheusWriteAheadLog(checkpointPath, [checkpointSample]);
    const liveSample = sample('live_metric', 20, 2);
    await writePrometheusWriteAheadLog(directory, [liveSample]);

    expect((await readPrometheusWriteAheadLog(directory)).replay).toEqual([checkpointSample, liveSample]);
  });
});
