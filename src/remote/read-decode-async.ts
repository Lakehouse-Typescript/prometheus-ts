import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  labelsFingerprint,
  normalizeLabels,
  type Label,
} from "../model/labels.js";
import { type Sample, type TimeSeries } from "../model/sample.js";
import { decodeRemoteHistogramSample } from "./write-v2.js";
import { decodePrometheusChunkAsync } from "../tsdb/prometheus-block.js";
import type { QueryExecutionContext } from "../storage/interfaces.js";
import { sortCooperatively } from "../util/sort.js";
import { decompressSnappyBlockAsync, readField, readLengthDelimited, readVarint, requireWireType, skipField, snappyBlockDecompressedLength, type RemoteWriteCursor } from "./write-v1.js";
import {
  MAX_REMOTE_READ_RESPONSE_BYTES,
  createRemoteReadResponseBudget,
  maxQueriesPerRequest,
  maxRemoteReadLabelsPerSeries,
  maxRemoteReadSamples,
  maxRemoteReadSeries,
  maxRemoteReadFrameBytes,
  maxRemoteReadFrames,
  type RemoteReadResponseBudget,
  type RemoteReadQueryResults,
} from './read-types.js';
import { crc32cAsync } from './read-wire.js';
import { RemoteReadSeriesMerger } from './read-series-merge.js';
import {
  readLabel,
  readSample,
  readRemoteChunk,
  type EncodedRemoteChunk,
} from './read-decode.js';

export async function checkpointRemoteReadDecode(context?: QueryExecutionContext): Promise<void> {
  context?.checkTimeout();
  await yieldToEventLoop();
  context?.checkTimeout();
}

export async function readTimeSeriesAsync(
  bytes: Buffer,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
  remainingLabelLimit = maxRemoteReadLabelsPerSeries,
  remainingSampleLimit = maxRemoteReadSamples,
): Promise<TimeSeries> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labels: Label[] = [];
  const encodedSamples: Buffer[] = [];
  const encodedHistograms: Buffer[] = [];
  const sampleLimit = Math.min(maxRemoteReadSamples, remainingSampleLimit);
  let processedFields = 0;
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
    const sample = decodeRemoteHistogramSample(
      encodedHistogram,
      normalizedLabels,
      false,
    );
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
  budget: RemoteReadResponseBudget = createRemoteReadResponseBudget(),
): Promise<readonly TimeSeries[]> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const series = new RemoteReadSeriesMerger();
  let sampleCount = 0;
  let processedSeries = 0;
  let processedFields = 0;
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 2);
      if (budget.remainingSeries <= 0) {
        throw new RangeError('Remote read response exceeds its series limit');
      }
      const item = await readTimeSeriesAsync(
        readLengthDelimited(bytes, cursor, 'Remote read time series'),
        onSampleDecoded,
        context,
        budget.remainingLabels,
        budget.remainingSamples,
      );
      budget.remainingSeries -= 1;
      budget.remainingLabels -= item.labels.length;
      budget.remainingSamples -= item.samples.length;
      series.add(item);
      sampleCount += item.samples.length;
      if (processedSeries >= maxRemoteReadSeries
        || sampleCount > maxRemoteReadSamples) {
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
  return series.finishAsync(context?.checkTimeout);
}

export async function decodeSamplesResponseAsync(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
): Promise<RemoteReadQueryResults> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const results: (readonly TimeSeries[])[] = [];
  const budget = createRemoteReadResponseBudget();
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
        budget,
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

export async function readChunkedSeriesAsync(
  bytes: Buffer,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
  remainingLabelLimit = maxRemoteReadLabelsPerSeries,
  remainingSampleLimit = maxRemoteReadSamples,
  onLabelsDecoded?: (labels: readonly Label[]) => void,
): Promise<TimeSeries> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  const labels: Label[] = [];
  const chunks: EncodedRemoteChunk[] = [];
  const sampleLimit = Math.min(maxRemoteReadSamples, remainingSampleLimit);
  let processedFields = 0;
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
    processedFields += 1;
    if (processedFields % 4_096 === 0) {await checkpointRemoteReadDecode(context);}
  }

  const normalizedLabels = normalizeLabels(labels);
  onLabelsDecoded?.(normalizedLabels);
  const samples: Sample[] = [];
  let samplesSinceYield = 0;
  let processedChunks = 0;
  for (const chunk of chunks) {
    const remainingSampleLimit = sampleLimit - samples.length;
    const decoded = await decodePrometheusChunkAsync(
      chunk.encoding,
      chunk.data,
      normalizedLabels,
      undefined,
      context?.checkTimeout,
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
  context?: QueryExecutionContext,
): Promise<Readonly<{ queryIndex: number; series: readonly Buffer[] }>> {
  const cursor: RemoteWriteCursor = { offset: 0 };
  let queryIndex = 0;
  const series: Buffer[] = [];
  let processedSeries = 0;
  let processedFields = 0;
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
      processedSeries += 1;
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

async function accumulateChunkedSeries(
  encodedSeries: Buffer,
  seriesMap: Map<string, { labels: TimeSeries['labels']; samples: Sample[] }>,
  budget: RemoteReadResponseBudget,
  progress: { processedSamples: number },
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context: QueryExecutionContext | undefined,
): Promise<number> {
  let accumulated:
    | { labels: TimeSeries['labels']; samples: Sample[] }
    | undefined;
  const series = await readChunkedSeriesAsync(
    encodedSeries,
    onSampleDecoded,
    context,
    maxRemoteReadLabelsPerSeries,
    budget.remainingSamples,
    (labels) => {
      const key = labelsFingerprint(labels);
      accumulated = seriesMap.get(key);
      if (accumulated) {return;}
      if (budget.remainingSeries <= 0) {
        throw new RangeError('Remote read response exceeds its series limit');
      }
      if (labels.length > budget.remainingLabels) {
        throw new RangeError('Remote read response exceeds its label limit');
      }
      budget.remainingSeries -= 1;
      budget.remainingLabels -= labels.length;
      accumulated = { labels, samples: [] };
      seriesMap.set(key, accumulated);
    },
  );
  budget.remainingSamples -= series.samples.length;
  if (!accumulated) {
    throw new TypeError('Remote read chunked series did not include labels');
  }
  for (const sample of series.samples) {
    accumulated.samples.push(sample);
    progress.processedSamples += 1;
    if (progress.processedSamples % 4_096 === 0) {
      await checkpointRemoteReadDecode(context);
    }
  }
  return series.samples.length;
}

export async function decodeChunkedResponseAsync(
  bytes: Buffer,
  queryCount: number,
  onSampleDecoded: ((sample: Sample) => void) | undefined,
  context?: QueryExecutionContext,
): Promise<RemoteReadQueryResults> {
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
  const progress = { processedSamples: 0 };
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
    const decoded = await readChunkedResponseAsync(
      frame, queryCount, context,
    );
    const seriesMap = seriesByQuery[decoded.queryIndex]!;
    let processedSeries = 0;
    for (const encodedSeries of decoded.series) {
      seriesCounts[decoded.queryIndex] =
        seriesCounts[decoded.queryIndex]! + 1;
      if (seriesCounts[decoded.queryIndex]! > maxRemoteReadSeries) {
        throw new RangeError(
          'Remote read streamed response exceeds its frame, '
          + 'series, or sample limit',
        );
      }
      sampleCount += await accumulateChunkedSeries(
        encodedSeries,
        seriesMap,
        budget,
        progress,
        onSampleDecoded,
        context,
      );
      processedSeries += 1;
      if (processedSeries % 512 === 0) {await checkpointRemoteReadDecode(context);}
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
    if (frameCount % 64 === 0) {await checkpointRemoteReadDecode(context);}
  }
  context?.checkTimeout(true);
  const results: (readonly TimeSeries[])[] = [];
  for (const seriesMap of seriesByQuery) {
    const series: TimeSeries[] = [];
    for (const accumulated of seriesMap.values()) {
      await sortCooperatively(
        accumulated.samples,
        (left, right) => left.timestamp - right.timestamp,
        context?.checkTimeout,
      );
      series.push(Object.freeze({
        labels: accumulated.labels,
        samples: Object.freeze(accumulated.samples),
      }));
    }
    results.push(Object.freeze(series));
  }
  return Object.freeze(results);
}

export async function decodeRemoteReadResponseAsync(
  body: Buffer,
  contentType: string | null,
  queryCount: number,
  reservePreparedQueryBytes?: (byteLength: number) => () => void,
  onSampleDecoded?: (sample: Sample) => void,
  context?: QueryExecutionContext,
): Promise<RemoteReadQueryResults> {
  if (body.length > MAX_REMOTE_READ_RESPONSE_BYTES) {
    throw new RangeError(
      `Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} bytes`,
    );
  }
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
