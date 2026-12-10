import type { FileHandle } from 'node:fs/promises';
import type { Label } from '../../model/labels.js';
import type { Sample } from '../../model/sample.js';
import { readAt, decodePrometheusChunk, readAtSync } from './chunk-decoding.js';
import { BinaryReader, verifyChecksum, safeNumber } from './binary-format.js';
import { chunkSegmentHeaderSize } from './index-cache.js';
import type { ChunkSegmentReadWindow } from './chunk-io.js';

export type DecodedChunkRecord = Readonly<{
  samples: readonly Sample[];
  encoding: number;
  dataBytes: number;
  recordBytes: number;
}>;

export function decodeChunkRecordDetails(
  record: Buffer,
  expectedChunkLength: number,
  labels: readonly Label[],
): DecodedChunkRecord {
  const reader = new BinaryReader(record);
  const decodedLength = reader.readUvarintNumber();
  const encoding = reader.readByte();
  const chunkData = reader.readBytes(decodedLength);
  const checksum = reader.readBE32();
  if (reader.remaining !== 0 || decodedLength !== expectedChunkLength) {
    throw new TypeError('Invalid Prometheus chunk record length');
  }
  const checksumInput = Buffer.allocUnsafe(chunkData.length + 1);
  checksumInput[0] = encoding;
  chunkData.copy(checksumInput, 1);
  verifyChecksum(checksumInput, checksum, 'Prometheus chunk');
  return Object.freeze({
    samples: decodePrometheusChunk(encoding, chunkData, labels),
    encoding,
    dataBytes: chunkData.length,
    recordBytes: record.length,
  });
}

export function decodeChunkRecord(record: Buffer, expectedChunkLength: number, labels: readonly Label[]): readonly Sample[] {
  return decodeChunkRecordDetails(record, expectedChunkLength, labels).samples;
}

export function chunkRecordLength(prefix: Buffer, fileSize: number, offset: number): Readonly<{ chunkLength: number; recordLength: number }> {
  if (offset < chunkSegmentHeaderSize || offset >= fileSize) {throw new TypeError('Chunk reference is outside its segment');}
  const prefixLength = Math.min(10, fileSize - offset);
  let encodedLength = 0n;
  let varintBytes = 0;
  let complete = false;
  for (; varintBytes < prefixLength; varintBytes += 1) {
    const byte = prefix[varintBytes]!;
    if (varintBytes === 9 && byte > 1) {throw new TypeError('Unsigned varint exceeds 64 bits');}
    encodedLength |= BigInt(byte & 0x7f) << BigInt(varintBytes * 7);
    if ((byte & 0x80) === 0) {
      varintBytes += 1;
      complete = true;
      break;
    }
  }
  if (!complete) {throw new TypeError('Invalid Prometheus chunk length varint');}
  const chunkLength = safeNumber(encodedLength, 'Prometheus chunk length');
  const recordLength = varintBytes + 1 + chunkLength + 4;
  if (!Number.isSafeInteger(recordLength) || offset + recordLength > fileSize) {
    throw new TypeError('Prometheus chunk record exceeds its segment');
  }
  return Object.freeze({ chunkLength, recordLength });
}

export async function readChunkRecord(
  file: FileHandle,
  fileSize: number,
  offset: number,
  labels: readonly Label[],
  readWindow?: ChunkSegmentReadWindow,
): Promise<readonly Sample[]> {
  const prefixLength = Math.min(10, fileSize - offset);
  const prefix = readWindow
    ? await readWindow.read(file, fileSize, offset, prefixLength)
    : Buffer.allocUnsafe(prefixLength);
  if (!readWindow) {await readAt(file, prefix, prefixLength, offset);}
  const { chunkLength, recordLength } = chunkRecordLength(prefix, fileSize, offset);
  const record = readWindow
    ? await readWindow.read(file, fileSize, offset, recordLength)
    : Buffer.allocUnsafe(recordLength);
  if (!readWindow) {await readAt(file, record, recordLength, offset);}
  return decodeChunkRecord(record, chunkLength, labels);
}

export async function readChunkRecordDetails(
  file: FileHandle,
  fileSize: number,
  offset: number,
  labels: readonly Label[],
): Promise<DecodedChunkRecord> {
  if (offset < chunkSegmentHeaderSize || offset >= fileSize) {throw new TypeError('Chunk reference is outside its segment');}
  const prefixLength = Math.min(10, fileSize - offset);
  const prefix = Buffer.allocUnsafe(prefixLength);
  await readAt(file, prefix, prefixLength, offset);
  const { chunkLength, recordLength } = chunkRecordLength(prefix, fileSize, offset);
  const record = Buffer.allocUnsafe(recordLength);
  await readAt(file, record, recordLength, offset);
  return decodeChunkRecordDetails(record, chunkLength, labels);
}

export function readChunkRecordSync(
  fd: number,
  fileSize: number,
  offset: number,
  labels: readonly Label[],
): readonly Sample[] {
  if (offset < chunkSegmentHeaderSize || offset >= fileSize) {throw new TypeError('Chunk reference is outside its segment');}
  const prefixLength = Math.min(10, fileSize - offset);
  const prefix = Buffer.allocUnsafe(prefixLength);
  readAtSync(fd, prefix, prefixLength, offset);
  const { chunkLength, recordLength } = chunkRecordLength(prefix, fileSize, offset);
  const record = Buffer.allocUnsafe(recordLength);
  readAtSync(fd, record, recordLength, offset);
  return decodeChunkRecord(record, chunkLength, labels);
}
