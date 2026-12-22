import {
  labelsFingerprint,
  normalizeLabels,
  type Label,
} from "../model/labels.js";
import { createSample, type Sample, type TimeSeries } from "../model/sample.js";
import { decodeRemoteHistogramSample } from "./write-v2.js";
import { decodePrometheusChunk } from "../tsdb/prometheus-block.js";
import { decompressSnappyBlock, readField, readLengthDelimited, readSafeInt64, readString, readVarint, requireWireType, skipField, snappyBlockDecompressedLength, type RemoteWriteCursor } from "./write-v1.js";
import {
  MAX_REMOTE_READ_RESPONSE_BYTES,
  maxQueriesPerRequest,
  maxRemoteReadLabelsPerSeries,
  maxRemoteReadSamples,
  maxRemoteReadSeries,
  maxRemoteReadFrameBytes,
  maxRemoteReadFrames,
  staleNaNBits,
  createRemoteReadResponseBudget,
  type RemoteReadResponseBudget,
  type RemoteReadQueryResults,
} from './read-types.js';
import { crc32c } from './read-wire.js';
import { RemoteReadSeriesMerger } from './read-series-merge.js';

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

export function readTimeSeries(
  bytes: Buffer,
  onSampleDecoded?: (sample: Sample) => void,
  remainingLabelLimit = maxRemoteReadLabelsPerSeries,
  remainingSampleLimit = maxRemoteReadSamples,
): TimeSeries {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labels: Label[] = [];
  const encodedSamples: Buffer[] = [];
  const encodedHistograms: Buffer[] = [];
  const sampleLimit = Math.min(maxRemoteReadSamples, remainingSampleLimit);
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      if (
        labels.length >= maxRemoteReadLabelsPerSeries
        || labels.length >= remainingLabelLimit
      ) {
        throw new RangeError('Remote read series exceeds its label limit');
      }
      labels.push(readLabel(readLengthDelimited(bytes, cursor, 'Remote read series label')));
    } else if (field.number === 2) {
      requireWireType(field, 2);
      if (encodedSamples.length + encodedHistograms.length >= sampleLimit) {
        throw new RangeError('Remote read series exceeds its sample limit');
      }
      encodedSamples.push(readLengthDelimited(bytes, cursor, 'Remote read sample'));
    } else if (field.number === 4) {
      requireWireType(field, 2);
      if (encodedSamples.length + encodedHistograms.length >= sampleLimit) {
        throw new RangeError('Remote read series exceeds its sample limit');
      }
      encodedHistograms.push(readLengthDelimited(bytes, cursor, 'Remote read histogram'));
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  const normalizedLabels = normalizeLabels(labels);
  const samples = [
    ...encodedSamples.map((sample) => readSample(sample, normalizedLabels, onSampleDecoded)),
    ...encodedHistograms.map((histogram) => {
      const sample = decodeRemoteHistogramSample(
        histogram,
        normalizedLabels,
        false,
      );
      onSampleDecoded?.(sample);
      return sample;
    }),
  ].sort((left, right) => left.timestamp - right.timestamp);
  return Object.freeze({ labels: normalizedLabels, samples: Object.freeze(samples) });
}

export function readQueryResult(
  bytes: Buffer,
  onSampleDecoded?: (sample: Sample) => void,
  budget: RemoteReadResponseBudget = createRemoteReadResponseBudget(),
): readonly TimeSeries[] {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const series = new RemoteReadSeriesMerger();
  let seriesCount = 0;
  let sampleCount = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      if (budget.remainingSeries <= 0) {
        throw new RangeError('Remote read response exceeds its series limit');
      }
      const item = readTimeSeries(
        readLengthDelimited(bytes, cursor, 'Remote read time series'),
        onSampleDecoded,
        budget.remainingLabels,
        budget.remainingSamples,
      );
      budget.remainingSeries -= 1;
      budget.remainingLabels -= item.labels.length;
      budget.remainingSamples -= item.samples.length;
      series.add(item);
      seriesCount += 1;
      sampleCount += item.samples.length;
      if (seriesCount > maxRemoteReadSeries
        || sampleCount > maxRemoteReadSamples) {
        throw new RangeError('Remote read response exceeds its series or sample limit');
      }
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return series.finish();
}

export function decodeSamplesResponse(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded?: (sample: Sample) => void,
): RemoteReadQueryResults {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const results: (readonly TimeSeries[])[] = [];
  const budget = createRemoteReadResponseBudget();
  let sampleCount = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      const result = readQueryResult(
        readLengthDelimited(bytes, cursor, 'Remote read query result'),
        onSampleDecoded,
        budget,
      );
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

export function readChunkedSeries(
  bytes: Buffer,
  onSampleDecoded?: (sample: Sample) => void,
  remainingLabelLimit = maxRemoteReadLabelsPerSeries,
  remainingSampleLimit = maxRemoteReadSamples,
  onLabelsDecoded?: (labels: readonly Label[]) => void,
): TimeSeries {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labels: Label[] = [];
  const chunks: EncodedRemoteChunk[] = [];
  const sampleLimit = Math.min(maxRemoteReadSamples, remainingSampleLimit);
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      if (
        labels.length >= maxRemoteReadLabelsPerSeries
        || labels.length >= remainingLabelLimit
      ) {
        throw new RangeError(
          'Remote read chunked series exceeds its label limit',
        );
      }
      labels.push(readLabel(readLengthDelimited(bytes, cursor, 'Remote read chunked series label')));
    } else if (field.number === 2) {
      requireWireType(field, 2);
      if (chunks.length >= sampleLimit) {
        throw new RangeError(
          'Remote read chunked series exceeds its label or chunk limit',
        );
      }
      chunks.push(readRemoteChunk(readLengthDelimited(bytes, cursor, 'Remote read chunk')));
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  const normalizedLabels = normalizeLabels(labels);
  onLabelsDecoded?.(normalizedLabels);
  const samples: Sample[] = [];
  for (const chunk of chunks) {
    const remainingSampleLimit = sampleLimit - samples.length;
    const decoded = decodePrometheusChunk(
      chunk.encoding,
      chunk.data,
      normalizedLabels,
      remainingSampleLimit,
    );
    if (samples.length + decoded.length > sampleLimit) {
      throw new RangeError('Remote read response exceeds its sample limit');
    }
    const first = decoded[0];
    const last = decoded.at(-1);
    if (!first || !last || first.timestamp !== chunk.minTime || last.timestamp !== chunk.maxTime) {
      throw new TypeError('Remote read chunk timestamps do not match the encoded samples');
    }
    for (const sample of decoded) {
      onSampleDecoded?.(sample);
    }
    for (const sample of decoded) {
      samples.push(sample);
    }
  }
  return Object.freeze({
    labels: normalizedLabels,
    samples: Object.freeze(samples.sort((left, right) => left.timestamp - right.timestamp)),
  });
}

export function readEncodedChunkedResponse(
  bytes: Buffer,
  queryCount: number,
): Readonly<{ queryIndex: number; series: readonly Buffer[] }> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let queryIndex = 0;
  const series: Buffer[] = [];
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      if (series.length >= maxRemoteReadSeries) {
        throw new RangeError('Remote read frame exceeds its series limit');
      }
      series.push(readLengthDelimited(
        bytes, cursor, 'Remote read chunked series',
      ));
    } else if (field.number === 2) {
      requireWireType(field, 0);
      const value = readVarint(bytes, cursor, 'Remote read query index');
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) {throw new RangeError('Remote read query index exceeds the safe integer range');}
      queryIndex = Number(value);
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  if (queryIndex < 0 || queryIndex >= queryCount) {throw new RangeError('Remote read frame query index is out of range');}
  return Object.freeze({ queryIndex, series: Object.freeze(series) });
}

export function decodeChunkedResponse(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded?: (sample: Sample) => void,
): RemoteReadQueryResults {
  if (bytes.length > MAX_REMOTE_READ_RESPONSE_BYTES) {
    throw new RangeError(
      `Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} bytes`,
    );
  }
  const seriesByQuery: Map<
    string,
    { labels: TimeSeries['labels']; samples: Sample[] }
  >[] = Array.from({ length: queryCount }, () => new Map());
  const budget = createRemoteReadResponseBudget();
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
    const decoded = readEncodedChunkedResponse(frame, queryCount);
    const seriesMap = seriesByQuery[decoded.queryIndex]!;
    for (const encodedSeries of decoded.series) {
      seriesCounts[decoded.queryIndex] =
        seriesCounts[decoded.queryIndex]! + 1;
      if (seriesCounts[decoded.queryIndex]! > maxRemoteReadSeries) {
        throw new RangeError(
          'Remote read streamed response exceeds its frame, '
          + 'series, or sample limit',
        );
      }
      let accumulated:
        | { labels: TimeSeries['labels']; samples: Sample[] }
        | undefined;
      const series = readChunkedSeries(
        encodedSeries,
        onSampleDecoded,
        maxRemoteReadLabelsPerSeries,
        budget.remainingSamples,
        (labels) => {
          const key = labelsFingerprint(labels);
          accumulated = seriesMap.get(key);
          if (accumulated) {return;}
          if (budget.remainingSeries <= 0) {
            throw new RangeError(
              'Remote read response exceeds its series limit',
            );
          }
          if (labels.length > budget.remainingLabels) {
            throw new RangeError(
              'Remote read response exceeds its label limit',
            );
          }
          budget.remainingSeries -= 1;
          budget.remainingLabels -= labels.length;
          accumulated = { labels, samples: [] };
          seriesMap.set(key, accumulated);
        },
      );
      budget.remainingSamples -= series.samples.length;
      if (!accumulated) {
        throw new TypeError(
          'Remote read chunked series did not include labels',
        );
      }
      for (const sample of series.samples) {
        accumulated.samples.push(sample);
        sampleCount += 1;
      }
    }
    frameCount += 1;
    if (
      frameCount > maxRemoteReadFrames
      || sampleCount > maxRemoteReadSamples
    ) {
      throw new RangeError(
        'Remote read streamed response exceeds its frame, '
        + 'series, or sample limit',
      );
    }
  }
  return Object.freeze(seriesByQuery.map((seriesMap) => Object.freeze(
    [...seriesMap.values()].map((series) => Object.freeze({
      labels: series.labels,
      samples: Object.freeze(
        series.samples.sort((left, right) => left.timestamp - right.timestamp),
      ),
    })),
  )));
}

export function decodeRemoteReadResponse(
  body: Buffer,
  contentType: string | null,
  queryCount: number,
  reservePreparedQueryBytes?: (byteLength: number) => () => void,
  onSampleDecoded?: (sample: Sample) => void,
): RemoteReadQueryResults {
  if (body.length > MAX_REMOTE_READ_RESPONSE_BYTES) {
    throw new RangeError(
      `Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} bytes`,
    );
  }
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
