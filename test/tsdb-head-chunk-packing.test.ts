import { expect, test } from 'vitest';
import {
  chunkSeriesIdAt, chunkTimestampAt, chunkValueAt, compactHeadChunk,
} from '../src/tsdb/head-sample-chunk.js';

test.each([
  [[700, 700], Uint8Array],
  [[700, 955], Uint8Array],
  [[700, 956], Uint16Array],
  [[700, 66_235], Uint16Array],
  [[700, 66_236], Uint32Array],
] as const)('packs series IDs %j losslessly', (ids, arrayType) => {
  const chunk = compactHeadChunk(
    new Uint8Array(2), Float64Array.from([1_000, 1_001]),
    Float64Array.from([2, 3]), Uint32Array.from(ids), undefined,
  );
  expect(chunk.seriesIds).toBeInstanceOf(arrayType);
  expect(ids.map((_, index) => chunkSeriesIdAt(chunk, index))).toEqual(ids);
  expect([0, 1].map((index) => chunkTimestampAt(chunk, index)))
    .toEqual([1_000, 1_001]);
  expect([0, 1].map((index) => chunkValueAt(chunk, index))).toEqual([2, 3]);
});

test('preserves wide timestamps and signed zero in packed chunks', () => {
  const chunk = compactHeadChunk(
    new Uint8Array(2), Float64Array.from([0.5, 2 ** 32 + 1]),
    Float64Array.from([-0, 0]), Uint32Array.from([5, 5]),
    Float64Array.from([1, 2]),
  );
  expect(chunk.timestamps).toBeInstanceOf(Float64Array);
  expect(chunk.timestamps).toHaveLength(2);
  expect(chunk.values).toHaveLength(2);
  expect(Object.is(chunkValueAt(chunk, 0), -0)).toBe(true);
  expect(Object.is(chunkValueAt(chunk, 1), 0)).toBe(true);
  expect(chunk.startTimestamps).toEqual(Float64Array.from([1, 2]));
});

test('stores constant timestamps and NaN values as bases', () => {
  const chunk = compactHeadChunk(
    new Uint8Array(2), Float64Array.from([3, 3]),
    Float64Array.from([NaN, NaN]), Uint32Array.from([4, 4]), undefined,
  );
  expect(chunk.timestamps).toHaveLength(0);
  expect(chunk.values).toHaveLength(0);
  expect(chunkTimestampAt(chunk, 1)).toBe(3);
  expect(chunkValueAt(chunk, 1)).toBeNaN();
});

test.each([
  [[-100, 0, 155], Uint8Array],
  [[1_700_000_000_000, 1_700_000_000_256], Uint16Array],
  [[-1, 65_535], Uint32Array],
  [[0, 0x1_0000_0000], Float64Array],
  [[-0, 0], Float64Array],
  [[1.5, 2.5], Float64Array],
  [[1, Infinity, NaN], Float64Array],
] as const)('packs sample values %j losslessly', (values, arrayType) => {
  const chunk = compactHeadChunk(
    new Uint8Array(values.length), new Float64Array(values.length),
    Float64Array.from(values), new Uint32Array(values.length), undefined,
  );
  expect(chunk.values).toBeInstanceOf(arrayType);
  for (const [index, value] of values.entries()) {
    expect(Object.is(chunkValueAt(chunk, index), value)).toBe(true);
  }
});
