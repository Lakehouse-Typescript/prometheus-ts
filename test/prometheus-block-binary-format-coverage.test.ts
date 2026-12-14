import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createSample,
  type Sample,
  type TimeSeries,
} from '../src/model/sample.js';
import {
  addSafeNumber,
  addTimestampDelta,
  BinaryReader,
  BinaryWriter,
  BitReader,
  BitWriter,
  crc32c,
  crc32cCooperatively,
  encodeUvarint,
  encodeVarint,
  isImmutableStoredSample,
  normalizeSeries,
  sameOrderedLabels,
  safeNumber,
  verifyChecksumCooperatively,
  writeBufferFully,
} from '../src/tsdb/prometheus-block/binary-format.js';

const directories: string[] = [];
const labels = normalizeLabels([
  { name: '__name__', value: 'binary_format_coverage' },
]);

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

function sample(
  timestamp: number,
  value = timestamp,
  sampleLabels = labels,
): Sample {
  return createSample({ labels: sampleLabels, timestamp, value });
}

function series(metric: string, timestamp = 1): TimeSeries {
  const seriesLabels = normalizeLabels([{ name: '__name__', value: metric }]);
  return {
    labels: seriesLabels,
    samples: [
      createSample({ labels: seriesLabels, timestamp, value: timestamp }),
    ],
  };
}

test('covers writer empty, buffered, aligned, and direct file paths', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-binary-format-'),
  );
  directories.push(directory);
  const path = join(directory, 'writer.bin');
  const file = await open(path, 'w+');
  try {
    const empty = new BinaryWriter();
    empty.write(Buffer.alloc(0));
    await empty.flushTo(file);
    await empty.writeDirectlyTo(file, Buffer.alloc(0));
    expect(empty.toBuffer()).toEqual(Buffer.alloc(0));

    const singlePart = new BinaryWriter();
    singlePart.writeBE32(0x12345678);
    expect(singlePart.toBuffer()).toBe(singlePart.toBuffer());
    expect(singlePart.takeBuffer()).toEqual(
      Buffer.from([0x12, 0x34, 0x56, 0x78]),
    );
    expect(singlePart.toBuffer()).toEqual(Buffer.alloc(0));

    const writer = new BinaryWriter();
    writer.write(Buffer.from('ab'));
    writer.write(Buffer.alloc(0));
    writer.align(1);
    writer.align(4);
    writer.writeBE64(0x0102030405060708n);
    writer.writeUvarint(300);
    writer.writeVarint(-2);
    expect(writer.bufferedBytes).toBe(writer.length);
    const expectedBufferedBytes = Buffer.concat([
      Buffer.from([0x61, 0x62, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]),
      encodeUvarint(300),
      encodeVarint(-2),
    ]);
    expect(writer.toBuffer()).toEqual(expectedBufferedBytes);
    await writer.flushTo(file);
    await writer.flushTo(file);
    await writer.writeDirectlyTo(file, Buffer.from('z'));
    await writeBufferFully(file, Buffer.alloc(0));
    await file.sync();
    expect(await readFile(path)).toEqual(
      Buffer.concat([expectedBufferedBytes, Buffer.from('z')]),
    );
  } finally {
    await file.close();
  }
});

test('covers binary reader numbers, varint overflow, and bounds', () => {
  const fixed = new BinaryReader(
    Buffer.from([0, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 9]),
    1,
    14,
  );
  expect(fixed.readByte()).toBe(1);
  expect(fixed.readBE32()).toBe(0x02030400);
  expect(fixed.readBE64()).toBe(9n);
  expect(fixed.remaining).toBe(0);
  expect(() => fixed.readByte()).toThrow('Unexpected end of binary data');
  expect(new BinaryReader(Buffer.from([1, 2, 3])).readBytes(2)).toEqual(
    Buffer.from([1, 2]),
  );

  expect(new BinaryReader(encodeUvarint(42)).readUvarintNumber()).toBe(42);
  expect(new BinaryReader(encodeUvarint(42)).readUvarintNumberOrBigInt()).toBe(
    42,
  );
  expect(
    new BinaryReader(encodeUvarint(1n << 63n)).readUvarintNumberOrBigInt(),
  ).toBe(1n << 63n);
  expect(new BinaryReader(encodeUvarint(1n << 63n)).readUvarintBigInt()).toBe(
    1n << 63n,
  );
  expect(new BinaryReader(encodeVarint(-17)).readVarintBigInt()).toBe(-17n);
  const skipped = new BinaryReader(
    Buffer.concat([encodeUvarint(1n << 63n), Buffer.from([7])]),
  );
  skipped.skipUvarint();
  expect(skipped.readByte()).toBe(7);
  expect(() =>
    new BinaryReader(encodeUvarint(1n << 53n)).readUvarintNumber(),
  ).toThrow('safe integer precision');

  const overflow = Buffer.concat([Buffer.alloc(9, 0xff), Buffer.from([2])]);
  expect(() => new BinaryReader(overflow).readUvarintBigInt()).toThrow(
    'Unsigned varint exceeds 64 bits',
  );
  expect(() => new BinaryReader(overflow).skipUvarint()).toThrow(
    'Unsigned varint exceeds 64 bits',
  );
  expect(() => new BinaryReader(overflow).readUvarintNumberOrBigInt()).toThrow(
    'Unsigned varint exceeds 64 bits',
  );
});

test('covers bit reader widths, padding, and invalid counts', () => {
  const writer = new BitWriter();
  writer.writeBits(0x123456789an, 40);
  writer.writeBit(1);
  const reader = new BitReader(writer.toBuffer());
  expect(reader.readBits(40)).toBe(0x123456789an);
  expect(reader.readBit()).toBe(1);
  expect(reader.readBitsAsNumber(7)).toBe(0);
  expect(reader.readBits(0)).toBe(0n);
  expect(() => reader.readBit()).toThrow('Unexpected end of XOR chunk');

  const fullByte = new BitWriter();
  fullByte.writeBytes(Buffer.from([0xa5]));
  expect(fullByte.toBuffer()).toEqual(Buffer.from([0xa5]));
  expect(new BitReader(Buffer.from([0xa5, 0x5a])).readBitsAsNumber(12)).toBe(
    0xa55,
  );
  expect(() => new BitReader(Buffer.from([0])).readBits(-1)).toThrow(
    'non-negative safe integer',
  );
  expect(() => new BitReader(Buffer.from([0])).readBitsAsNumber(54)).toThrow(
    'between 0 and 53',
  );
  expect(() => new BitReader(Buffer.from([0])).readBitsAsNumber(16)).toThrow(
    'Unexpected end of XOR chunk',
  );
  expect(() => new BitReader(Buffer.from([0])).readBits(65)).toThrow(
    'Unexpected end of XOR chunk',
  );
});

test('covers safe number helpers and cooperative checksum checkpoints', async () => {
  expect(safeNumber(12n, 'value')).toBe(12);
  expect(() => safeNumber(1n << 53n, 'value')).toThrow(
    'safe integer precision',
  );
  expect(addSafeNumber(1, 2, 'sum')).toBe(3);
  expect(() => addSafeNumber(Number.MAX_SAFE_INTEGER, 1, 'sum')).toThrow(
    'safe integer precision',
  );
  expect(addTimestampDelta(20, -3, 'time')).toBe(17);
  expect(addTimestampDelta(20, 3n, 'time')).toBe(23);
  expect(() => addTimestampDelta(Number.MAX_SAFE_INTEGER, 1, 'time')).toThrow(
    'safe integer precision',
  );
  expect(() => addTimestampDelta(Number.MAX_SAFE_INTEGER, 1n, 'time')).toThrow(
    'safe integer precision',
  );

  const bytes = Buffer.alloc(1_048_577, 7);
  const checksum = crc32c(bytes);
  const checkTimeout = vi.fn();
  await expect(crc32cCooperatively(bytes)).resolves.toBe(checksum);
  await verifyChecksumCooperatively(
    bytes,
    checksum,
    'large buffer',
    checkTimeout,
  );
  expect(checkTimeout).toHaveBeenCalledTimes(4);
  await verifyChecksumCooperatively(
    Buffer.from('small'),
    crc32c(Buffer.from('small')),
    'small buffer',
  );
  await expect(
    verifyChecksumCooperatively(bytes, checksum ^ 1, 'mismatch'),
  ).rejects.toThrow('checksum mismatch');
  await expect(
    verifyChecksumCooperatively(bytes, checksum, 'cancelled', () => {
      throw new Error('stop');
    }),
  ).rejects.toThrow('stop');
});

test('normalizes frozen and copied series and rejects mutable or inconsistent samples', async () => {
  const stored = sample(1);
  expect(isImmutableStoredSample(stored)).toBe(true);
  expect(isImmutableStoredSample({ ...stored })).toBe(false);
  const mutableLabel = { name: '__name__', value: 'binary_format_coverage' };
  const frozenLabels = Object.freeze([mutableLabel]);
  expect(
    isImmutableStoredSample(
      Object.freeze({ labels: frozenLabels, timestamp: 1, value: 1 }),
    ),
  ).toBe(false);
  const mutableSample = { labels, timestamp: 1, value: 1 } as Sample;
  await expect(normalizeSeries([{ labels, samples: [] }])).resolves.toEqual([]);
  await expect(normalizeSeries([{ labels, samples: [mutableSample] }], false))
    .rejects.toThrow('must be immutable');

  const frozenSeries = Object.freeze({
    labels,
    samples: Object.freeze([stored]),
  });
  const reused = await normalizeSeries([frozenSeries], false);
  expect(reused[0]?.samples).toBe(frozenSeries.samples);
  const copied = await normalizeSeries([frozenSeries]);
  expect(copied[0]?.samples).not.toBe(frozenSeries.samples);
  expect(copied[0]?.samples[0]).toEqual(stored);
  const mutableSeriesArray = [stored];
  const copiedReferences = await normalizeSeries(
    [{ labels, samples: mutableSeriesArray }],
    false,
  );
  expect(copiedReferences[0]?.samples).not.toBe(mutableSeriesArray);
  expect(copiedReferences[0]?.samples[0]).toBe(stored);
  expect(sameOrderedLabels(labels, [...labels])).toBe(true);
  expect(sameOrderedLabels(labels, [])).toBe(false);
  expect(sameOrderedLabels(labels, [{ name: 'other', value: 'x' }])).toBe(
    false,
  );
  expect(
    sameOrderedLabels(labels, [{ name: '__name__', value: 'other' }]),
  ).toBe(false);

  await expect(
    normalizeSeries([
      {
        labels,
        samples: [
          sample(1, 1, normalizeLabels([{ name: '__name__', value: 'other' }])),
        ],
      },
    ]),
  ).rejects.toThrow('must use the series label set');
  await expect(normalizeSeries([{ labels, samples: [sample(2), sample(1)] }]))
    .rejects.toThrow('strictly increasing timestamps');
  await expect(normalizeSeries([series('duplicate'), series('duplicate')]))
    .rejects.toThrow('duplicate series label sets');
});

test('yields while copying large sample sets and batching series', async () => {
  const samples = Array.from({ length: 4_096 }, (_, timestamp) =>
    sample(timestamp),
  );
  await expect(normalizeSeries([{ labels, samples }])).resolves.toHaveLength(1);
  await expect(
    normalizeSeries(
      Array.from({ length: 512 }, (_, index) => series(`batch_${index}`)),
    ),
  ).resolves.toHaveLength(512);
  await expect(
    normalizeSeries(
      Array.from({ length: 4_097 }, (_, index) => series(`yield_${index}`)),
    ),
  ).resolves.toHaveLength(4_097);
});

test('checks immutability of integer and float histogram storage', () => {
  const integer = createNativeHistogramSample({
    labels,
    timestamp: 1,
    histogram: {
      representation: 'integer',
      schema: 0,
      count: 1n,
      sum: 1,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 1 }],
      negativeDeltas: [],
      positiveDeltas: [1n],
      customValues: [],
      counterResetHint: 'gauge',
    },
  });
  const float = createNativeHistogramSample({
    labels,
    timestamp: 2,
    histogram: {
      representation: 'float',
      schema: 0,
      count: 1,
      sum: 1,
      zeroCount: 0,
      zeroThreshold: 0,
      negativeSpans: [],
      positiveSpans: [{ offset: 0, length: 1 }],
      negativeCounts: [],
      positiveCounts: [1],
      customValues: [],
      counterResetHint: 'gauge',
    },
  });
  expect(isImmutableStoredSample(integer)).toBe(true);
  expect(isImmutableStoredSample(float)).toBe(true);
  const mutableSpans = Object.freeze({
    ...integer.histogram,
    positiveSpans: [{ offset: 0, length: 1 }],
  });
  expect(
    isImmutableStoredSample(
      Object.freeze({ ...integer, histogram: mutableSpans }),
    ),
  ).toBe(false);
});
