import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32c, decompressRecord, fragmentHeaderSize, pageSize, PrometheusWalCorruptionError, segmentName, type ExtractedWalRecords } from './prometheus-wal-primitives.js';
import { syncDirectory } from './prometheus-wal-metadata.js';

type FragmentStep = Readonly<{ nextOffset: number }> | Readonly<{ pageComplete: true }> | Readonly<{ result: ExtractedWalRecords }>;

class FragmentRecordExtractor {
  private readonly records: Buffer[] = [];
  private readonly recordStarts: number[] = [];
  private readonly recordEnds: number[] = [];
  private currentParts: Buffer[] = [];
  private currentLength = 0;
  private currentCompression = 0;
  private currentRecordStart = 0;
  private validSize: number;

  constructor(
    private readonly bytes: Buffer,
    private readonly segmentPath: string,
    private readonly allowTruncatedTail: boolean,
    private readonly recoverCorruption: boolean,
  ) {
    this.validSize = bytes.length;
  }

  extract(): ExtractedWalRecords {
    try {
      for (let pageStart = 0; pageStart < this.bytes.length; pageStart += pageSize) {
        const result = this.readPage(pageStart);
        if (result) {return result;}
      }
      if (this.currentParts.length > 0) {this.finishIncompleteRecord();}
      return this.makeResult();
    } catch (error) {
      if (!this.recoverCorruption || !(error instanceof PrometheusWalCorruptionError)) {throw error;}
      return this.makeResult(error.offset, error.message);
    }
  }

  private readPage(pageStart: number): ExtractedWalRecords | undefined {
    const pageEnd = Math.min(pageStart + pageSize, this.bytes.length);
    let offset = pageStart;
    while (offset < pageEnd) {
      const step = this.readFragment(offset, pageStart, pageEnd);
      if ('result' in step) {return step.result;}
      if ('pageComplete' in step) {break;}
      offset = step.nextOffset;
    }
    return undefined;
  }

  private readFragment(offset: number, pageStart: number, pageEnd: number): FragmentStep {
    if (pageEnd - offset < fragmentHeaderSize) {return this.readShortTail(offset, pageStart, pageEnd);}
    const typeByte = this.bytes[offset]!;
    const fragmentType = typeByte & 0x07;
    if (fragmentType === 0) {return this.readPageTerminator(offset, pageStart, pageEnd);}
    if ((typeByte & 0xe0) !== 0) {this.throwCorruption(offset, 'WAL fragment has reserved flags');}
    return this.readFragmentPayload(offset, pageEnd, fragmentType, typeByte & 0x18);
  }

  private readShortTail(offset: number, pageStart: number, pageEnd: number): FragmentStep {
    const zeroTail = this.bytes.subarray(offset, pageEnd).every((byte) => byte === 0);
    if (zeroTail) {
      if (this.allowTruncatedTail && pageEnd < pageStart + pageSize) {return this.truncatedResult(offset);}
      return { pageComplete: true };
    }
    if (!this.allowTruncatedTail) {this.throwCorruption(offset, 'Truncated WAL fragment header');}
    return this.truncatedResult(offset);
  }

  private readPageTerminator(offset: number, pageStart: number, pageEnd: number): FragmentStep {
    if (!this.bytes.subarray(offset, pageEnd).every((byte) => byte === 0)) {
      this.throwCorruption(offset, 'WAL page terminator is followed by non-empty data');
    }
    if (this.allowTruncatedTail && pageEnd < pageStart + pageSize) {return this.truncatedResult(offset);}
    return { pageComplete: true };
  }

  private readFragmentPayload(offset: number, pageEnd: number, fragmentType: number, compression: number): FragmentStep {
    const length = this.bytes.readUInt16BE(offset + 1);
    const fragmentEnd = offset + fragmentHeaderSize + length;
    if (fragmentEnd > pageEnd) {
      if (!this.allowTruncatedTail) {this.throwCorruption(offset, 'WAL fragment crosses a page boundary');}
      return this.truncatedResult(offset);
    }
    const fragment = this.bytes.subarray(offset + fragmentHeaderSize, fragmentEnd);
    if (crc32c(fragment) !== this.bytes.readUInt32BE(offset + 3)) {
      if (this.allowTruncatedTail && fragmentEnd === this.bytes.length) {return this.truncatedResult(offset);}
      this.throwCorruption(offset, 'WAL fragment checksum mismatch');
    }
    this.validateFragmentSequence(offset, fragmentType, compression);
    this.currentParts.push(fragment);
    this.currentLength += fragment.length;
    if (fragmentType === 1 || fragmentType === 4) {this.finishRecord(fragmentEnd);}
    return { nextOffset: fragmentEnd };
  }

  private validateFragmentSequence(offset: number, fragmentType: number, compression: number): void {
    if (fragmentType === 1 || fragmentType === 2) {
      if (this.currentParts.length > 0) {
        throw new PrometheusWalCorruptionError(this.segmentPath, this.currentRecordStart,
          'WAL record starts before the previous record is complete');
      }
      this.currentRecordStart = offset;
      this.currentCompression = compression;
      return;
    }
    if (this.currentParts.length === 0) {
      throw new PrometheusWalCorruptionError(this.segmentPath, offset, 'WAL record continuation has no first fragment');
    }
    if (compression !== this.currentCompression) {
      throw new PrometheusWalCorruptionError(this.segmentPath, this.currentRecordStart,
        'WAL record fragments use different compression');
    }
  }

  private finishRecord(fragmentEnd: number): void {
    try {
      this.records.push(decompressRecord(Buffer.concat(this.currentParts, this.currentLength), this.currentCompression));
    } catch (error) {
      throw new PrometheusWalCorruptionError(this.segmentPath, this.currentRecordStart, error);
    }
    this.recordStarts.push(this.currentRecordStart);
    this.recordEnds.push(fragmentEnd);
    this.currentParts = [];
    this.currentLength = 0;
    this.currentCompression = 0;
    this.currentRecordStart = 0;
    this.validSize = fragmentEnd;
  }

  private finishIncompleteRecord(): void {
    if (!this.allowTruncatedTail) {
      throw new PrometheusWalCorruptionError(this.segmentPath, this.currentRecordStart, 'Incomplete WAL record at end of segment');
    }
    this.validSize = this.currentRecordStart;
  }

  private truncatedResult(offset: number): FragmentStep {
    this.validSize = this.currentParts.length > 0 ? this.currentRecordStart : offset;
    return { result: this.makeResult() };
  }

  private throwCorruption(offset: number, message: string): never {
    throw new PrometheusWalCorruptionError(
      this.segmentPath,
      this.currentParts.length > 0 ? this.currentRecordStart : offset,
      message,
    );
  }

  private makeResult(validSize = this.validSize, corruption?: string): ExtractedWalRecords {
    return {
      records: Object.freeze(this.records),
      recordStarts: Object.freeze(this.recordStarts),
      recordEnds: Object.freeze(this.recordEnds),
      validSize,
      ...(corruption === undefined ? {} : { corruption }),
    };
  }
}

export function extractFragmentRecords(
  bytes: Buffer,
  segmentPath: string,
  allowTruncatedTail: boolean,
  recoverCorruption = false,
): ExtractedWalRecords {
  return new FragmentRecordExtractor(bytes, segmentPath, allowTruncatedTail, recoverCorruption).extract();
}

export function parseSegmentIndex(name: string): number | undefined {
  if (!/^\d{6,}$/u.test(name) || name === '000000001') {return undefined;}
  const value = Number(name);
  return Number.isSafeInteger(value) ? value : undefined;
}

export async function segmentFiles(directory: string): Promise<readonly Readonly<{ path: string; index: number }>[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return Object.freeze([]);}
    throw error;
  }
  const files: { path: string; index: number }[] = [];
  const namesByIndex = new Map<number, string>();
  for (const entry of entries) {
    if (!entry.isFile()) {continue;}
    const index = parseSegmentIndex(entry.name);
    if (index === undefined) {continue;}
    const previousName = namesByIndex.get(index);
    if (previousName !== undefined) {
      throw new TypeError(`Multiple Prometheus WAL files use segment index ${index}: ${previousName} and ${entry.name}`);
    }
    namesByIndex.set(index, entry.name);
    files.push({ path: join(directory, entry.name), index });
  }
  files.sort((left, right) => left.index - right.index);
  return Object.freeze(files);
}

export async function checkpointDirectories(directory: string): Promise<readonly Readonly<{ path: string; index: number }>[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return Object.freeze([]);}
    throw error;
  }
  const checkpoints: { path: string; index: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {continue;}
    const match = entry.name.match(/^checkpoint\.(\d+)$/u);
    if (!match) {continue;}
    const index = Number(match[1]);
    if (Number.isSafeInteger(index)) {checkpoints.push({ path: join(directory, entry.name), index });}
  }
  checkpoints.sort((left, right) => left.index - right.index);
  return Object.freeze(checkpoints);
}

export async function normalizeWalSegmentNames(directory: string): Promise<void> {
  const segments = await segmentFiles(directory);
  let changed = false;
  for (const segment of segments) {
    const canonicalPath = join(directory, segmentName(segment.index));
    if (segment.path === canonicalPath) {continue;}
    await rename(segment.path, canonicalPath);
    changed = true;
  }
  if (changed) {await syncDirectory(directory);}
}

