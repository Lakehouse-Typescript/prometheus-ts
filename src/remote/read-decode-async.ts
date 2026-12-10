import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { normalizeLabels, type Label } from "../model/labels.js";
import { type Sample, type TimeSeries } from "../model/sample.js";
import { decodeRemoteHistogramSample } from "./write-v2.js";
import { decodePrometheusChunkAsync } from "../tsdb/prometheus-block.js";
import type { QueryExecutionContext } from "../storage/interfaces.js";
import { sortCooperatively } from "../util/sort.js";
import { decompressSnappyBlockAsync, readField, readLengthDelimited, readVarint, requireWireType, skipField, snappyBlockDecompressedLength, type RemoteWriteCursor } from "./write-v1.js";
import { maxQueriesPerRequest, maxRemoteReadSamples, maxRemoteReadSeries, maxRemoteReadFrameBytes, maxRemoteReadFrames, type RemoteReadQueryResults } from './read-types.js';
import { crc32cTable } from './read-wire.js';
import { readLabel, readSample, readRemoteChunk, type EncodedRemoteChunk } from './read-decode.js';

export async function checkpointRemoteReadDecode(context?: QueryExecutionContext): Promise<void> {
  context?.checkTimeout();
  await yieldToEventLoop();
  context?.checkTimeout();
}

export async function readTimeSeriesAsync(
  bytes: Buffer,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
): Promise<TimeSeries> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labels: Label[] = [];
  const encodedSamples: Buffer[] = [];
  const encodedHistograms: Buffer[] = [];
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      labels.push(readLabel(readLengthDelimited(bytes, cursor, 'Remote read series label')));
    } else if (field.number === 2) {
      requireWireType(field, 2);
      encodedSamples.push(readLengthDelimited(bytes, cursor, 'Remote read sample'));
    } else if (field.number === 4) {
      requireWireType(field, 2);
      encodedHistograms.push(readLengthDelimited(bytes, cursor, 'Remote read histogram'));
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    if (labels.length > 10_000 || encodedSamples.length + encodedHistograms.length > maxRemoteReadSamples) {
      throw new RangeError('Remote read series exceeds its sample or label limit');
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteReadDecode(context);}
  }

  const normalizedLabels = normalizeLabels(labels);
  const samples: Sample[] = [];
  let processedSamples = 0;
  for (const encodedSample of encodedSamples) {
    samples.push(readSample(encodedSample, normalizedLabels, onSampleDecoded));
    processedSamples += 1;
    if (processedSamples % 4_096 === 0) {await checkpointRemoteReadDecode(context);}
  }
  for (const encodedHistogram of encodedHistograms) {
    const sample = decodeRemoteHistogramSample(encodedHistogram, normalizedLabels);
    onSampleDecoded?.(sample);
    samples.push(sample);
    processedSamples += 1;
    if (processedSamples % 4_096 === 0) {await checkpointRemoteReadDecode(context);}
  }
  await sortCooperatively(samples, (left, right) => left.timestamp - right.timestamp, context?.checkTimeout);
  return Object.freeze({ labels: normalizedLabels, samples: Object.freeze(samples) });
}

export async function readQueryResultAsync(
  bytes: Buffer,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
): Promise<readonly TimeSeries[]> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const series: TimeSeries[] = [];
  let sampleCount = 0;
  let processedSeries = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      const item = await readTimeSeriesAsync(
        readLengthDelimited(bytes, cursor, 'Remote read time series'),
        onSampleDecoded,
        context,
      );
      series.push(item);
      sampleCount += item.samples.length;
      if (series.length > maxRemoteReadSeries || sampleCount > maxRemoteReadSamples) {
        throw new RangeError('Remote read response exceeds its series or sample limit');
      }
      processedSeries += 1;
      if (processedSeries % 512 === 0) {await checkpointRemoteReadDecode(context);}
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteReadDecode(context);}
  }
  return Object.freeze(series);
}

export async function decodeSamplesResponseAsync(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
): Promise<RemoteReadQueryResults> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const results: (readonly TimeSeries[])[] = [];
  let sampleCount = 0;
  let processedResults = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      const result = await readQueryResultAsync(
        readLengthDelimited(bytes, cursor, 'Remote read query result'),
        onSampleDecoded,
        context,
      );
      results.push(result);
      sampleCount += result.reduce((total, series) => total + series.samples.length, 0);
      if (results.length > queryCount || sampleCount > maxRemoteReadSamples) {
        throw new RangeError('Remote read response exceeds its query or sample limit');
      }
      processedResults += 1;
      if (processedResults % 512 === 0) {await checkpointRemoteReadDecode(context);}
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteReadDecode(context);}
  }
  while (results.length < queryCount) {results.push(Object.freeze([]));}
  context?.checkTimeout(true);
  return Object.freeze(results);
}

export async function crc32cAsync(bytes: Buffer, context?: QueryExecutionContext): Promise<number> {
  let crc = 0xffff_ffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = crc32cTable[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
    if (index > 0 && index % 1_048_576 === 0) {await checkpointRemoteReadDecode(context);}
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

export async function readChunkedSeriesAsync(
  bytes: Buffer,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
): Promise<TimeSeries> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labels: Label[] = [];
  const chunks: EncodedRemoteChunk[] = [];
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      labels.push(readLabel(readLengthDelimited(bytes, cursor, 'Remote read chunked series label')));
    } else if (field.number === 2) {
      requireWireType(field, 2);
      chunks.push(readRemoteChunk(readLengthDelimited(bytes, cursor, 'Remote read chunk')));
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    if (labels.length > 10_000 || chunks.length > maxRemoteReadSamples) {
      throw new RangeError('Remote read chunked series exceeds its label or chunk limit');
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteReadDecode(context);}
  }

  const normalizedLabels = normalizeLabels(labels);
  const samples: Sample[] = [];
  let samplesSinceYield = 0;
  let processedChunks = 0;
  for (const chunk of chunks) {
    const decoded = await decodePrometheusChunkAsync(
      chunk.encoding,
      chunk.data,
      normalizedLabels,
      onSampleDecoded,
      context?.checkTimeout,
    );
    const first = decoded[0];
    const last = decoded.at(-1);
    if (!first || !last || first.timestamp !== chunk.minTime || last.timestamp !== chunk.maxTime) {
      throw new TypeError('Remote read chunk timestamps do not match the encoded samples');
    }
    for (const sample of decoded) {
      samples.push(sample);
      samplesSinceYield += 1;
      if (samplesSinceYield >= 4_096) {
        await checkpointRemoteReadDecode(context);
        samplesSinceYield = 0;
      }
    }
    processedChunks += 1;
    if (processedChunks % 32 === 0 && samplesSinceYield > 0) {
      await checkpointRemoteReadDecode(context);
      samplesSinceYield = 0;
    }
  }
  await sortCooperatively(samples, (left, right) => left.timestamp - right.timestamp, context?.checkTimeout);
  return Object.freeze({ labels: normalizedLabels, samples: Object.freeze(samples) });
}

export async function readChunkedResponseAsync(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
): Promise<Readonly<{ queryIndex: number; series: readonly TimeSeries[] }>> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let queryIndex = 0;
  const series: TimeSeries[] = [];
  let processedSeries = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      series.push(await readChunkedSeriesAsync(
        readLengthDelimited(bytes, cursor, 'Remote read chunked series'),
        onSampleDecoded,
        context,
      ));
      processedSeries += 1;
      if (series.length > maxRemoteReadSeries) {throw new RangeError('Remote read frame exceeds its series limit');}
      if (processedSeries % 512 === 0) {await checkpointRemoteReadDecode(context);}
    } else if (field.number === 2) {
      requireWireType(field, 0);
      const value = readVarint(bytes, cursor, 'Remote read query index');
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) {throw new RangeError('Remote read query index exceeds the safe integer range');}
      queryIndex = Number(value);
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteReadDecode(context);}
  }
  if (queryIndex < 0 || queryIndex >= queryCount) {throw new RangeError('Remote read frame query index is out of range');}
  return Object.freeze({ queryIndex, series: Object.freeze(series) });
}

export async function decodeChunkedResponseAsync(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
): Promise<RemoteReadQueryResults> {
  const results: TimeSeries[][] = Array.from({ length: queryCount }, () => []);
  const seriesCounts = new Array<number>(queryCount).fill(0);
  const cursor: RemoteWriteCursor = { offset: 0 };
  let frameCount = 0;
  let sampleCount = 0;
  while (cursor.offset < bytes.length) {
    const frameLengthValue = readVarint(bytes, cursor, 'Remote read frame length');
    if (frameLengthValue > BigInt(maxRemoteReadFrameBytes)) {throw new RangeError('Remote read frame exceeds its byte limit');}
    const frameLength = Number(frameLengthValue);
    if (cursor.offset + 4 + frameLength > bytes.length) {throw new TypeError('Truncated remote read frame');}
    const expectedChecksum = bytes.readUInt32BE(cursor.offset);
    cursor.offset += 4;
    const frame = bytes.subarray(cursor.offset, cursor.offset + frameLength);
    cursor.offset += frameLength;
    if (await crc32cAsync(frame, context) !== expectedChecksum) {throw new TypeError('Remote read frame checksum does not match');}
    const decoded = await readChunkedResponseAsync(frame, queryCount, onSampleDecoded, context);
    const target = results[decoded.queryIndex]!;
    let processedSeries = 0;
    for (const series of decoded.series) {
      target.push(series);
      sampleCount += series.samples.length;
      processedSeries += 1;
      if (processedSeries % 512 === 0) {await checkpointRemoteReadDecode(context);}
    }
    seriesCounts[decoded.queryIndex] = seriesCounts[decoded.queryIndex]! + decoded.series.length;
    frameCount += 1;
    if (frameCount > maxRemoteReadFrames || seriesCounts[decoded.queryIndex]! > maxRemoteReadSeries
      || sampleCount > maxRemoteReadSamples) {
      throw new RangeError('Remote read streamed response exceeds its frame, series, or sample limit');
    }
    if (frameCount % 64 === 0) {await checkpointRemoteReadDecode(context);}
  }
  context?.checkTimeout(true);
  return Object.freeze(results.map((series) => Object.freeze(series)));
}

export async function decodeRemoteReadResponseAsync(
  body: Buffer,
  contentType: string | null,
  queryCount: number,
  reservePreparedQueryBytes?: (byteLength: number) => () => void,
  onSampleDecoded?: (sample: Sample) => void,
  context?: QueryExecutionContext,
): Promise<RemoteReadQueryResults> {
  if (!Number.isSafeInteger(queryCount) || queryCount < 0 || queryCount > maxQueriesPerRequest) {
    throw new RangeError('Remote read response query count is invalid');
  }
  context?.checkTimeout(true);
  if (contentType?.toLowerCase().includes('application/x-streamed-protobuf')) {
    return decodeChunkedResponseAsync(body, queryCount, onSampleDecoded, context);
  }
  const release = reservePreparedQueryBytes?.(snappyBlockDecompressedLength(body)) ?? (() => undefined);
  try {
    const decompressed = await decompressSnappyBlockAsync(body, context?.checkTimeout);
    return await decodeSamplesResponseAsync(decompressed, queryCount, onSampleDecoded, context);
  } finally {
    release();
  }
}
