import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { type Label } from "../model/labels.js";
import {
  isNativeHistogramSample,
  type FloatSample,
  type Sample,
} from "../model/sample.js";
import { encodeNativeHistogramChunk } from "../tsdb/histogram-chunk.js";
import {
  encodePrometheusXor2Chunk,
  encodePrometheusXorChunk,
} from "../tsdb/prometheus-block.js";
import type { TimeSeriesDatabase } from "../tsdb/database.js";
import type { QueryExecutionContext } from "../storage/interfaces.js";
import {
  MAX_REMOTE_READ_RESPONSE_BYTES,
  createRemoteReadResponseBudget,
  maxChunksPerFrame,
  maxChunkSamples,
  maxRemoteReadFrameBytes,
  type RemoteReadQuery,
} from './read-types.js';
import {
  encodeLabel,
  querySeries,
  querySeriesAsync,
  remoteReadContext,
  type SeriesGroup,
} from './read-encode.js';
import {
  concatBuffersCooperatively,
  encodeVarint,
  encodeTag,
  encodeVarintField,
  encodeBytesField,
  crc32c,
  crc32cAsync,
  encodeBytesFieldAsync,
} from './read-wire.js';

export type EncodedChunk = Readonly<{
  minTime: number;
  maxTime: number;
  encoding: number;
  data: Buffer;
}>;

function* iterateChunks(
  samples: readonly Sample[],
  checkTimeout?: () => void,
): Generator<EncodedChunk> {
  for (let offset = 0; offset < samples.length;) {
    checkTimeout?.();
    const first = samples[offset];
    if (!first) {
      offset += 1;
      continue;
    }
    if (isNativeHistogramSample(first)) {
      const encoded = encodeNativeHistogramChunk(first);
      yield {
        minTime: first.timestamp,
        maxTime: first.timestamp,
        encoding: encoded.encoding,
        data: encoded.data,
      };
      offset += 1;
      continue;
    }
    const usesXor2 = first.startTimestamp !== undefined;
    let end = offset + 1;
    while (end < samples.length && end - offset < maxChunkSamples) {
      const next = samples[end];
      if (!next || isNativeHistogramSample(next) || (next.startTimestamp !== undefined) !== usesXor2) {break;}
      end += 1;
    }
    const floatSamples = samples.slice(offset, end) as readonly FloatSample[];
    yield {
      minTime: floatSamples[0]!.timestamp,
      maxTime: floatSamples.at(-1)!.timestamp,
      encoding: usesXor2 ? 4 : 1,
      data: usesXor2
        ? encodePrometheusXor2Chunk(floatSamples)
        : encodePrometheusXorChunk(floatSamples),
    };
    offset = end;
  }
}

export function chunkSeries(
  samples: readonly Sample[],
): readonly EncodedChunk[] {
  return Object.freeze([...iterateChunks(samples)]);
}

export function encodeRemoteChunk(chunk: EncodedChunk): Buffer {
  return Buffer.concat([
    encodeVarintField(1, chunk.minTime),
    encodeVarintField(2, chunk.maxTime),
    encodeVarintField(3, chunk.encoding),
    encodeBytesField(4, chunk.data),
  ]);
}

export function encodeChunkedSeries(labels: readonly Label[], chunks: readonly EncodedChunk[]): Buffer {
  return Buffer.concat([
    ...labels.map((label) => encodeBytesField(1, encodeLabel(label))),
    ...chunks.map((chunk) => encodeBytesField(2, encodeRemoteChunk(chunk))),
  ]);
}

function encodedBytesFieldSize(
  fieldNumber: number,
  valueLength: number,
): number {
  return encodeTag(fieldNumber, 2).length
    + encodeVarint(valueLength).length
    + valueLength;
}

function encodedStringFieldSize(fieldNumber: number, value: string): number {
  return encodedBytesFieldSize(fieldNumber, Buffer.byteLength(value));
}

function encodedLabelSize(label: Label): number {
  return encodedBytesFieldSize(
    1,
    encodedStringFieldSize(1, label.name)
      + encodedStringFieldSize(2, label.value),
  );
}

function encodedRemoteChunkSize(chunk: EncodedChunk): number {
  return encodeVarintField(1, chunk.minTime).length
    + encodeVarintField(2, chunk.maxTime).length
    + encodeVarintField(3, chunk.encoding).length
    + encodedBytesFieldSize(4, chunk.data.length);
}

function assertFrameSize(size: number): void {
  if (size > maxRemoteReadFrameBytes) {
    throw new RangeError(
      `Remote read frame exceeds its ${maxRemoteReadFrameBytes}-byte limit`,
    );
  }
}

export function frameChunkedResponse(message: Buffer): Buffer {
  assertFrameSize(message.length);
  const checksum = Buffer.allocUnsafe(4);
  checksum.writeUInt32BE(crc32c(message));
  return Buffer.concat([encodeVarint(message.length), checksum, message]);
}

export function encodeChunkFrame(series: SeriesGroup, chunks: readonly EncodedChunk[], queryIndex: number): Buffer {
  const queryIndexField = encodeVarintField(2, queryIndex);
  let groupedSize = 0;
  const assertGroupedSize = (): void => {
    assertFrameSize(
      encodedBytesFieldSize(1, groupedSize) + queryIndexField.length,
    );
  };
  for (const label of series.labels) {
    groupedSize += encodedLabelSize(label);
    assertGroupedSize();
  }
  for (const chunk of chunks) {
    groupedSize += encodedBytesFieldSize(2, encodedRemoteChunkSize(chunk));
    assertGroupedSize();
  }
  const grouped = encodeChunkedSeries(series.labels, chunks);
  const response = Buffer.concat([
    encodeBytesField(1, grouped),
    queryIndexField,
  ]);
  return frameChunkedResponse(response);
}

async function encodeLabelFieldAsync(
  label: Label,
  context: QueryExecutionContext,
): Promise<Buffer> {
  const encodedLabel = await concatBuffersCooperatively([
    await encodeBytesFieldAsync(1, Buffer.from(label.name, 'utf8'), context),
    await encodeBytesFieldAsync(2, Buffer.from(label.value, 'utf8'), context),
  ], context);
  return encodeBytesFieldAsync(1, encodedLabel, context);
}

async function encodeRemoteChunkFieldAsync(
  chunk: EncodedChunk,
  context: QueryExecutionContext,
): Promise<Buffer> {
  const encodedChunk = await concatBuffersCooperatively([
    encodeVarintField(1, chunk.minTime),
    encodeVarintField(2, chunk.maxTime),
    encodeVarintField(3, chunk.encoding),
    await encodeBytesFieldAsync(4, chunk.data, context),
  ], context);
  return encodeBytesFieldAsync(2, encodedChunk, context);
}

async function encodeChunkedSeriesAsync(
  labels: readonly Label[],
  chunks: readonly EncodedChunk[],
  context: QueryExecutionContext,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (let index = 0; index < labels.length; index += 1) {
    parts.push(await encodeLabelFieldAsync(labels[index]!, context));
    if ((index + 1) % 1_024 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
  for (const chunk of chunks) {
    parts.push(await encodeRemoteChunkFieldAsync(chunk, context));
    context.checkTimeout();
  }
  return concatBuffersCooperatively(parts, context);
}

async function encodeChunkFrameAsync(
  series: SeriesGroup,
  chunks: readonly EncodedChunk[],
  queryIndex: number,
  context: QueryExecutionContext,
): Promise<Buffer> {
  const queryIndexField = encodeVarintField(2, queryIndex);
  let groupedSize = 0;
  const assertGroupedSize = (): void => {
    assertFrameSize(
      encodedBytesFieldSize(1, groupedSize) + queryIndexField.length,
    );
  };
  for (const label of series.labels) {
    groupedSize += encodedLabelSize(label);
    assertGroupedSize();
  }
  for (const chunk of chunks) {
    groupedSize += encodedBytesFieldSize(2, encodedRemoteChunkSize(chunk));
    assertGroupedSize();
  }

  const grouped = await encodeChunkedSeriesAsync(
    series.labels, chunks, context,
  );
  const response = await concatBuffersCooperatively([
    await encodeBytesFieldAsync(1, grouped, context),
    queryIndexField,
  ], context);
  assertFrameSize(response.length);
  const checksum = Buffer.allocUnsafe(4);
  checksum.writeUInt32BE(await crc32cAsync(response, context));
  return concatBuffersCooperatively([
    encodeVarint(response.length),
    checksum,
    response,
  ], context);
}

export function* iterateRemoteReadChunkFrames(
  database: TimeSeriesDatabase,
  queries: readonly RemoteReadQuery[],
  externalLabels: Readonly<Record<string, string>>,
): Generator<Buffer> {
  let totalBytes = 0;
  const budget = createRemoteReadResponseBudget();
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex += 1) {
    const query = queries[queryIndex];
    if (!query) {continue;}
    for (const series of querySeries(
      database,
      query,
      externalLabels,
      budget,
      false,
    )) {
      let chunks: EncodedChunk[] = [];
      for (const chunk of iterateChunks(series.samples)) {
        chunks.push(chunk);
        if (chunks.length < maxChunksPerFrame) {
          continue;
        }
        const frame = encodeChunkFrame(series, chunks, queryIndex);
        chunks = [];
        totalBytes += frame.length;
        if (totalBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
          throw new RangeError(
            `Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} ` +
              'bytes',
          );
        }
        yield frame;
      }
      if (chunks.length > 0) {
        const frame = encodeChunkFrame(series, chunks, queryIndex);
        totalBytes += frame.length;
        if (totalBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
          throw new RangeError(
            `Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} `
              + 'bytes',
          );
        }
        yield frame;
      }
    }
  }
}

export async function* iterateChunksAsync(
  samples: readonly Sample[],
  context: QueryExecutionContext,
): AsyncGenerator<EncodedChunk> {
  let processed = 0;
  for (const chunk of iterateChunks(samples, () => context.checkTimeout())) {
    yield chunk;
    processed += 1;
    if (processed % 4_096 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
}

export async function* iterateRemoteReadChunkFramesAsync(
  database: TimeSeriesDatabase,
  queries: readonly RemoteReadQuery[],
  externalLabels: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const context = remoteReadContext(signal);
  let totalBytes = 0;
  const budget = createRemoteReadResponseBudget();
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex += 1) {
    const query = queries[queryIndex];
    if (!query) {continue;}
    const seriesResults = await querySeriesAsync(
      database, query, externalLabels, signal, budget, false,
    );
    for (const series of seriesResults) {
      const chunks: EncodedChunk[] = [];
      for await (const chunk of iterateChunksAsync(series.samples, context)) {
        chunks.push(chunk);
        if (chunks.length < maxChunksPerFrame) {continue;}
        const frame = await encodeChunkFrameAsync(
          series, chunks.splice(0), queryIndex, context,
        );
        totalBytes += frame.length;
        if (totalBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
          throw new RangeError(`Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} bytes`);
        }
        yield frame;
        await yieldToEventLoop();
        context.checkTimeout();
      }
      if (chunks.length > 0) {
        const frame = await encodeChunkFrameAsync(
          series, chunks, queryIndex, context,
        );
        totalBytes += frame.length;
        if (totalBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
          throw new RangeError(`Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} bytes`);
        }
        yield frame;
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
  }
}

export function encodeRemoteReadChunkFrames(
  database: TimeSeriesDatabase,
  queries: readonly RemoteReadQuery[],
  externalLabels: Readonly<Record<string, string>>,
): readonly Buffer[] {
  return Object.freeze([...iterateRemoteReadChunkFrames(database, queries, externalLabels)]);
}
