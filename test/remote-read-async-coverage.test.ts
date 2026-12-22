import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  createNativeHistogramSample,
  type NativeHistogramInput,
} from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createSample,
  isNativeHistogramSample,
  type Sample,
} from '../src/model/sample.js';
import type { QueryExecutionContext } from '../src/storage/interfaces.js';
import {
  decodeChunkedResponse,
  decodeRemoteReadResponse,
  decodeSamplesResponse,
  readChunkedSeries,
  readEncodedChunkedResponse,
  readQueryResult,
  readTimeSeries,
} from '../src/remote/read-decode.js';
import {
  checkpointRemoteReadDecode,
  decodeChunkedResponseAsync,
  decodeRemoteReadResponseAsync,
  decodeSamplesResponseAsync,
  readChunkedResponseAsync,
  readChunkedSeriesAsync,
  readQueryResultAsync,
  readTimeSeriesAsync,
} from '../src/remote/read-decode-async.js';
import {
  encodeHistogramSample,
  encodeLabel,
  encodeSample,
} from '../src/remote/read-encode.js';
import {
  chunkSeries,
  encodeChunkedSeries,
  frameChunkedResponse,
  type EncodedChunk,
} from '../src/remote/read-encode-chunks.js';
import {
  encodeBytesField,
  encodeVarint,
  encodeVarintField,
} from '../src/remote/read-wire.js';
import {
  MAX_REMOTE_READ_RESPONSE_BYTES,
  createRemoteReadResponseBudget,
  maxRemoteReadFrameBytes,
} from '../src/remote/read-types.js';
import {
  encodeRemoteReadChunkFrames,
  encodeRemoteReadSamplesBody,
  type RemoteReadQuery,
} from '../src/remote/index.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { encodePrometheusXorChunk } from '../src/tsdb/prometheus-block.js';

const directories: string[] = [];
const histogramInput: NativeHistogramInput = {
  representation: 'integer',
  schema: 0,
  count: 1n,
  sum: 2,
  zeroCount: 0n,
  zeroThreshold: 0,
  negativeSpans: [],
  positiveSpans: [{ offset: 0, length: 1 }],
  customValues: [],
  counterResetHint: 'unknown',
  negativeDeltas: [],
  positiveDeltas: [1n],
};

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function query(start: number, end: number): RemoteReadQuery {
  return { start, end, matchers: [] };
}

function floatSample(timestamp: number, value: number): Sample {
  return createSample({
    labels: normalizeLabels([{ name: '__name__', value: 'async_remote_read' }]),
    timestamp,
    value,
  });
}

function timeSeriesMessage(
  samples: readonly Sample[],
  labelNames = true,
): Buffer {
  const labels = labelNames
    ? normalizeLabels([{ name: '__name__', value: 'async_remote_read' }])
    : [];
  const fields = labels.map((label) => encodeBytesField(1, encodeLabel(label)));
  for (const sample of samples) {
    fields.push(
      encodeBytesField(
        isNativeHistogramSample(sample) ? 4 : 2,
        isNativeHistogramSample(sample)
          ? encodeHistogramSample(sample)
          : encodeSample(sample),
      ),
    );
  }
  return Buffer.concat(fields);
}

function executionContext(checkTimeout = vi.fn()): QueryExecutionContext {
  return { checkTimeout } as unknown as QueryExecutionContext;
}

test('decodes asynchronous sample responses, yields during large series, and releases reservations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-async-read-'));
  directories.push(directory);
  const database = await TimeSeriesDatabase.open({ directory });
  const labels = normalizeLabels([
    { name: '__name__', value: 'async_remote_read' },
  ]);
  const floatSamples = Array.from({ length: 4_100 }, (_, index) =>
    createSample({
      labels,
      timestamp: index + 1,
      value: index,
    }),
  );
  await database.append([
    ...floatSamples,
    createNativeHistogramSample({
      labels,
      timestamp: 4_101,
      histogram: histogramInput,
    }),
  ]);
  const encoded = encodeRemoteReadSamplesBody(database, [query(0, 5_000)], {});
  const checks = vi.fn();
  const decodedSamples: number[] = [];
  const release = vi.fn();
  const reserve = vi.fn(() => release);
  const results = await decodeRemoteReadResponseAsync(
    encoded,
    null,
    2,
    reserve,
    (sample) => decodedSamples.push(sample.timestamp),
    executionContext(checks),
  );

  expect(results).toHaveLength(2);
  expect(results[0]?.[0]?.samples).toHaveLength(4_101);
  expect(results[1]).toEqual([]);
  expect(decodedSamples).toHaveLength(4_101);
  expect(decodedSamples[0]).toBe(1);
  expect(decodedSamples.at(-1)).toBe(4_101);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(reserve.mock.calls[0]?.[0]).toBeGreaterThan(0);
  expect(release).toHaveBeenCalledTimes(1);
  expect(checks.mock.calls.length).toBeGreaterThanOrEqual(4);

  const failedRelease = vi.fn();
  await expect(decodeRemoteReadResponseAsync(
    Buffer.from([1, 0xff]), null, 1, () => failedRelease,
  )).rejects.toThrow();
  expect(failedRelease).toHaveBeenCalledTimes(1);
  await database.close();
});

test('decodes asynchronous streamed frames, merging series across frame boundaries', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-async-read-stream-'),
  );
  directories.push(directory);
  const database = await TimeSeriesDatabase.open({ directory });
  const labels = normalizeLabels([
    { name: '__name__', value: 'async_streamed_read' },
  ]);
  const floatSamples = Array.from({ length: 4_100 }, (_, index) =>
    createSample({
      labels,
      timestamp: index + 1,
      value: index,
    }),
  );
  await database.append([
    ...floatSamples,
    createNativeHistogramSample({
      labels,
      timestamp: 4_101,
      histogram: histogramInput,
    }),
  ]);
  const frames = [
    ...encodeRemoteReadChunkFrames(database, [query(0, 2_000)], {}),
    ...encodeRemoteReadChunkFrames(database, [query(2_001, 5_000)], {}),
  ];
  expect(frames.length).toBeGreaterThan(1);
  const checks = vi.fn();
  const samples: number[] = [];
  const decoded = await decodeRemoteReadResponseAsync(
    Buffer.concat([...frames]),
    'APPLICATION/X-STREAMED-PROTOBUF; proto=prometheus.ChunkedReadResponse',
    1,
    undefined,
    (sample) => samples.push(sample.timestamp),
    executionContext(checks),
  );

  expect(decoded[0]).toHaveLength(1);
  expect(decoded[0]?.[0]?.samples).toHaveLength(4_101);
  expect(decoded[0]?.[0]?.samples.at(-1)).toMatchObject({
    kind: 'histogram',
    timestamp: 4_101,
  });
  expect(samples).toHaveLength(4_101);
  expect(samples[0]).toBe(1);
  expect(samples.at(-1)).toBe(4_101);
  expect(checks.mock.calls.length).toBeGreaterThanOrEqual(5);

  const corrupt = Buffer.concat([...frames]);
  corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
  await expect(
    decodeRemoteReadResponseAsync(
      corrupt,
      'application/x-streamed-protobuf',
      1,
    ),
  ).rejects.toThrow('checksum');
  await database.close();
});

test('validates query counts and pads empty asynchronous query results', async () => {
  await expect(
    decodeRemoteReadResponseAsync(Buffer.alloc(0), null, -1),
  ).rejects.toThrow('query count is invalid');
  await expect(
    decodeRemoteReadResponseAsync(Buffer.alloc(0), null, 1_001),
  ).rejects.toThrow('query count is invalid');
  await expect(
    decodeRemoteReadResponseAsync(
      Buffer.alloc(0),
      'application/x-streamed-protobuf',
      1,
    ),
  ).resolves.toEqual([[]]);
  await expect(
    decodeRemoteReadResponseAsync(Buffer.from([0]), null, 2),
  ).resolves.toEqual([[], []]);
});

test('enforces matching synchronous and asynchronous response limits', async () => {
  const empty = Buffer.alloc(0);
  for (const field of [2, 4]) {
    const series = encodeBytesField(field, empty);
    expect(() => readTimeSeries(series, undefined, 10, 0))
      .toThrow('sample limit');
    await expect(readTimeSeriesAsync(series, undefined, undefined, 10, 0))
      .rejects.toThrow('sample limit');
  }
  const label = encodeBytesField(1, empty);
  expect(() => readChunkedSeries(label, undefined, 0)).toThrow('label limit');
  await expect(readChunkedSeriesAsync(label, undefined, undefined, 0))
    .rejects.toThrow('label limit');

  const noSeries = () => ({
    remainingSeries: 0, remainingLabels: 10, remainingSamples: 10,
  });
  expect(() => readQueryResult(label, undefined, noSeries()))
    .toThrow('series limit');
  await expect(readQueryResultAsync(label, undefined, undefined, noSeries()))
    .rejects.toThrow('series limit');
  expect(() => readEncodedChunkedResponse(encodeVarintField(2, 1), 1))
    .toThrow('out of range');
  expect(() => decodeSamplesResponse(label, 0)).toThrow('query');
  expect(() => decodeRemoteReadResponse(empty, null, -1))
    .toThrow('query count');

  const oversized = Buffer.allocUnsafe(MAX_REMOTE_READ_RESPONSE_BYTES + 1);
  expect(() => decodeChunkedResponse(oversized, 1)).toThrow('bytes');
  expect(() => decodeRemoteReadResponse(oversized, null, 1)).toThrow('bytes');
  await expect(decodeChunkedResponseAsync(oversized, 1, undefined))
    .rejects.toThrow('bytes');
  await expect(decodeRemoteReadResponseAsync(oversized, null, 1))
    .rejects.toThrow('bytes');
});

test('decodes asynchronous time series and query results with shared response budgets', async () => {
  const sample = floatSample(10, 3);
  const encodedSeries = Buffer.concat([
    timeSeriesMessage([sample]),
    encodeVarintField(99, 1),
  ]);
  const checks = vi.fn();
  const decoded = await readTimeSeriesAsync(
    encodedSeries,
    undefined,
    executionContext(checks),
  );
  expect(decoded.labels).toEqual(
    normalizeLabels([{ name: '__name__', value: 'async_remote_read' }]),
  );
  expect(decoded.samples).toMatchObject([{ timestamp: 10, value: 3 }]);
  expect(checks).toHaveBeenCalledTimes(2);
  await checkpointRemoteReadDecode();
  const checkpointChecks = vi.fn();
  await checkpointRemoteReadDecode(executionContext(checkpointChecks));
  expect(checkpointChecks).toHaveBeenCalledTimes(2);

  await expect(
    readTimeSeriesAsync(encodedSeries, undefined, undefined, 0),
  ).rejects.toThrow('label limit');
  await expect(
    readTimeSeriesAsync(encodedSeries, undefined, undefined, 10, 0),
  ).rejects.toThrow('sample limit');
  expect(
    await readTimeSeriesAsync(encodeVarintField(99, 1), undefined),
  ).toMatchObject({ labels: [], samples: [] });

  const encodedQueryResult = Buffer.concat([
    encodeBytesField(1, encodedSeries),
    encodeVarintField(99, 1),
  ]);
  const budget = createRemoteReadResponseBudget();
  const queryResult = await readQueryResultAsync(
    encodedQueryResult,
    undefined,
    undefined,
    budget,
  );
  expect(queryResult[0]?.samples).toMatchObject([{ timestamp: 10, value: 3 }]);
  expect(budget.remainingSeries).toBe(99_999);
  expect(budget.remainingSamples).toBe(999_999);
  await expect(readQueryResultAsync(encodedQueryResult, undefined, undefined, {
    remainingSeries: 0, remainingLabels: 10, remainingSamples: 10,
  })).rejects.toThrow('series limit');
  await expect(readQueryResultAsync(encodedQueryResult, undefined, undefined, {
    remainingSeries: 1, remainingLabels: 0, remainingSamples: 10,
  })).rejects.toThrow('label limit');
  await expect(readQueryResultAsync(encodedQueryResult, undefined, undefined, {
    remainingSeries: 1, remainingLabels: 10, remainingSamples: 0,
  })).rejects.toThrow('sample limit');

  const encodedResponse = encodeBytesField(1, encodedQueryResult);
  expect(
    await decodeSamplesResponseAsync(encodedResponse, 2, undefined),
  ).toHaveLength(2);
  expect(
    await decodeSamplesResponseAsync(encodeVarintField(99, 1), 1, undefined),
  ).toEqual([[]]);
  await expect(
    decodeSamplesResponseAsync(encodedResponse, 0, undefined),
  ).rejects.toThrow('query or sample limit');
});

test('validates asynchronous chunked series limits and encoded timestamps', async () => {
  const labels = normalizeLabels([
    { name: '__name__', value: 'async_remote_read' },
  ]);
  const samples = [floatSample(10, 1), floatSample(20, 2)];
  const chunks = chunkSeries(samples);
  const bytes = Buffer.concat([
    encodeChunkedSeries(labels, chunks),
    encodeVarintField(99, 1),
  ]);
  const decodedSamples: number[] = [];
  const labelsDecoded = vi.fn();
  const decoded = await readChunkedSeriesAsync(
    bytes,
    (sample) => decodedSamples.push(sample.timestamp),
    executionContext(),
    10,
    10,
    labelsDecoded,
  );
  expect(decoded.samples).toHaveLength(2);
  expect(decodedSamples).toEqual([10, 20]);
  expect(labelsDecoded).toHaveBeenCalledTimes(1);
  await expect(
    readChunkedSeriesAsync(bytes, undefined, undefined, 0),
  ).rejects.toThrow('label limit');
  await expect(
    readChunkedSeriesAsync(bytes, undefined, undefined, 10, 0),
  ).rejects.toThrow('chunk limit');
  expect(
    await readChunkedSeriesAsync(encodeChunkedSeries([], []), undefined),
  ).toMatchObject({ labels: [], samples: [] });

  const chunk = chunks[0]!;
  const mismatched: EncodedChunk = { ...chunk, minTime: chunk.minTime - 1 };
  await expect(
    readChunkedSeriesAsync(
      encodeChunkedSeries(labels, [mismatched]),
      undefined,
    ),
  ).rejects.toThrow('timestamps do not match');

  const rawResponse = Buffer.concat([
    encodeBytesField(1, Buffer.from([1, 2, 3])),
    encodeVarintField(2, 0),
    encodeVarintField(99, 1),
  ]);
  expect(await readChunkedResponseAsync(rawResponse, 1)).toMatchObject({
    queryIndex: 0,
    series: [Buffer.from([1, 2, 3])],
  });
  await expect(
    readChunkedResponseAsync(encodeVarintField(2, 9_007_199_254_740_992n), 1),
  ).rejects.toThrow('safe integer range');
  await expect(
    readChunkedResponseAsync(encodeVarintField(2, 1), 1),
  ).rejects.toThrow('out of range');
});

test('checks asynchronous streamed frame lengths, checksums, and query bounds', async () => {
  const emptyFrameMessage = encodeVarintField(2, 0);
  const emptyFrame = frameChunkedResponse(emptyFrameMessage);
  const checks = vi.fn();
  const decoded = await decodeChunkedResponseAsync(
    Buffer.concat(Array.from({ length: 64 }, () => emptyFrame)),
    1,
    undefined,
    executionContext(checks),
  );
  expect(decoded).toEqual([[]]);
  expect(checks.mock.calls.length).toBeGreaterThanOrEqual(2);
  await expect(
    decodeChunkedResponseAsync(
      frameChunkedResponse(encodeVarintField(2, 1)),
      1,
      undefined,
    ),
  ).rejects.toThrow('out of range');
  await expect(
    decodeChunkedResponseAsync(
      encodeVarint(maxRemoteReadFrameBytes + 1),
      1,
      undefined,
    ),
  ).rejects.toThrow('frame exceeds its byte limit');
  await expect(
    decodeChunkedResponseAsync(
      Buffer.concat([encodeVarint(1), Buffer.alloc(4)]),
      1,
      undefined,
    ),
  ).rejects.toThrow('Truncated remote read frame');
  await expect(
    decodeChunkedResponseAsync(
      frameChunkedResponse(encodeVarintField(2, 0)),
      0,
      undefined,
    ),
  ).rejects.toThrow('out of range');
});

test('checks cancellation while decoding large responses and extensions', async () => {
  const cancelled = new Error('query cancelled');
  const context = executionContext(vi.fn(() => {throw cancelled;}));
  const empty = Buffer.alloc(0);
  const repeated = (field: Buffer, count: number) =>
    Buffer.concat(Array.from({ length: count }, () => field));
  const extension = repeated(encodeVarintField(99, 1), 4_096);
  const emptyMessage = repeated(encodeBytesField(1, empty), 512);

  for (const operation of [
    () => readTimeSeriesAsync(extension, undefined, context),
    () => decodeSamplesResponseAsync(emptyMessage, 512, undefined, context),
    () => readChunkedSeriesAsync(extension, undefined, context),
    () => readChunkedResponseAsync(emptyMessage, 1, context),
  ]) {
    await expect(operation()).rejects.toBe(cancelled);
  }
  let checks = 0;
  const seriesContext = executionContext(vi.fn(() => {
    checks += 1;
    if (checks > 1_024) {throw cancelled;}
  }));
  await expect(readQueryResultAsync(emptyMessage, undefined, seriesContext))
    .rejects.toBe(cancelled);
  expect(checks).toBe(1_025);
});

test('yields between many small streamed chunks', async () => {
  const samples = Array.from({ length: 32 }, (_, index) =>
    floatSample(index + 1, index));
  const chunks = samples.flatMap((sample) => chunkSeries([sample]));
  const checks = vi.fn();
  const decoded = await readChunkedSeriesAsync(
    encodeChunkedSeries(samples[0]!.labels, chunks),
    undefined,
    executionContext(checks),
  );
  expect(decoded.samples.map(({ timestamp }) => timestamp))
    .toEqual(samples.map(({ timestamp }) => timestamp));
  expect(checks.mock.calls.length).toBeGreaterThanOrEqual(2);
});

test('yields while decoding large histogram series and chunked samples', async () => {
  const labels = normalizeLabels([
    { name: '__name__', value: 'async_remote_read' },
  ]);
  const histograms = Array.from({ length: 4_096 }, (_, index) =>
    createNativeHistogramSample({
      labels, timestamp: index + 1, histogram: histogramInput,
    }));
  let yielded = false;
  setImmediate(() => {yielded = true;});
  const decoded = await readTimeSeriesAsync(
    timeSeriesMessage(histograms), undefined, executionContext(),
  );
  expect(decoded.samples).toHaveLength(4_096);
  expect(decoded.samples.at(-1))
    .toMatchObject({ kind: 'histogram', timestamp: 4_096 });
  expect(yielded).toBe(true);

  const samples = Array.from({ length: 4_200 }, (_, index) =>
    floatSample(index + 1, index));
  const chunks = chunkSeries(samples);
  const streamed = await readChunkedSeriesAsync(
    encodeChunkedSeries(labels, chunks), undefined, executionContext(),
  );
  expect(streamed.samples).toEqual(samples);
});

test('decodes a large external XOR chunk cooperatively', async () => {
  const labels = normalizeLabels([
    { name: '__name__', value: 'async_remote_read' },
  ]);
  const samples = Array.from({ length: 4_100 }, (_, index) => createSample({
    labels, timestamp: index + 1, value: index,
  }));
  const chunk: EncodedChunk = {
    minTime: 1, maxTime: 4_100, encoding: 1,
    data: encodePrometheusXorChunk(samples),
  };
  const checks = vi.fn();
  const decoded = await readChunkedSeriesAsync(
    encodeChunkedSeries(labels, [chunk]), undefined, executionContext(checks),
  );
  expect(decoded.samples).toEqual(samples);
  expect(checks.mock.calls.length).toBeGreaterThanOrEqual(4);
});

test('yields and cancels while skipping large response extensions', async () => {
  const extension = Buffer.concat(Array.from(
    { length: 4_096 }, () => encodeVarintField(99, 1),
  ));
  const cancelled = new Error('cancelled while reading extensions');
  for (const operation of [
    (context: QueryExecutionContext) =>
      readQueryResultAsync(extension, undefined, context),
    (context: QueryExecutionContext) =>
      readChunkedResponseAsync(extension, 1, context),
    (context: QueryExecutionContext) =>
      decodeSamplesResponseAsync(extension, 1, undefined, context),
  ]) {
    await expect(operation({ checkTimeout: () => {throw cancelled;} }))
      .rejects.toBe(cancelled);
  }
});
