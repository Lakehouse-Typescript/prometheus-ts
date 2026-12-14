import { type HeadSampleStore } from './head-sample-store.js';

const pageSize = 128;
const checkpointInterval = 16;

type MutablePage = Readonly<{
  kind: 'mutable';
  ids: number[];
  minTime: number;
  maxTime: number;
}>;

type PackedPage = Readonly<{
  kind: 'packed';
  count: number;
  ids: Uint32Array<ArrayBuffer>;
  minTime: number;
  maxTime: number;
}>;

type VarintPage = Readonly<{
  kind: 'varint';
  count: number;
  data: Uint8Array<ArrayBuffer>;
  offsets: Uint16Array<ArrayBuffer>;
  previousIds: BigInt64Array<ArrayBuffer>;
  minTime: number;
  maxTime: number;
}>;

type Page = MutablePage | PackedPage | VarintPage;

function packedPageBackingBytes(page: Page): number {
  if (page.kind === 'packed') {return page.ids.byteLength;}
  if (page.kind === 'varint') {
    return (
      page.data.byteLength +
      page.offsets.byteLength +
      page.previousIds.byteLength
    );
  }
  return 0;
}

type PackedCursor = {
  pageIndex: number;
  rowIndex: number;
  offset: number;
  id: bigint;
};

type RankCursor = {
  pageIndex: number;
  firstRank: number;
  endRank: number;
};

function writeUnsignedVarint(target: number[], value: bigint): void {
  let remaining = value;
  while (remaining >= 0x80n) {
    target.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  target.push(Number(remaining));
}

function writeSignedVarint(target: number[], value: bigint): void {
  writeUnsignedVarint(target, value >= 0n ? value << 1n : ((-value) << 1n) - 1n);
}

function readUnsignedVarint(data: Uint8Array<ArrayBuffer>, state: { offset: number }): bigint {
  let value = 0n;
  let shift = 0n;
  for (let byteIndex = 0; byteIndex < 10; byteIndex += 1) {
    const byte = data[state.offset++];
    if (byte === undefined) {throw new Error('Truncated compressed TSDB head index');}
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {return value;}
    shift += 7n;
  }
  throw new Error('Invalid compressed TSDB head index varint');
}

function readSignedVarint(data: Uint8Array<ArrayBuffer>, state: { offset: number }): bigint {
  const value = readUnsignedVarint(data, state);
  return (value & 1n) === 0n ? value >> 1n : -((value >> 1n) + 1n);
}

/** Timestamp-ordered references into the append-only sample store. */
export class HeadSampleIndex {
  static readonly pageSize = pageSize;

  private readonly pages: Page[] = [];
  private readonly pageStarts: number[] = [];
  private sampleCount = 0;
  private packedBackingBytesTotal = 0;
  private cursor: PackedCursor | undefined;
  private rankCursor: RankCursor | undefined;

  constructor(private readonly store: HeadSampleStore, initialIds: readonly number[] = []) {
    if (initialIds.length > pageSize) {throw new RangeError('Initial TSDB head index exceeds one page');}
    if (initialIds.length === 0) {return;}
    const ids = [...initialIds];
    let previousTimestamp: number | undefined;
    for (const id of ids) {
      const timestamp = this.timestampAt(id);
      if (previousTimestamp !== undefined && timestamp < previousTimestamp) {
        throw new RangeError('TSDB head index samples must be ordered by timestamp');
      }
      previousTimestamp = timestamp;
    }
    const firstTime = this.timestampAt(ids[0]!);
    const lastTime = this.timestampAt(ids.at(-1)!);
    const page = ids.length === pageSize
      ? this.packPage(ids)
      : this.mutablePage(ids, firstTime, lastTime);
    this.pages.push(page);
    this.packedBackingBytesTotal = packedPageBackingBytes(page);
    this.pageStarts.push(0);
    this.sampleCount = ids.length;
  }

  get length(): number {
    return this.sampleCount;
  }

  get packedBackingBytes(): number {
    return this.packedBackingBytesTotal;
  }

  sampleIndexAt(index: number): number | undefined {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.sampleCount) {return undefined;}
    const cursor = this.rankCursor;
    let pageIndex: number;
    if (cursor && index >= cursor.firstRank && index < cursor.endRank) {
      pageIndex = cursor.pageIndex;
    } else if (cursor && index === cursor.endRank
      && cursor.pageIndex + 1 < this.pages.length
      && this.pageStarts[cursor.pageIndex + 1] === index) {
      pageIndex = cursor.pageIndex + 1;
    } else {
      pageIndex = this.findPageByRank(index);
    }
    const page = this.pages[pageIndex]!;
    const firstRank = this.pageStarts[pageIndex]!;
    this.rankCursor = { pageIndex, firstRank, endRank: firstRank + this.pageCount(page) };
    return this.idAt(page, pageIndex, index - firstRank);
  }

  lowerBound(timestamp: number): number {
    let lowPage = 0;
    let highPage = this.pages.length;
    while (lowPage < highPage) {
      const middlePage = Math.floor((lowPage + highPage) / 2);
      if (this.pages[middlePage]!.maxTime < timestamp) {lowPage = middlePage + 1;}
      else {highPage = middlePage;}
    }
    if (lowPage === this.pages.length) {return this.sampleCount;}

    const page = this.pages[lowPage]!;
    if (page.minTime >= timestamp) {return this.pageStarts[lowPage]!;}
    let low = 0;
    let high = this.pageCount(page);
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const id = this.idAt(page, lowPage, middle);
      if (this.timestampAt(id) < timestamp) {low = middle + 1;}
      else {high = middle;}
    }
    return this.pageStarts[lowPage]! + low;
  }

  insert(position: number, id: number, timestamp: number): void {
    if (!Number.isSafeInteger(position) || position < 0 || position > this.sampleCount) {
      throw new RangeError('TSDB head index position is out of range');
    }
    if (!Number.isSafeInteger(id) || id < 0) {throw new RangeError('TSDB head sample ID must be non-negative');}
    if (!Number.isSafeInteger(timestamp)) {throw new RangeError('TSDB head sample timestamp must be a safe integer');}
    if (this.timestampAt(id) !== timestamp) {
      throw new RangeError('TSDB head index timestamp does not match sample');
    }
    if (position > 0) {
      const previousId = this.sampleIndexAt(position - 1)!;
      if (this.timestampAt(previousId) > timestamp) {
        throw new RangeError('TSDB head index insertion would break timestamp order');
      }
    }
    if (position < this.sampleCount) {
      const nextId = this.sampleIndexAt(position)!;
      if (this.timestampAt(nextId) < timestamp) {
        throw new RangeError('TSDB head index insertion would break timestamp order');
      }
    }

    if (position === this.sampleCount) {
      this.appendToTail(id, timestamp);
      this.sampleCount += 1;
      if (this.rankCursor?.pageIndex === this.pages.length - 1
        && this.rankCursor.endRank === this.sampleCount - 1) {
        this.rankCursor.endRank = this.sampleCount;
      }
      return;
    }

    this.cursor = undefined;
    this.rankCursor = undefined;
    const pageIndex = this.findPageByRank(position);
    const page = this.pages[pageIndex]!;
    const localPosition = position - this.pageStarts[pageIndex]!;
    const ids = this.decodePage(page);
    ids.splice(localPosition, 0, id);
    const replacementPages = ids.length <= pageSize
      ? [this.packPage(ids)]
      : [this.packPage(ids.slice(0, Math.floor(ids.length / 2))), this.packPage(ids.slice(Math.floor(ids.length / 2)))];
    this.packedBackingBytesTotal -= packedPageBackingBytes(page);
    for (const replacement of replacementPages) {
      this.packedBackingBytesTotal += packedPageBackingBytes(replacement);
    }
    this.pages.splice(pageIndex, 1, ...replacementPages);
    this.sampleCount += 1;
    this.rebuildPageStarts();
  }

  private appendToTail(id: number, timestamp: number): void {
    const lastIndex = this.pages.length - 1;
    const last = this.pages[lastIndex];
    if (last?.kind === 'mutable') {
      last.ids.push(id);
      const replacement = last.ids.length === pageSize
        ? this.packPage(last.ids)
        : this.mutablePage(last.ids, last.minTime, timestamp);
      this.packedBackingBytesTotal += packedPageBackingBytes(replacement);
      this.pages[lastIndex] = replacement;
      return;
    }
    const page = this.mutablePage([id], timestamp, timestamp);
    this.pages.push(page);
    this.pageStarts.push(this.sampleCount);
  }

  private mutablePage(ids: number[], minTime: number, maxTime: number): MutablePage {
    return Object.freeze({ kind: 'mutable', ids, minTime, maxTime });
  }

  private packPage(ids: readonly number[]): Page {
    if (ids.length === 0 || ids.length > pageSize) {throw new RangeError('TSDB head index pages must contain 1 to 128 IDs');}
    const minTime = this.timestampAt(ids[0]!);
    const maxTime = this.timestampAt(ids.at(-1)!);
    if (ids.every((id) => id <= 0xffff_ffff)) {
      const packedIds = new Uint32Array(ids.length);
      for (let index = 0; index < ids.length; index += 1) {
        packedIds[index] = ids[index]!;
      }
      return Object.freeze({
        kind: 'packed',
        count: ids.length,
        ids: packedIds,
        minTime,
        maxTime,
      });
    }

    const bytes: number[] = [];
    const checkpointCount = Math.ceil(ids.length / checkpointInterval);
    const offsets = new Uint16Array(checkpointCount);
    const previousIds = new BigInt64Array(checkpointCount);
    let previousId = 0n;

    for (let index = 0; index < ids.length; index += 1) {
      if (index % checkpointInterval === 0) {
        const checkpoint = Math.floor(index / checkpointInterval);
        offsets[checkpoint] = bytes.length;
        previousIds[checkpoint] = previousId;
      }
      const id = BigInt(ids[index]!);
      writeSignedVarint(bytes, id - previousId);
      previousId = id;
    }
    return Object.freeze({
      kind: 'varint',
      count: ids.length,
      data: Uint8Array.from(bytes),
      offsets,
      previousIds,
      minTime,
      maxTime,
    });
  }

  private decodePage(page: Page): number[] {
    if (page.kind === 'mutable') {return [...page.ids];}
    if (page.kind === 'packed') {return Array.from(page.ids);}
    const ids = new Array<number>(page.count);
    let index = 0;
    while (index < page.count) {
      const checkpoint = Math.floor(index / checkpointInterval);
      const firstIndex = checkpoint * checkpointInterval;
      const state = { offset: page.offsets[checkpoint]! };
      let previousId = page.previousIds[checkpoint]!;
      const checkpointEnd = Math.min(page.count, firstIndex + checkpointInterval);
      for (; index < checkpointEnd; index += 1) {
        previousId += readSignedVarint(page.data, state);
        const id = Number(previousId);
        if (!Number.isSafeInteger(id) || id < 0) {throw new Error('Invalid sample ID in compressed TSDB head index');}
        ids[index] = id;
      }
    }
    return ids;
  }

  private idAt(page: Page, pageIndex: number, index: number): number {
    if (page.kind === 'mutable') {return page.ids[index]!;}
    if (page.kind === 'packed') {return page.ids[index]!;}
    const cursor = this.cursor;
    if (cursor?.pageIndex === pageIndex && index >= cursor.rowIndex) {
      let id = cursor.id;
      const state = { offset: cursor.offset };
      for (let current = cursor.rowIndex + 1; current <= index; current += 1) {
        id += readSignedVarint(page.data, state);
      }
      this.cursor = { pageIndex, rowIndex: index, offset: state.offset, id };
      return this.safeSampleId(id);
    }
    const checkpoint = Math.floor(index / checkpointInterval);
    const firstIndex = checkpoint * checkpointInterval;
    const state = { offset: page.offsets[checkpoint]! };
    let id = page.previousIds[checkpoint]!;
    for (let current = firstIndex; current <= index; current += 1) {id += readSignedVarint(page.data, state);}
    this.cursor = { pageIndex, rowIndex: index, offset: state.offset, id };
    return this.safeSampleId(id);
  }

  private safeSampleId(id: bigint): number {
    const sampleId = Number(id);
    if (!Number.isSafeInteger(sampleId) || sampleId < 0) {
      throw new Error('Invalid sample ID in compressed TSDB head index');
    }
    return sampleId;
  }

  private timestampAt(id: number): number {
    const timestamp = this.store.timestampAt(id);
    if (timestamp === undefined) {throw new Error(`Missing sample ${id} in TSDB head index`);}
    return timestamp;
  }

  private pageCount(page: Page): number {
    return page.kind === 'mutable' ? page.ids.length : page.count;
  }

  private findPageByRank(rank: number): number {
    let low = 0;
    let high = this.pageStarts.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.pageStarts[middle]! <= rank) {low = middle + 1;}
      else {high = middle;}
    }
    return low - 1;
  }

  private rebuildPageStarts(): void {
    this.pageStarts.length = 0;
    let start = 0;
    for (const page of this.pages) {
      this.pageStarts.push(start);
      start += this.pageCount(page);
    }
  }
}
