import { normalizeLabels, type Label } from "../model/labels.js";
import { createSample, type Sample, type TimeSeries } from "../model/sample.js";
import { decodeRemoteHistogramSample } from "./write-v2.js";
import { decodePrometheusChunk } from "../tsdb/prometheus-block.js";
import { decompressSnappyBlock, readField, readLengthDelimited, readSafeInt64, readString, readVarint, requireWireType, skipField, snappyBlockDecompressedLength, type RemoteWriteCursor } from "./write-v1.js";
import { maxQueriesPerRequest, maxRemoteReadSamples, maxRemoteReadSeries, maxRemoteReadFrameBytes, maxRemoteReadFrames, staleNaNBits, type RemoteReadQueryResults } from './read-types.js';
import { crc32c } from './read-wire.js';

export function readLabel(bytes: Buffer): Label {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let name = '';
  let value = '';
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      name = readString(bytes, cursor, 'Remote read label name');
    } else if (field.number === 2) {
      requireWireType(field, 2);
      value = readString(bytes, cursor, 'Remote read label value');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze({ name, value });
}

export function readSample(bytes: Buffer, labels: readonly Label[], onSampleDecoded?: (sample: Sample) => void): Sample {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let value = 0;
  let stale = false;
  let timestamp = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 1);
      if (cursor.offset + 8 > bytes.length) {throw new TypeError('Truncated remote read sample value');}
      stale = bytes.readBigUInt64LE(cursor.offset) === staleNaNBits;
      value = bytes.readDoubleLE(cursor.offset);
      cursor.offset += 8;
    } else if (field.number === 2) {
      requireWireType(field, 0);
      timestamp = readSafeInt64(bytes, cursor, 'Remote read sample timestamp');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  const sample = createSample({ labels, timestamp, value: stale ? Number.NaN : value, ...(stale ? { stale: true as const } : {}) });
  onSampleDecoded?.(sample);
  return sample;
}

export function readTimeSeries(bytes: Buffer, onSampleDecoded?: (sample: Sample) => void): TimeSeries {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labels: Label[] = [];
  const encodedSamples: Buffer[] = [];
  const encodedHistograms: Buffer[] = [];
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
  }
  const normalizedLabels = normalizeLabels(labels);
  const samples = [
    ...encodedSamples.map((sample) => readSample(sample, normalizedLabels, onSampleDecoded)),
    ...encodedHistograms.map((histogram) => {
      const sample = decodeRemoteHistogramSample(histogram, normalizedLabels);
      onSampleDecoded?.(sample);
      return sample;
    }),
  ].sort((left, right) => left.timestamp - right.timestamp);
  return Object.freeze({ labels: normalizedLabels, samples: Object.freeze(samples) });
}

export function readQueryResult(bytes: Buffer, onSampleDecoded?: (sample: Sample) => void): readonly TimeSeries[] {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const series: TimeSeries[] = [];
  let sampleCount = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      const item = readTimeSeries(readLengthDelimited(bytes, cursor, 'Remote read time series'), onSampleDecoded);
      series.push(item);
      sampleCount += item.samples.length;
      if (series.length > maxRemoteReadSeries || sampleCount > maxRemoteReadSamples) {
        throw new RangeError('Remote read response exceeds its series or sample limit');
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return Object.freeze(series);
}

export function decodeSamplesResponse(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded?: (sample: Sample) => void,
): RemoteReadQueryResults {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const results: (readonly TimeSeries[])[] = [];
  let sampleCount = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      const result = readQueryResult(readLengthDelimited(bytes, cursor, 'Remote read query result'), onSampleDecoded);
      results.push(result);
      sampleCount += result.reduce((total, series) => total + series.samples.length, 0);
      if (results.length > queryCount || sampleCount > maxRemoteReadSamples) {
        throw new RangeError('Remote read response exceeds its query or sample limit');
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  while (results.length < queryCount) {results.push(Object.freeze([]));}
  return Object.freeze(results);
}

export type EncodedRemoteChunk = Readonly<{ minTime: number; maxTime: number; encoding: number; data: Buffer }>;

export function readRemoteChunk(bytes: Buffer): EncodedRemoteChunk {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let minTime = 0;
  let maxTime = 0;
  let encoding = 0;
  let data: Buffer = Buffer.alloc(0);
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      minTime = readSafeInt64(bytes, cursor, 'Remote read chunk minimum timestamp');
    } else if (field.number === 2) {
      requireWireType(field, 0);
      maxTime = readSafeInt64(bytes, cursor, 'Remote read chunk maximum timestamp');
    } else if (field.number === 3) {
      requireWireType(field, 0);
      encoding = Number(readVarint(bytes, cursor, 'Remote read chunk encoding'));
    } else if (field.number === 4) {
      requireWireType(field, 2);
      data = readLengthDelimited(bytes, cursor, 'Remote read chunk data');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  if (minTime > maxTime || data.length === 0) {throw new TypeError('Remote read chunk has an invalid time range or empty data');}
  return Object.freeze({ minTime, maxTime, encoding, data });
}

export function readChunkedSeries(bytes: Buffer, onSampleDecoded?: (sample: Sample) => void): TimeSeries {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labels: Label[] = [];
  const chunks: EncodedRemoteChunk[] = [];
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
  }
  const normalizedLabels = normalizeLabels(labels);
  const samples: Sample[] = [];
  for (const chunk of chunks) {
    const decoded = decodePrometheusChunk(chunk.encoding, chunk.data, normalizedLabels);
    const first = decoded[0];
    const last = decoded.at(-1);
    if (!first || !last || first.timestamp !== chunk.minTime || last.timestamp !== chunk.maxTime) {
      throw new TypeError('Remote read chunk timestamps do not match the encoded samples');
    }
    for (const sample of decoded) {onSampleDecoded?.(sample);}
    samples.push(...decoded);
  }
  return Object.freeze({
    labels: normalizedLabels,
    samples: Object.freeze(samples.sort((left, right) => left.timestamp - right.timestamp)),
  });
}

export function readChunkedResponse(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded?: (sample: Sample) => void,
): Readonly<{ queryIndex: number; series: readonly TimeSeries[] }> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let queryIndex = 0;
  const series: TimeSeries[] = [];
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      series.push(readChunkedSeries(readLengthDelimited(bytes, cursor, 'Remote read chunked series'), onSampleDecoded));
    } else if (field.number === 2) {
      requireWireType(field, 0);
      const value = readVarint(bytes, cursor, 'Remote read query index');
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) {throw new RangeError('Remote read query index exceeds the safe integer range');}
      queryIndex = Number(value);
    } else {
      skipField(bytes, cursor, field.wireType);
    }
    if (series.length > maxRemoteReadSeries) {throw new RangeError('Remote read frame exceeds its series limit');}
  }
  if (queryIndex < 0 || queryIndex >= queryCount) {throw new RangeError('Remote read frame query index is out of range');}
  return Object.freeze({ queryIndex, series: Object.freeze(series) });
}

export function decodeChunkedResponse(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded?: (sample: Sample) => void,
): RemoteReadQueryResults {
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
    if (crc32c(frame) !== expectedChecksum) {throw new TypeError('Remote read frame checksum does not match');}
    const decoded = readChunkedResponse(frame, queryCount, onSampleDecoded);
    const target = results[decoded.queryIndex];
    for (const series of decoded.series) {target!.push(series);}
    seriesCounts[decoded.queryIndex] = seriesCounts[decoded.queryIndex]! + decoded.series.length;
    sampleCount += decoded.series.reduce((total, series) => total + series.samples.length, 0);
    frameCount += 1;
    if (frameCount > maxRemoteReadFrames || seriesCounts[decoded.queryIndex]! > maxRemoteReadSeries
      || sampleCount > maxRemoteReadSamples) {
      throw new RangeError('Remote read streamed response exceeds its frame, series, or sample limit');
    }
  }
  return Object.freeze(results.map((series) => Object.freeze(series)));
}

export function decodeRemoteReadResponse(
  body: Buffer,
  contentType: string | null,
  queryCount: number,
  reservePreparedQueryBytes?: (byteLength: number) => () => void,
  onSampleDecoded?: (sample: Sample) => void,
): RemoteReadQueryResults {
  if (!Number.isSafeInteger(queryCount) || queryCount < 0 || queryCount > maxQueriesPerRequest) {
    throw new RangeError('Remote read response query count is invalid');
  }
  if (contentType?.toLowerCase().includes('application/x-streamed-protobuf')) {
    return decodeChunkedResponse(body, queryCount, onSampleDecoded);
  }
  const release = reservePreparedQueryBytes?.(snappyBlockDecompressedLength(body)) ?? (() => undefined);
  try {
    return decodeSamplesResponse(decompressSnappyBlock(body), queryCount, onSampleDecoded);
  } finally {
    release();
  }
}
