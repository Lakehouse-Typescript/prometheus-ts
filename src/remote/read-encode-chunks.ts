import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { type Label } from "../model/labels.js";
import { isNativeHistogramSample, type FloatSample, type Sample } from "../model/sample.js";
import { encodeNativeHistogramChunk } from "../tsdb/histogram-chunk.js";
import { encodePrometheusXor2Chunk, encodePrometheusXorChunk } from "../tsdb/prometheus-block.js";
import type { TimeSeriesDatabase } from "../tsdb/database.js";
import type { QueryExecutionContext } from "../storage/interfaces.js";
import { MAX_REMOTE_READ_RESPONSE_BYTES, maxChunksPerFrame, maxChunkSamples, type RemoteReadQuery } from './read-types.js';
import { encodeLabel, querySeries, querySeriesAsync, remoteReadContext, type SeriesGroup } from './read-encode.js';
import { encodeVarint, encodeVarintField, encodeBytesField, crc32c } from './read-wire.js';

export type EncodedChunk = Readonly<{
  minTime: number;
  maxTime: number;
  encoding: number;
  data: Buffer;
}>;

export function chunkSeries(samples: readonly Sample[]): readonly EncodedChunk[] {
  const chunks: EncodedChunk[] = [];
  for (let offset = 0; offset < samples.length;) {
    const first = samples[offset];
    if (!first) {
      offset += 1;
      continue;
    }
    if (isNativeHistogramSample(first)) {
      const encoded = encodeNativeHistogramChunk(first);
      chunks.push({ minTime: first.timestamp, maxTime: first.timestamp, encoding: encoded.encoding, data: encoded.data });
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
    chunks.push({
      minTime: floatSamples[0]!.timestamp,
      maxTime: floatSamples.at(-1)!.timestamp,
      encoding: usesXor2 ? 4 : 1,
      data: usesXor2 ? encodePrometheusXor2Chunk(floatSamples) : encodePrometheusXorChunk(floatSamples),
    });
    offset = end;
  }
  return Object.freeze(chunks);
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

export function frameChunkedResponse(message: Buffer): Buffer {
  const checksum = Buffer.allocUnsafe(4);
  checksum.writeUInt32BE(crc32c(message));
  return Buffer.concat([encodeVarint(message.length), checksum, message]);
}

export function encodeChunkFrame(series: SeriesGroup, chunks: readonly EncodedChunk[], queryIndex: number): Buffer {
  const grouped = encodeChunkedSeries(series.labels, chunks);
  const response = Buffer.concat([
    encodeBytesField(1, grouped),
    encodeVarintField(2, queryIndex),
  ]);
  return frameChunkedResponse(response);
}

export function* iterateRemoteReadChunkFrames(
  database: TimeSeriesDatabase,
  queries: readonly RemoteReadQuery[],
  externalLabels: Readonly<Record<string, string>>,
): Generator<Buffer> {
  let totalBytes = 0;
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex += 1) {
    const query = queries[queryIndex];
    if (!query) {continue;}
    for (const series of querySeries(database, query, externalLabels)) {
      const chunks = chunkSeries(series.samples);
      for (let offset = 0; offset < chunks.length; offset += maxChunksPerFrame) {
        const frame = encodeChunkFrame(series, chunks.slice(offset, offset + maxChunksPerFrame), queryIndex);
        totalBytes += frame.length;
        if (totalBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
          throw new RangeError(`Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} bytes`);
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
  let offset = 0;
  let processed = 0;
  while (offset < samples.length) {
    context.checkTimeout();
    const first = samples[offset];
    if (!first) {
      offset += 1;
      continue;
    }
    if (isNativeHistogramSample(first)) {
      const encoded = encodeNativeHistogramChunk(first);
      yield { minTime: first.timestamp, maxTime: first.timestamp, encoding: encoded.encoding, data: encoded.data };
      offset += 1;
    } else {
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
        data: usesXor2 ? encodePrometheusXor2Chunk(floatSamples) : encodePrometheusXorChunk(floatSamples),
      };
      offset = end;
    }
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
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex += 1) {
    const query = queries[queryIndex];
    if (!query) {continue;}
    const seriesResults = await querySeriesAsync(database, query, externalLabels, signal);
    for (const series of seriesResults) {
      const chunks: EncodedChunk[] = [];
      for await (const chunk of iterateChunksAsync(series.samples, context)) {
        chunks.push(chunk);
        if (chunks.length < maxChunksPerFrame) {continue;}
        const frame = encodeChunkFrame(series, chunks.splice(0), queryIndex);
        totalBytes += frame.length;
        if (totalBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
          throw new RangeError(`Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} bytes`);
        }
        yield frame;
        await yieldToEventLoop();
        context.checkTimeout();
      }
      if (chunks.length > 0) {
        const frame = encodeChunkFrame(series, chunks, queryIndex);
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
