import { expect, test } from 'vitest';
import type { HeadSampleStore } from '../src/tsdb/head-sample-store.js';
import { HeadSampleIndex } from '../src/tsdb/head-sample-index.js';

const baseId = 5_000_000_000;

function varintPageFixture() {
  const timestamps = new Map<number, number>();
  const ids = Array.from({ length: HeadSampleIndex.pageSize }, (_, index) => {
    const id =
      baseId +
      (index % 2 === 0 ? index : 1_000_000 + HeadSampleIndex.pageSize - index);
    timestamps.set(id, index);
    return id;
  });
  const store = {
    timestampAt: (id: number) => timestamps.get(id),
  } as unknown as HeadSampleStore;
  return { store, ids, timestamps };
}

type MutableVarintPage = {
  kind: string;
  data: Uint8Array;
  offsets: Uint16Array;
};

function firstVarintPage(index: HeadSampleIndex): MutableVarintPage {
  const pages = (index as unknown as { pages: MutableVarintPage[] }).pages;
  expect(pages[0]?.kind).toBe('varint');
  return pages[0]!;
}

test('indexes signed varint pages, cursor boundaries, empty indexes, and page splits', () => {
  const { store, ids, timestamps } = varintPageFixture();
  const empty = new HeadSampleIndex(store);
  expect(empty.length).toBe(0);
  expect(empty.lowerBound(1)).toBe(0);
  expect(empty.sampleIndexAt(0)).toBeUndefined();
  empty.insert(0, ids[0]!, 0);
  expect(empty.sampleIndexAt(0)).toBe(ids[0]);

  const partialId = baseId + 3_000_000;
  timestamps.set(partialId, 2);
  const partial = new HeadSampleIndex(store, ids.slice(0, 4));
  partial.insert(2, partialId, 2);
  expect(partial.sampleIndexAt(2)).toBe(partialId);
  expect(() =>
    (
      partial as unknown as { packPage(ids: readonly number[]): unknown }
    ).packPage([]),
  ).toThrow('pages must contain 1 to 128 IDs');

  const index = new HeadSampleIndex(store, ids);
  expect(index.packedBackingBytes).toBeGreaterThan(0);
  for (let rank = 0; rank < ids.length; rank += 1) {
    expect(index.sampleIndexAt(rank)).toBe(ids[rank]);
  }
  expect(index.lowerBound(-1)).toBe(0);
  expect(index.lowerBound(64)).toBe(64);
  expect(index.lowerBound(HeadSampleIndex.pageSize)).toBe(
    HeadSampleIndex.pageSize,
  );

  const insertedId = baseId + 2_000_000;
  timestamps.set(insertedId, 64);
  const outOfOrderId = baseId + 2_500_000;
  timestamps.set(outOfOrderId, 62);
  expect(() => index.insert(64, outOfOrderId, 62)).toThrow(
    'break timestamp order',
  );
  index.insert(64, insertedId, 64);
  expect(index.length).toBe(HeadSampleIndex.pageSize + 1);
  expect(index.sampleIndexAt(63)).toBe(ids[63]);
  expect(index.sampleIndexAt(64)).toBe(insertedId);
  expect(index.sampleIndexAt(65)).toBe(ids[64]);
  expect(index.lowerBound(64)).toBe(64);
  expect(index.lowerBound(65)).toBe(66);
});

test('rejects truncated, overlong, and negative IDs in compressed pages', () => {
  const truncatedFixture = varintPageFixture();
  const truncated = new HeadSampleIndex(
    truncatedFixture.store,
    truncatedFixture.ids,
  );
  const truncatedPage = firstVarintPage(truncated);
  truncatedPage.offsets[0] = truncatedPage.data.length;
  expect(() => truncated.sampleIndexAt(0)).toThrow(
    'Truncated compressed TSDB head index',
  );

  const overlongFixture = varintPageFixture();
  const overlong = new HeadSampleIndex(
    overlongFixture.store,
    overlongFixture.ids,
  );
  firstVarintPage(overlong).data.fill(0x80);
  expect(() => overlong.sampleIndexAt(0)).toThrow(
    'Invalid compressed TSDB head index varint',
  );

  const negativeFixture = varintPageFixture();
  const negative = new HeadSampleIndex(
    negativeFixture.store,
    negativeFixture.ids,
  );
  const negativePage = firstVarintPage(negative);
  negativePage.data[0] = 1;
  expect(() => negative.sampleIndexAt(0)).toThrow(
    'Invalid sample ID in compressed TSDB head index',
  );
  expect(() =>
    (
      negative as unknown as { decodePage(page: MutableVarintPage): number[] }
    ).decodePage(negativePage),
  ).toThrow('Invalid sample ID in compressed TSDB head index');
});
