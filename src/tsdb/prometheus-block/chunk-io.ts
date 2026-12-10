import { closeSync, fstatSync, openSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { chunkSegmentHeaderSize, chunksMagic } from './index-cache.js';
import { readAt, readAtSync } from './chunk-decoding.js';
import { crc32cTable, crc32cUpdate, safeNumber } from './binary-format.js';

export const indexReadBufferBytes = 64 * 1024;

export const maxOpenChunkSegmentsPerRead = 32;

export const maxChunkReadWindowsPerRead = 8;

export type AsyncChunkSegment = Readonly<{
  file: FileHandle;
  size: number;
  readWindow?: ChunkSegmentReadWindow;
}>;

export class AsyncChunkSegmentReadCache {
  private readonly segments = new Map<number, AsyncChunkSegment>();
  private readonly readWindows: ChunkSegmentReadWindow[] = [];

  constructor(private readonly directory: string, private readonly useReadWindow = false) {}

  async get(segmentIndex: number): Promise<AsyncChunkSegment> {
    const cached = this.segments.get(segmentIndex);
    if (cached) {
      this.segments.delete(segmentIndex);
      this.segments.set(segmentIndex, cached);
      return this.attachReadWindow(segmentIndex, cached);
    }

    if (this.segments.size >= maxOpenChunkSegmentsPerRead) {
      const oldest = this.segments.entries().next();
      if (!oldest.done) {
        this.segments.delete(oldest.value[0]);
        await oldest.value[1].file.close();
      }
    }

    const filename = join(this.directory, 'chunks', String(segmentIndex + 1).padStart(6, '0'));
    const file = await open(filename, 'r');
    try {
      const information = await file.stat();
      const header = Buffer.allocUnsafe(chunkSegmentHeaderSize);
      if (information.size < chunkSegmentHeaderSize) {throw new TypeError(`Invalid Prometheus chunk segment ${filename}`);}
      await readAt(file, header, chunkSegmentHeaderSize, 0);
      if (header.readUInt32BE(0) !== chunksMagic || header[4] !== 1) {
        throw new TypeError(`Invalid Prometheus chunk segment ${filename}`);
      }
      const segment = Object.freeze({ file, size: information.size });
      this.segments.set(segmentIndex, segment);
      return this.attachReadWindow(segmentIndex, segment);
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    const segments = [...this.segments.values()];
    this.segments.clear();
    const results = await Promise.allSettled(segments.map(({ file }) => file.close()));
    const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length === 1) {throw errors[0];}
    if (errors.length > 1) {throw new AggregateError(errors, 'Unable to close Prometheus chunk segment files');}
  }

  private attachReadWindow(segmentIndex: number, segment: AsyncChunkSegment): AsyncChunkSegment {
    if (!this.useReadWindow || segment.readWindow) {return segment;}
    const attachedWindows = new Set([...this.segments.values()]
      .flatMap((candidate) => candidate.readWindow ? [candidate.readWindow] : []));
    let readWindow = this.readWindows.find((candidate) => !attachedWindows.has(candidate));
    if (!readWindow && this.readWindows.length < maxChunkReadWindowsPerRead) {
      readWindow = new ChunkSegmentReadWindow();
      this.readWindows.push(readWindow);
    }
    if (!readWindow) {
      for (const [candidateIndex, candidate] of this.segments) {
        if (candidateIndex === segmentIndex || !candidate.readWindow) {continue;}
        readWindow = candidate.readWindow;
        this.segments.set(candidateIndex, Object.freeze({ file: candidate.file, size: candidate.size }));
        break;
      }
    }
    if (!readWindow) {throw new Error('No Prometheus chunk read-ahead window is available');}
    const withWindow = Object.freeze({ ...segment, readWindow });
    this.segments.set(segmentIndex, withWindow);
    return withWindow;
  }
}

export class SyncChunkSegmentReadCache {
  private readonly segments = new Map<number, Readonly<{ fd: number; size: number }>>();

  constructor(private readonly directory: string) {}

  get(segmentIndex: number): Readonly<{ fd: number; size: number }> {
    const cached = this.segments.get(segmentIndex);
    if (cached) {
      this.segments.delete(segmentIndex);
      this.segments.set(segmentIndex, cached);
      return cached;
    }

    if (this.segments.size >= maxOpenChunkSegmentsPerRead) {
      const oldest = this.segments.entries().next();
      if (!oldest.done) {
        this.segments.delete(oldest.value[0]);
        closeSync(oldest.value[1].fd);
      }
    }

    const filename = join(this.directory, 'chunks', String(segmentIndex + 1).padStart(6, '0'));
    const fd = openSync(filename, 'r');
    try {
      const information = fstatSync(fd);
      const header = Buffer.allocUnsafe(chunkSegmentHeaderSize);
      if (information.size < chunkSegmentHeaderSize) {throw new TypeError(`Invalid Prometheus chunk segment ${filename}`);}
      readAtSync(fd, header, chunkSegmentHeaderSize, 0);
      if (header.readUInt32BE(0) !== chunksMagic || header[4] !== 1) {
        throw new TypeError(`Invalid Prometheus chunk segment ${filename}`);
      }
      const segment = Object.freeze({ fd, size: information.size });
      this.segments.set(segmentIndex, segment);
      return segment;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  close(): void {
    const fileDescriptors = [...this.segments.values()].map(({ fd }) => fd);
    this.segments.clear();
    const errors: unknown[] = [];
    for (const fd of fileDescriptors) {
      try {
        closeSync(fd);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) {throw errors[0];}
    if (errors.length > 1) {throw new AggregateError(errors, 'Unable to close Prometheus chunk segment files');}
  }
}

export class ChunkSegmentReadWindow {
  private start = -1;
  private length = 0;
  private file: FileHandle | undefined;
  private fileSize = 0;

  constructor(private readonly buffer = Buffer.allocUnsafe(indexReadBufferBytes)) {}

  async read(file: FileHandle, fileSize: number, offset: number, length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
      || offset < 0 || length < 0 || offset + length > fileSize) {
      throw new TypeError('Chunk record exceeds its segment');
    }
    if (length === 0) {return Buffer.alloc(0);}
    if (length > this.buffer.length) {
      const bytes = Buffer.allocUnsafe(length);
      await readAt(file, bytes, length, offset);
      return bytes;
    }
    if (this.file !== file || this.fileSize !== fileSize) {
      this.file = file;
      this.fileSize = fileSize;
      this.start = -1;
      this.length = 0;
    }
    if (offset < this.start || offset + length > this.start + this.length) {
      this.start = offset;
      this.length = Math.min(this.buffer.length, fileSize - offset);
      await readAt(file, this.buffer, this.length, this.start);
    }
    return this.buffer.subarray(offset - this.start, offset - this.start + length);
  }
}

export class FileRangeReader {
  private cursor: number;
  private bufferStart = -1;
  private bufferLength = 0;
  private checksumState = 0xffffffff;
  private readonly buffer: Buffer;

  constructor(
    private readonly file: FileHandle,
    start: number,
    private readonly end: number,
    private readonly context: string,
    buffer?: Buffer,
  ) {
    this.cursor = start;
    this.buffer = buffer ?? Buffer.allocUnsafe(indexReadBufferBytes);
  }

  get position(): number {
    return this.cursor;
  }

  get remaining(): number {
    return this.end - this.cursor;
  }

  get checksum(): number {
    return (this.checksumState ^ 0xffffffff) >>> 0;
  }

  resetChecksum(): void {
    this.checksumState = 0xffffffff;
  }

  seek(position: number): void {
    if (!Number.isSafeInteger(position) || position < this.cursor || position > this.end) {
      throw new RangeError('Invalid binary data position');
    }
    this.cursor = position;
  }

  private async refill(minimum: number): Promise<void> {
    if (!Number.isSafeInteger(minimum) || minimum < 0 || minimum > this.remaining) {
      throw new TypeError('Unexpected end of binary data');
    }
    if (this.cursor >= this.bufferStart
      && this.cursor + minimum <= this.bufferStart + this.bufferLength) {return;}
    this.bufferLength = Math.min(this.buffer.length, this.end - this.cursor);
    this.bufferStart = this.cursor;
    await readAt(this.file, this.buffer, this.bufferLength, this.bufferStart, this.context);
  }

  async readByte(): Promise<number> {
    await this.refill(1);
    const value = this.buffer[this.cursor - this.bufferStart]!;
    this.checksumState = crc32cTable[(this.checksumState ^ value) & 0xff]! ^ (this.checksumState >>> 8);
    this.cursor += 1;
    return value;
  }

  async readBE32(): Promise<number> {
    await this.refill(4);
    const offset = this.cursor - this.bufferStart;
    const value = this.buffer.readUInt32BE(offset);
    this.checksumState = crc32cUpdate(this.checksumState, this.buffer, offset, offset + 4);
    this.cursor += 4;
    return value;
  }

  async readBytes(length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) {
      throw new TypeError('Unexpected end of binary data');
    }
    if (length === 0) {return Buffer.alloc(0);}
    const bytes = Buffer.allocUnsafe(length);
    let copied = 0;
    while (copied < length) {
      await this.refill(1);
      const bufferOffset = this.cursor - this.bufferStart;
      const count = Math.min(length - copied, this.bufferLength - bufferOffset);
      this.checksumState = crc32cUpdate(this.checksumState, this.buffer, bufferOffset, bufferOffset + count);
      this.buffer.copy(bytes, copied, bufferOffset, bufferOffset + count);
      this.cursor += count;
      copied += count;
    }
    return bytes;
  }

  async readUvarintBigInt(): Promise<bigint> {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = await this.readByte();
      if (shift === 63n && byte > 1) {throw new TypeError('Unsigned varint exceeds 64 bits');}
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {return value;}
    }
  }

  async readUvarintNumber(): Promise<number> {
    return safeNumber(await this.readUvarintBigInt(), 'Unsigned varint');
  }

  async readVarintBigInt(): Promise<bigint> {
    const value = await this.readUvarintBigInt();
    return (value >> 1n) ^ (-(value & 1n));
  }
}
