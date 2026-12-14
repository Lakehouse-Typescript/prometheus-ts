import { describe, expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createNativeHistogramSample, type NativeHistogramSample } from '../src/model/histogram.js';
import {
  decodeNativeHistogramChunk,
  encodeNativeHistogramChunk,
  encodeNativeHistogramSamplesChunk,
} from '../src/tsdb/histogram-chunk.js';

const labels = normalizeLabels([{ name: '__name__', value: 'latency' }, { name: 'job', value: 'api' }]);

function integerSample(overrides: Partial<NativeHistogramSample> = {}): NativeHistogramSample {
  return createNativeHistogramSample({
    labels,
    timestamp: 1_700_000_000_000,
    ...overrides,
    histogram: {
      representation: 'integer',
      schema: 0,
      count: 5n,
      sum: 6.25,
      zeroCount: 1n,
      zeroThreshold: 0.5,
      positiveSpans: [{ offset: 0, length: 1 }],
      negativeSpans: [{ offset: -1, length: 1 }],
      positiveDeltas: [2n],
      negativeDeltas: [2n],
      customValues: [],
      counterResetHint: 'reset',
    },
  });
}

function floatSample(startTimestamp?: number, stale = false): NativeHistogramSample {
  return createNativeHistogramSample({
    labels,
    timestamp: 1_700_000_000_200,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
    ...(stale ? { stale: true as const } : {}),
    histogram: {
      representation: 'float',
      schema: -1,
      count: stale ? 0 : 3.5,
      sum: stale ? Number.NaN : 9.25,
      zeroCount: stale ? 0 : 0.5,
      zeroThreshold: 0.001,
      positiveSpans: stale ? [] : [{ offset: 0, length: 1 }],
      negativeSpans: [],
      positiveCounts: stale ? [] : [3],
      negativeCounts: [],
      customValues: [],
      counterResetHint: 'gauge',
    },
  });
}

function floatSampleAt(
  base: NativeHistogramSample,
  timestamp: number,
  stale = false,
): NativeHistogramSample {
  const sample = stale ? floatSample(undefined, true) : base;
  return createNativeHistogramSample({ ...sample, timestamp });
}

function roundTrip(sample: NativeHistogramSample) {
  const encoded = encodeNativeHistogramChunk(sample);
  const decoded = decodeNativeHistogramChunk(encoded.encoding, encoded.data, sample.labels);
  return { encoded, decoded };
}

class HistogramChunkFixtureWriter {
  private readonly bits: number[] = [];

  writeBits(value: bigint | number, count: number): void {
    const bits = BigInt(value);
    for (let index = count - 1; index >= 0; index -= 1) {this.bits.push(Number((bits >> BigInt(index)) & 1n));}
  }

  writeVarbitUint(value: bigint): void {
    if (value === 0n) {
      this.writeBits(0, 1);
      return;
    }
    const widths = [3, 6, 9, 12, 18, 25, 56, 64];
    const index = widths.findIndex((width) => value < (1n << BigInt(width)));
    const width = widths[index] ?? 64;
    this.writeBits((1n << BigInt(index + 1)) - 1n, index + 1);
    if (width < 64) {this.writeBits(0, 1);}
    this.writeBits(value, width);
  }

  writeVarbitInt(value: bigint): void {
    const widths = [3, 6, 9, 12, 18, 25, 56];
    const index = widths.findIndex((width) => {
      const half = 1n << BigInt(width - 1);
      return value >= -(half - 1n) && value <= half;
    });
    if (value === 0n) {
      this.writeBits(0, 1);
      return;
    }
    const width = widths[index] ?? 64;
    this.writeBits((1n << BigInt(index + 1)) - 1n, index + 1);
    if (width < 64) {this.writeBits(0, 1);}
    this.writeBits(BigInt.asUintN(width, value), width);
  }

  writeSignedVarint(value: bigint): void {
    let encoded = (value << 1n) ^ (value >> 63n);
    while (encoded >= 0x80n) {
      this.writeBits((encoded & 0x7fn) | 0x80n, 8);
      encoded >>= 7n;
    }
    this.writeBits(encoded, 8);
  }

  writeFloat(value: number): void {
    const buffer = Buffer.allocUnsafe(8);
    buffer.writeDoubleBE(value);
    this.writeBits(buffer.readBigUInt64BE(), 64);
  }

  writeXorFloat(value: number, previous: number, window: { leading: number; trailing: number }): void {
    const bits = (sample: number): bigint => {
      const buffer = Buffer.allocUnsafe(8);
      buffer.writeDoubleBE(sample);
      return buffer.readBigUInt64BE();
    };
    const difference = bits(value) ^ bits(previous);
    if (difference === 0n) {
      this.writeBits(0, 1);
      return;
    }
    this.writeBits(1, 1);
    let leading = 0;
    for (let bit = 63n; bit >= 0n && ((difference >> bit) & 1n) === 0n; bit -= 1n) {leading += 1;}
    const trailingBits = difference.toString(2).length;
    const trailing = 64 - trailingBits;
    if (leading >= 32) {leading = 31;}
    if (window.leading !== 0xff && leading >= window.leading && trailing >= window.trailing) {
      this.writeBits(0, 1);
      this.writeBits(difference >> BigInt(window.trailing), 64 - window.leading - window.trailing);
      return;
    }
    window.leading = leading;
    window.trailing = trailing;
    const significantBits = 64 - leading - trailing;
    this.writeBits(1, 1);
    this.writeBits(leading, 5);
    this.writeBits(significantBits === 64 ? 0 : significantBits, 6);
    this.writeBits(difference >> BigInt(trailing), significantBits);
  }

  toBuffer(): Buffer {
    const bytes: number[] = [];
    for (let index = 0; index < this.bits.length; index += 8) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit += 1) {byte = (byte << 1) | (this.bits[index + bit] ?? 0);}
      bytes.push(byte);
    }
    return Buffer.from(bytes);
  }
}

function twoSampleChunk(encoding: 2 | 3, withNegative = false, secondTimestampDelta = 1_000n): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(2, 16);
  writer.writeBits(0, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitInt(0n);
  if (encoding === 3 && withNegative) {
    writer.writeVarbitUint(1n);
    writer.writeVarbitUint(1n);
    writer.writeVarbitInt(0n);
  } else {writer.writeVarbitUint(0n);}
  writer.writeVarbitUint(0n);

  const windows = {
    count: { leading: 0xff, trailing: 0 },
    zeroCount: { leading: 0xff, trailing: 0 },
    sum: { leading: 0xff, trailing: 0 },
    bucket: { leading: 0xff, trailing: 0 },
    negativeBucket: { leading: 0xff, trailing: 0 },
  };
  if (encoding === 2) {
    writer.writeVarbitInt(1_000n);
    writer.writeVarbitUint(5n);
    writer.writeVarbitUint(1n);
    writer.writeFloat(6.25);
    writer.writeVarbitInt(2n);
    writer.writeVarbitInt(secondTimestampDelta);
    writer.writeVarbitInt(2n);
    writer.writeVarbitInt(1n);
    writer.writeXorFloat(7.25, 6.25, windows.sum);
    writer.writeVarbitInt(1n);
  } else {
    writer.writeVarbitInt(1_000n);
    writer.writeFloat(3.5);
    writer.writeFloat(0.5);
    writer.writeFloat(9.25);
    writer.writeFloat(2.5);
    if (withNegative) {writer.writeFloat(0.25);}
    writer.writeVarbitInt(secondTimestampDelta);
    writer.writeXorFloat(4.5, 3.5, windows.count);
    writer.writeXorFloat(0.5, 0.5, windows.zeroCount);
    writer.writeXorFloat(10.25, 9.25, windows.sum);
    writer.writeXorFloat(3.5, 2.5, windows.bucket);
    if (withNegative) {writer.writeXorFloat(0.5, 0.25, windows.negativeBucket);}
  }
  return writer.toBuffer();
}

function threeSampleStartTimestampChunk(): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(0, 8);
  writer.writeBits(4, 8);
  writer.writeBits(0x82, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(0n);

  const sumWindow = { leading: 0xff, trailing: 0 };
  writer.writeVarbitInt(1_000n);
  writer.writeVarbitUint(10n);
  writer.writeVarbitUint(1n);
  writer.writeFloat(6.25);
  writer.writeVarbitInt(2n);
  writer.writeVarbitInt(1n);
  writer.writeSignedVarint(100n);

  writer.writeVarbitInt(1_000n);
  writer.writeVarbitInt(2n);
  writer.writeVarbitInt(1n);
  writer.writeXorFloat(7.25, 6.25, sumWindow);
  writer.writeVarbitInt(1n);
  writer.writeVarbitInt(1n);

  writer.writeVarbitInt(0n);
  writer.writeVarbitInt(0n);
  writer.writeVarbitInt(0n);
  writer.writeXorFloat(8.25, 7.25, sumWindow);
  writer.writeVarbitInt(1n);
  writer.writeVarbitInt(1n);
  writer.writeVarbitInt(950n);

  writer.writeVarbitInt(0n);
  writer.writeVarbitInt(-2n);
  writer.writeVarbitInt(-1n);
  writer.writeXorFloat(8.25, 8.25, sumWindow);
  writer.writeVarbitInt(-2n);
  writer.writeVarbitInt(-2n);
  writer.writeVarbitInt(10n);
  return writer.toBuffer();
}

function oversizedSpanChunk(): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(1, 16);
  writer.writeBits(0, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitUint(1n << 32n);
  writer.writeVarbitInt(0n);
  return writer.toBuffer();
}

function invalidFloatXorWindowChunk(): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(2, 16);
  writer.writeBits(0, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitInt(1_000n);
  writer.writeFloat(1);
  writer.writeFloat(0);
  writer.writeFloat(1);
  writer.writeVarbitInt(1_000n);
  writer.writeBits(0b10, 2);
  return writer.toBuffer();
}

function invalidStartTimestampVarintChunk(difference: bigint): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(0, 8);
  writer.writeBits(1, 8);
  writer.writeBits(0x80, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitInt(1_000n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitUint(0n);
  writer.writeFloat(1);
  writer.writeSignedVarint(difference);
  return writer.toBuffer();
}

function overflowingStartTimestampVarintChunk(): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(0, 8);
  writer.writeBits(1, 8);
  writer.writeBits(0x80, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitInt(1_000n);
  writer.writeVarbitUint(1n);
  writer.writeVarbitUint(0n);
  writer.writeFloat(1);
  for (let index = 0; index < 9; index += 1) {writer.writeBits(0x80, 8);}
  writer.writeBits(0x02, 8);
  return writer.toBuffer();
}

function layoutOnlyChunk(options: {
  schema?: number;
  positiveSpanCount?: number;
  positiveSpanLength?: bigint;
  customCount?: bigint;
  invalidCompactBoundary?: boolean;
} = {}): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(1, 16);
  writer.writeBits(0, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(BigInt(options.schema ?? 0));
  writer.writeVarbitUint(BigInt(options.positiveSpanCount ?? 0));
  if ((options.positiveSpanCount ?? 0) > 0) {
    writer.writeVarbitUint(options.positiveSpanLength ?? 1n);
    writer.writeVarbitInt(0n);
  }
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(options.customCount ?? 0n);
  if (options.invalidCompactBoundary) {
    writer.writeBits(1, 1);
    writer.writeVarbitUint(0n);
  }
  return writer.toBuffer();
}

function fullWidthFloatXorChunk(): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(2, 16);
  writer.writeBits(0, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitInt(1_000n);
  writer.writeFloat(0);
  writer.writeFloat(0);
  writer.writeFloat(0);
  writer.writeVarbitInt(1_000n);
  writer.writeBits(0, 1);
  writer.writeBits(0, 1);
  writer.writeXorFloat(-Number.MIN_VALUE, 0, { leading: 0xff, trailing: 0 });
  return writer.toBuffer();
}

function overflowingFloatXorWindowChunk(): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(2, 16);
  writer.writeBits(0, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitInt(1_000n);
  writer.writeFloat(0);
  writer.writeFloat(0);
  writer.writeFloat(0);
  writer.writeVarbitInt(1_000n);
  writer.writeBits(0, 1);
  writer.writeBits(0, 1);
  writer.writeBits(1, 1);
  writer.writeBits(1, 1);
  writer.writeBits(1, 5);
  writer.writeBits(0, 6);
  return writer.toBuffer();
}

function unsafeTimestampChunk(): Buffer {
  const writer = new HistogramChunkFixtureWriter();
  writer.writeBits(1, 16);
  writer.writeBits(0, 8);
  writer.writeBits(0, 8);
  writer.writeVarbitInt(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitInt(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
  writer.writeVarbitUint(0n);
  writer.writeVarbitUint(0n);
  writer.writeFloat(1);
  return writer.toBuffer();
}

describe('native histogram chunk codec', () => {
  test('round trips integer and floating point histogram payloads', () => {
    const integer = integerSample();
    const integerRoundTrip = roundTrip(integer);
    expect(integerRoundTrip.encoded.encoding).toBe(2);
    expect(integerRoundTrip.decoded).toHaveLength(1);
    expect(integerRoundTrip.decoded[0]).toMatchObject({
      labels,
      timestamp: integer.timestamp,
      histogram: {
        representation: 'integer', schema: 0, count: 5n, sum: 6.25, zeroCount: 1n,
        zeroThreshold: 0.5, positiveDeltas: [2n], negativeDeltas: [2n], counterResetHint: 'reset',
      },
    });

    const float = floatSample();
    const floatRoundTrip = roundTrip(float);
    expect(floatRoundTrip.encoded.encoding).toBe(3);
    expect(floatRoundTrip.decoded[0]).toMatchObject({
      timestamp: float.timestamp,
      histogram: { representation: 'float', schema: -1, count: 3.5, sum: 9.25, zeroCount: 0.5, positiveCounts: [3], counterResetHint: 'gauge' },
    });
  });

  test('encodes start timestamps and all counter reset hints', () => {
    for (const counterResetHint of ['unknown', 'no-reset', 'reset', 'gauge'] as const) {
      const sample = createNativeHistogramSample({
        ...integerSample(),
        startTimestamp: 1_699_999_999_000,
        histogram: { ...integerSample().histogram, counterResetHint },
      });
      const roundTripResult = roundTrip(sample);
      expect(roundTripResult.encoded.encoding).toBe(5);
      expect(roundTripResult.decoded[0]?.startTimestamp).toBe(sample.startTimestamp);
      expect(roundTripResult.decoded[0]?.histogram.counterResetHint).toBe(counterResetHint);
    }
    const float = floatSample(1_699_999_998_000);
    const floatRoundTrip = roundTrip(float);
    expect(floatRoundTrip.encoded.encoding).toBe(6);
    expect(floatRoundTrip.decoded[0]?.startTimestamp).toBe(float.startTimestamp);
  });

  test('encodes multi-sample integer, float, stale, and changing start-time sequences', () => {
    const integerBase = integerSample();
    const integers = [
      createNativeHistogramSample({
        ...integerBase,
        timestamp: 1_000,
        startTimestamp: 500,
        histogram: {
          ...integerBase.histogram,
          count: 5n,
          zeroCount: 1n,
          positiveDeltas: [2n],
          negativeDeltas: [1n],
        },
      }),
      createNativeHistogramSample({
        ...integerBase,
        timestamp: 2_000,
        startTimestamp: 1_000,
        histogram: {
          ...integerBase.histogram,
          count: 7n,
          zeroCount: 2n,
          positiveDeltas: [3n],
          negativeDeltas: [2n],
        },
      }),
      createNativeHistogramSample({
        ...integerBase,
        timestamp: 3_000,
        startTimestamp: 1_000,
        histogram: {
          ...integerBase.histogram,
          count: 9n,
          zeroCount: 3n,
          positiveDeltas: [4n],
          negativeDeltas: [2n],
        },
      }),
    ];
    const encodedIntegers = encodeNativeHistogramSamplesChunk(integers);
    expect(encodedIntegers.encoding).toBe(5);
    expect(
      decodeNativeHistogramChunk(
        encodedIntegers.encoding,
        encodedIntegers.data,
        labels,
      ).map(({ timestamp, startTimestamp }) => [timestamp, startTimestamp]),
    ).toEqual([
      [1_000, 500],
      [2_000, 1_000],
      [3_000, 1_000],
    ]);

    const sameStart = integers.map((sample, index) =>
      createNativeHistogramSample({
        ...sample,
        timestamp: (index + 1) * 1_000,
        startTimestamp: 500,
      }),
    );
    const encodedSameStart = encodeNativeHistogramSamplesChunk(sameStart);
    expect(
      decodeNativeHistogramChunk(
        encodedSameStart.encoding,
        encodedSameStart.data,
        labels,
      ).map(({ startTimestamp }) => startTimestamp),
    ).toEqual([500, 500, 500]);

    const longSameStart = Array.from({ length: 128 }, (_, index) =>
      createNativeHistogramSample({
        ...integerBase,
        timestamp: 1_000 + index,
        startTimestamp: 500,
      }),
    );
    const encodedLongSameStart =
      encodeNativeHistogramSamplesChunk(longSameStart);
    expect(
      decodeNativeHistogramChunk(
        encodedLongSameStart.encoding,
        encodedLongSameStart.data,
        labels,
      ),
    ).toHaveLength(128);

    const floatBase = floatSample();
    const floats = [
      createNativeHistogramSample({
        ...floatBase,
        timestamp: 1_000,
        histogram: {
          ...floatBase.histogram,
          count: 3.5,
          sum: 9.25,
          positiveCounts: [2.5],
        },
      }),
      createNativeHistogramSample({
        ...floatBase,
        timestamp: 2_000,
        histogram: {
          ...floatBase.histogram,
          count: 4.5,
          sum: 10.25,
          positiveCounts: [3.5],
        },
      }),
      createNativeHistogramSample({
        ...floatBase,
        timestamp: 3_000,
        histogram: {
          ...floatBase.histogram,
          count: 5.5,
          sum: 11.25,
          positiveCounts: [4.5],
        },
      }),
    ];
    const encodedFloats = encodeNativeHistogramSamplesChunk(floats);
    expect(encodedFloats.encoding).toBe(3);
    expect(
      decodeNativeHistogramChunk(
        encodedFloats.encoding,
        encodedFloats.data,
        labels,
      ).map(({ histogram }) => [
        histogram.count,
        histogram.sum,
        histogram.positiveCounts,
      ]),
    ).toEqual([
      [3.5, 9.25, [2.5]],
      [4.5, 10.25, [3.5]],
      [5.5, 11.25, [4.5]],
    ]);

    const staleChunk = encodeNativeHistogramSamplesChunk([
      floatSampleAt(floatBase, 1_000),
      floatSampleAt(floatBase, 2_000, true),
    ]);
    const decodedStale = decodeNativeHistogramChunk(
      staleChunk.encoding,
      staleChunk.data,
      labels,
    );
    expect(decodedStale).toHaveLength(2);
    expect(decodedStale[1]).toMatchObject({ stale: true });
    expect(Number.isNaN(decodedStale[1]?.histogram.sum)).toBe(true);

    const integerStale = createNativeHistogramSample({
      ...integerBase,
      timestamp: 2_000,
      stale: true,
      histogram: {
        ...integerBase.histogram,
        count: 0n,
        sum: Number.NaN,
        zeroCount: 0n,
        positiveSpans: [],
        negativeSpans: [],
        positiveDeltas: [],
        negativeDeltas: [],
      },
    });
    const encodedIntegerStale = encodeNativeHistogramSamplesChunk([
      createNativeHistogramSample({ ...integerBase, timestamp: 1_000 }),
      integerStale,
    ]);
    expect(
      decodeNativeHistogramChunk(
        encodedIntegerStale.encoding,
        encodedIntegerStale.data,
        labels,
      )[1],
    ).toMatchObject({ stale: true, histogram: { count: 0n, zeroCount: 0n } });
  });

  test('rejects invalid sample counts and inconsistent histogram sequences', () => {
    const base = integerSample();
    const later = (
      timestamp: number,
      changes: Partial<NativeHistogramSample> = {},
    ) =>
      createNativeHistogramSample({
        ...base,
        timestamp,
        ...changes,
      });
    expect(() => encodeNativeHistogramSamplesChunk([])).toThrow(
      'at least one sample',
    );
    expect(() =>
      encodeNativeHistogramSamplesChunk(
        new Array<NativeHistogramSample>(0x4000).fill(base),
      ),
    ).toThrow('14-bit limit');
    expect(() =>
      encodeNativeHistogramSamplesChunk([
        base,
        floatSampleAt(floatSample(), base.timestamp + 1),
      ]),
    ).toThrow('same representation and counter reset hint');
    expect(() =>
      encodeNativeHistogramSamplesChunk([
        base,
        later(base.timestamp + 1, {
          histogram: { ...base.histogram, counterResetHint: 'gauge' },
        }),
      ]),
    ).toThrow('same representation and counter reset hint');
    expect(() => encodeNativeHistogramSamplesChunk([
      createNativeHistogramSample({ ...base, startTimestamp: 100 }),
      later(base.timestamp + 1),
    ])).toThrow('consistently include start timestamps');
    expect(() =>
      encodeNativeHistogramSamplesChunk([
        base,
        createNativeHistogramSample({
          ...base,
          timestamp: base.timestamp,
          histogram: { ...base.histogram, count: 7n },
        }),
      ]),
    ).toThrow('strictly increasing');
    expect(() =>
      encodeNativeHistogramSamplesChunk([
        base,
        createNativeHistogramSample({
          ...base,
          timestamp: base.timestamp + 1,
          histogram: {
            ...base.histogram,
            count: 10n,
            positiveSpans: [{ offset: 0, length: 2 }],
            positiveDeltas: [2n, 1n],
          },
        }),
      ]),
    ).toThrow('consistent bucket layout');
    const changedLabels = normalizeLabels([
      { name: '__name__', value: 'other' },
      { name: 'job', value: 'api' },
    ]);
    expect(() =>
      encodeNativeHistogramSamplesChunk([
        base,
        createNativeHistogramSample({
          ...base,
          labels: changedLabels,
          timestamp: base.timestamp + 1,
        }),
      ]),
    ).toThrow('identical labels');
    const fewerLabels = normalizeLabels([
      { name: '__name__', value: 'latency' },
    ]);
    expect(() =>
      encodeNativeHistogramSamplesChunk([
        base,
        createNativeHistogramSample({
          ...base,
          labels: fewerLabels,
          timestamp: base.timestamp + 1,
        }),
      ]),
    ).toThrow('identical labels');
    const firstFloat = floatSampleAt(floatSample(), 1_000);
    expect(() => encodeNativeHistogramSamplesChunk([
      firstFloat,
      floatSampleAt(floatSample(), 2_000, true),
      floatSampleAt(floatSample(), 3_000),
    ])).toThrow('cannot follow a stale sample');
  });

  test('supports custom bucket boundaries, wide varbits, and stale markers', () => {
    const custom = createNativeHistogramSample({
      labels,
      timestamp: 123_456_789_012_345,
      histogram: {
        representation: 'integer', schema: -53, count: (1n << 57n) + 4n, sum: -1.25, zeroCount: 0n,
        zeroThreshold: 0, positiveSpans: [{ offset: 0, length: 2 }], negativeSpans: [],
        positiveDeltas: [(1n << 56n) + 1n, 2n], negativeDeltas: [], customValues: [0.123456, 1_000_000],
        counterResetHint: 'no-reset',
      },
    });
    const customDecoded = roundTrip(custom);
    expect(customDecoded.encoded.encoding).toBe(2);
    expect(customDecoded.decoded[0]?.histogram).toMatchObject({ schema: -53, customValues: [0.123456, 1_000_000] });
    expect(customDecoded.decoded[0]?.timestamp).toBe(custom.timestamp);

    const stale = roundTrip(floatSample(undefined, true));
    expect(stale.decoded[0]).toMatchObject({ stale: true, histogram: { sum: Number.NaN } });

    const integerBase = integerSample();
    const staleInteger = roundTrip(createNativeHistogramSample({
      ...integerBase,
      stale: true,
      histogram: { ...integerBase.histogram, sum: Number.NaN },
    }));
    expect(staleInteger.decoded[0]).toMatchObject({
      stale: true,
      histogram: { representation: 'integer', count: 0n, zeroCount: 0n, sum: Number.NaN },
    });
  });

  test('round trips compact custom boundaries, power-of-two thresholds, and extended thresholds', () => {
    const compact = createNativeHistogramSample({
      labels,
      timestamp: 1_700_000_000_500,
      histogram: {
        representation: 'integer', schema: -53, count: 5n, sum: 2, zeroCount: 0n, zeroThreshold: 0,
        positiveSpans: [{ offset: 0, length: 2 }], negativeSpans: [], positiveDeltas: [2n, 1n], negativeDeltas: [],
        customValues: [0.5, 1], counterResetHint: 'unknown',
      },
    });
    expect(roundTrip(compact).decoded[0]?.histogram).toMatchObject({
      schema: -53, zeroThreshold: 0, customValues: [0.5, 1], positiveDeltas: [2n, 1n],
    });

    const standard = createNativeHistogramSample({
      labels,
      timestamp: 1_700_000_000_550,
      histogram: {
        representation: 'integer', schema: 0, count: 4n, sum: 2, zeroCount: 1n, zeroThreshold: 2 ** -12,
        positiveSpans: [{ offset: 0, length: 1 }], negativeSpans: [], positiveDeltas: [3n], negativeDeltas: [],
        customValues: [], counterResetHint: 'unknown',
      },
    });
    expect(roundTrip(standard).decoded[0]?.histogram.zeroThreshold).toBe(2 ** -12);

    const extended = createNativeHistogramSample({
      labels,
      timestamp: 1_700_000_000_600,
      histogram: { ...standard.histogram, zeroThreshold: 0.3 },
    });
    expect(roundTrip(extended).decoded[0]?.histogram).toMatchObject({
      schema: 0, zeroThreshold: 0.3, customValues: [],
    });
  });

  test('decodes integer and float sample deltas and reuses XOR windows', () => {
    const integers = decodeNativeHistogramChunk(2, twoSampleChunk(2), labels);
    expect(integers).toHaveLength(2);
    expect(integers.map(({ timestamp }) => timestamp)).toEqual([1_000, 2_000]);
    expect(integers.map(({ histogram }) => histogram)).toMatchObject([
      { representation: 'integer', count: 5n, zeroCount: 1n, sum: 6.25, positiveDeltas: [2n] },
      { representation: 'integer', count: 7n, zeroCount: 2n, sum: 7.25, positiveDeltas: [3n] },
    ]);

    const floats = decodeNativeHistogramChunk(3, twoSampleChunk(3), labels);
    expect(floats).toHaveLength(2);
    expect(floats.map(({ timestamp }) => timestamp)).toEqual([1_000, 2_000]);
    expect(floats.map(({ histogram }) => histogram)).toMatchObject([
      { representation: 'float', count: 3.5, zeroCount: 0.5, sum: 9.25, positiveCounts: [2.5] },
      { representation: 'float', count: 4.5, zeroCount: 0.5, sum: 10.25, positiveCounts: [3.5] },
    ]);

    const negativeFloats = decodeNativeHistogramChunk(3, twoSampleChunk(3, true), labels);
    expect(negativeFloats.map(({ histogram }) => histogram)).toMatchObject([
      { representation: 'float', negativeCounts: [0.25] },
      { representation: 'float', negativeCounts: [0.5] },
    ]);
  });

  test('decodes third-sample integer delta deltas and changed start timestamps', () => {
    const decoded = decodeNativeHistogramChunk(5, threeSampleStartTimestampChunk(), labels);
    expect(decoded.map(({ timestamp, startTimestamp }) => [timestamp, startTimestamp])).toEqual([
      [1_000, 900], [2_000, 900], [3_000, 1_050], [4_000, 2_040],
    ]);
    expect(decoded.map(({ histogram }) => [histogram.count, histogram.zeroCount, histogram.positiveDeltas, histogram.negativeDeltas]))
      .toEqual([
        [10n, 1n, [2n], [1n]],
        [12n, 2n, [3n], [2n]],
        [14n, 3n, [5n], [4n]],
        [14n, 3n, [5n], [4n]],
      ]);
  });

  test('decodes full-width float XOR values and rejects malformed histogram layouts', () => {
    const fullWidth = decodeNativeHistogramChunk(3, fullWidthFloatXorChunk(), labels);
    expect(fullWidth.map(({ histogram }) => histogram.sum)).toEqual([0, -Number.MIN_VALUE]);
    expect(() => decodeNativeHistogramChunk(3, overflowingFloatXorWindowChunk(), labels))
      .toThrow('Invalid histogram float XOR window');
    expect(() => decodeNativeHistogramChunk(2, layoutOnlyChunk({ positiveSpanCount: 100_001 }), labels))
      .toThrow('Positive histogram span count exceeds the chunk limit');
    expect(() => decodeNativeHistogramChunk(2, layoutOnlyChunk({ schema: 128 }), labels))
      .toThrow('Histogram schema is outside int8');
    expect(() => decodeNativeHistogramChunk(2, layoutOnlyChunk({ positiveSpanCount: 1, positiveSpanLength: 1_000_001n }), labels))
      .toThrow('Histogram chunk exceeds the bucket limit');
    expect(() => decodeNativeHistogramChunk(2, layoutOnlyChunk({ customCount: 1n }), labels))
      .toThrow('Standard histogram chunks cannot contain custom values');
    expect(() => decodeNativeHistogramChunk(2, layoutOnlyChunk({ schema: -53, customCount: 1_000_001n }), labels))
      .toThrow('custom boundary count exceeds the limit');
    expect(() => decodeNativeHistogramChunk(2, layoutOnlyChunk({
      schema: -53, customCount: 1n, invalidCompactBoundary: true,
    }), labels)).toThrow('Invalid compact custom boundary');
    expect(() => decodeNativeHistogramChunk(2, twoSampleChunk(2, false, 0n), labels))
      .toThrow('timestamps are not increasing');
    expect(() => decodeNativeHistogramChunk(2, unsafeTimestampChunk(), labels))
      .toThrow('Histogram timestamp exceeds safe integer millisecond precision');

    const invalidEncodedTimestamp = {
      ...integerSample(),
      timestamp: Number.MAX_VALUE,
      startTimestamp: 0,
    } as NativeHistogramSample;
    expect(() => encodeNativeHistogramChunk(invalidEncodedTimestamp))
      .toThrow('Histogram timestamp varint exceeds 64 bits');
  });

  test('round trips signed and unsigned histogram varbits at every width', () => {
    const counts = [8n, 64n, 512n, 4_096n, 262_144n, 1n << 25n, 1n << 56n, 1n << 60n];
    for (const [index, count] of counts.entries()) {
      const histogram = createNativeHistogramSample({
        labels,
        timestamp: 2_000 + index,
        histogram: {
          representation: 'integer', schema: 0, count, sum: 1, zeroCount: 0n, zeroThreshold: 0,
          positiveSpans: [{ offset: 0, length: 2 }], negativeSpans: [],
          positiveDeltas: [1n, count - 2n], negativeDeltas: [], customValues: [], counterResetHint: 'unknown',
        },
      });
      const decoded = roundTrip(histogram).decoded[0]?.histogram;
      expect(decoded).toMatchObject({ representation: 'integer', count, positiveDeltas: [1n, count - 2n] });
    }
  });

  test('rejects truncated headers, invalid sample counts, and truncated payloads', () => {
    expect(() => decodeNativeHistogramChunk(2, Buffer.alloc(2), labels)).toThrow('shorter than its header');
    expect(() => decodeNativeHistogramChunk(2, Buffer.from([0, 0, 0]), labels)).toThrow('invalid sample count');
    expect(() => decodeNativeHistogramChunk(2, Buffer.from([0x40, 0, 0]), labels)).toThrow('invalid sample count');
    expect(() => decodeNativeHistogramChunk(2, Buffer.from([0, 1, 0]), labels)).toThrow('Unexpected end');
  });

  test('rejects out-of-range spans, invalid XOR windows, and unsafe start timestamps', () => {
    expect(() => decodeNativeHistogramChunk(2, oversizedSpanChunk(), labels)).toThrow('span value is outside its wire range');
    expect(() => decodeNativeHistogramChunk(3, invalidFloatXorWindowChunk(), labels)).toThrow('Invalid histogram float XOR width');
    expect(() => decodeNativeHistogramChunk(5, invalidStartTimestampVarintChunk(1_000n - BigInt(Number.MAX_SAFE_INTEGER) - 2n), labels))
      .toThrow('Histogram start timestamp exceeds safe integer millisecond precision');
    expect(() => decodeNativeHistogramChunk(5, overflowingStartTimestampVarintChunk(), labels))
      .toThrow('Histogram varint exceeds 64 bits');
  });
});
