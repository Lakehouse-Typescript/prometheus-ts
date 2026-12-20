import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { createExemplar } from '../src/model/exemplar.js';
import { createNativeHistogramSample, CUSTOM_BUCKET_SCHEMA } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { decodeRemoteHistogramSample, decodeRemoteWriteV2Async } from '../src/remote/write-v2.js';
import { encodePrometheusXorChunk } from '../src/tsdb/prometheus-block.js';
import {
  decodeRemoteReadRequest,
  decodeRemoteReadResponse,
  encodeRemoteReadSamplesResponse,
  decodeRemoteWriteV1,
  decodeRemoteWriteV1Request,
  decodeRemoteWriteV2,
  encodeRemoteReadChunkFrames,
  encodeRemoteReadRequest,
  encodeRemoteReadSamplesBody,
  MAX_REMOTE_READ_RESPONSE_BYTES,
  encodeRemoteWriteRequests,
  RemoteWritePayloadTooLargeError,
  RemoteWriteUnsupportedError,
  selectRemoteReadResponseType,
} from '../src/remote/index.js';
import { decompressSnappyBlock } from '../src/remote/write-v1.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function database(storeStartTimestamps = false): Promise<TimeSeriesDatabase> {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-remote-'));
  directories.push(directory);
  return TimeSeriesDatabase.open({ directory, storeStartTimestamps });
}

function writeConfig(
  protobufMessage: RemoteWriteConfig['protobufMessage'],
  mode: RemoteWriteConfig['mode'] = 'none',
  maxSamplesPerSend = 100,
): RemoteWriteConfig {
  return {
    url: 'http://remote.test/api/v1/write', timeoutMs: 1_000, protobufMessage, mode,
    sendExemplars: true, sendNativeHistograms: true, sendMetadata: true,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: { capacity: 100, maxSamplesPerSend, minBackoffMs: 10, maxBackoffMs: 1_000 },
  };
}

function customHistogramSample(
  timestamp: number,
  customValues: readonly number[] = [1, 2],
  options: { stale?: boolean; name?: string } = {},
): Sample {
  const bucketCounts = Array.from({ length: customValues.length + 1 }, (_, index) => BigInt(index === 0 ? 2 : 1));
  const positiveDeltas = bucketCounts.map((count, index) => count - (bucketCounts[index - 1] ?? 0n));
  const count = bucketCounts.reduce((total, bucketCount) => total + bucketCount, 0n);
  return createNativeHistogramSample({
    labels: normalizeLabels([
      { name: '__name__', value: options.name ?? 'request_size' },
      { name: 'job', value: 'api' },
    ]),
    timestamp,
    startTimestamp: timestamp - 10,
    ...(options.stale ? { stale: true } : {}),
    histogram: {
      representation: 'integer',
      schema: CUSTOM_BUCKET_SCHEMA,
      count,
      sum: options.stale ? Number.NaN : 3,
      zeroCount: 0n,
      zeroThreshold: 0,
      negativeSpans: [],
      negativeDeltas: [],
      positiveSpans: [{ offset: 0, length: positiveDeltas.length }],
      positiveDeltas,
      customValues,
      counterResetHint: 'unknown',
    },
  });
}

function protobufVarint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function protobufKey(field: number, wireType: number): Buffer {
  return protobufVarint((field << 3) | wireType);
}

function protobufInteger(field: number, value: number | bigint): Buffer {
  return Buffer.concat([protobufKey(field, 0), protobufVarint(value)]);
}

function protobufBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([protobufKey(field, 2), protobufVarint(value.length), value]);
}

function protobufString(field: number, value: string): Buffer {
  return protobufBytes(field, Buffer.from(value));
}

function protobufDouble(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return Buffer.concat([protobufKey(field, 1), bytes]);
}

function zigzag(value: number | bigint): bigint {
  const integer = BigInt(value);
  return (integer << 1n) ^ (integer >> 63n);
}

function packedVarints(values: readonly (number | bigint)[]): Buffer {
  return Buffer.concat(values.map(protobufVarint));
}

function packedDoubles(values: readonly number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeDoubleLE(value, index * 8));
  return bytes;
}

function snappyLiteral(bytes: Buffer): Buffer {
  const prefix = protobufVarint(bytes.length);
  const encodedLength = bytes.length - 1;
  if (bytes.length < 61) {return Buffer.concat([prefix, Buffer.from([encodedLength << 2]), bytes]);}
  let width = 4;
  if (encodedLength <= 0xff) {width = 1;}
  else if (encodedLength <= 0xffff) {width = 2;}
  else if (encodedLength <= 0xff_ffff) {width = 3;}
  const length = Buffer.alloc(width);
  for (let index = 0; index < width; index += 1) {length[index] = (encodedLength >> (index * 8)) & 0xff;}
  return Buffer.concat([prefix, Buffer.from([(59 + width) << 2]), length, bytes]);
}

function repeatedEmptyMessage(field: number, count: number): Buffer {
  const prefix = Buffer.concat([protobufKey(field, 2), Buffer.from([0])]);
  return repeatBuffer(prefix, count);
}

function remoteReadCrc32c(bytes: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;}
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function remoteReadFrame(message: Buffer): Buffer {
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(remoteReadCrc32c(message));
  return Buffer.concat([protobufVarint(message.length), checksum, message]);
}

function repeatBuffer(value: Buffer, count: number): Buffer {
  const repeated = Buffer.alloc(value.length * count);
  if (value.length === 0 || count === 0) {return repeated;}
  value.copy(repeated);
  let filled = value.length;
  while (filled < repeated.length) {
    const copyLength = Math.min(filled, repeated.length - filled);
    repeated.copy(repeated, filled, 0, copyLength);
    filled += copyLength;
  }
  return repeated;
}

function v1SeriesWithRepeatedMessages(field: number, count: number, metricName = 'requests_total'): Buffer {
  const labels = Buffer.concat([protobufString(1, '__name__'), protobufString(2, metricName)]);
  return Buffer.concat([protobufBytes(1, labels), repeatedEmptyMessage(field, count)]);
}

function v2Series(
  labelRefs: readonly (number | bigint)[],
  options: Readonly<{ samples?: readonly Buffer[]; histograms?: readonly Buffer[]; exemplars?: readonly Buffer[]; metadata?: Buffer }> = {},
): Buffer {
  const fields: Buffer[] = [protobufBytes(1, packedVarints(labelRefs))];
  for (const sample of options.samples ?? []) {fields.push(protobufBytes(2, sample));}
  for (const histogram of options.histograms ?? []) {fields.push(protobufBytes(3, histogram));}
  for (const exemplar of options.exemplars ?? []) {fields.push(protobufBytes(4, exemplar));}
  if (options.metadata) {fields.push(protobufBytes(5, options.metadata));}
  return Buffer.concat(fields);
}

function v2Request(
  symbols: readonly string[],
  series: readonly Buffer[],
): Buffer {
  const fields = symbols.map((symbol) => protobufString(4, symbol));
  for (const timeSeries of series) {fields.push(protobufBytes(5, timeSeries));}
  return snappyLiteral(Buffer.concat(fields));
}

function v2Sample(timestamp: number, value = 1, startTimestamp?: number): Buffer {
  return Buffer.concat([
    protobufDouble(1, value),
    protobufInteger(2, timestamp),
    ...(startTimestamp === undefined ? [] : [protobufInteger(3, startTimestamp)]),
  ]);
}

function v2Metadata(type?: number, helpRef = 0, unitRef = 0): Buffer {
  return Buffer.concat([
    ...(type === undefined ? [] : [protobufInteger(1, type)]),
    protobufInteger(3, helpRef),
    protobufInteger(4, unitRef),
  ]);
}

function v2Exemplar(labelRefs: readonly (number | bigint)[], timestamp = 10, value = 2): Buffer {
  return Buffer.concat([
    protobufBytes(1, packedVarints(labelRefs)),
    protobufDouble(2, value),
    protobufInteger(3, timestamp),
  ]);
}

const requestLabels = normalizeLabels([
  { name: '__name__', value: 'requests_total' },
  { name: 'job', value: 'api' },
]);
const latencyLabels = normalizeLabels([{ name: '__name__', value: 'latency_seconds' }, { name: 'job', value: 'api' }]);
const histogram = createNativeHistogramSample({
  labels: latencyLabels,
  timestamp: Date.now(),
  histogram: {
    representation: 'integer', schema: 0, count: 3n, sum: 1.5, zeroCount: 1n, zeroThreshold: 0.25,
    negativeSpans: [], negativeDeltas: [], positiveSpans: [{ offset: 0, length: 1 }], positiveDeltas: [2n],
    customValues: [], counterResetHint: 'unknown',
  },
});

describe('remote read request and response protocols', () => {
  test('round trips matchers and negotiates the first supported response type', () => {
    const query = { start: 100, end: 200, matchers: [
      { name: '__name__', operator: '=', value: 'requests_total' },
      { name: 'job', operator: '=~', value: 'api|worker' },
    ] } as const;
    const decoded = decodeRemoteReadRequest(encodeRemoteReadRequest([query], [1, 0]));
    expect(decoded.queries).toEqual([query]);
    expect(decoded.acceptedResponseTypes).toEqual([1, 0]);
    expect(selectRemoteReadResponseType(decoded)).toBe('streamed-xor-chunks');
    expect(selectRemoteReadResponseType(decodeRemoteReadRequest(encodeRemoteReadRequest([query], [0, 1])))).toBe('samples');
    expect(selectRemoteReadResponseType({ queries: [], acceptedResponseTypes: [] })).toBe('samples');
    expect(() => selectRemoteReadResponseType({ queries: [], acceptedResponseTypes: [2] })).toThrow('No supported response type');
    expect(() => encodeRemoteReadRequest([query], [2])).toThrow('must be SAMPLES');
    expect(() => decodeRemoteReadRequest(Buffer.from([1, 0]))).toThrow();
    expect(() => decodeRemoteReadResponse(Buffer.alloc(0), null, -1)).toThrow('query count is invalid');
  });

  test('validates remote read matcher, query, and request limits', () => {
    const matcherQuery = (matcher: Buffer) => protobufBytes(1, protobufBytes(3, matcher));
    expect(() => decodeRemoteReadRequest(snappyLiteral(matcherQuery(protobufInteger(1, 4))))).toThrow('Unsupported remote read matcher type');
    expect(() => decodeRemoteReadRequest(snappyLiteral(matcherQuery(protobufInteger(1, 0))))).toThrow('matcher name must not be empty');
    const utf8Matcher = decodeRemoteReadRequest(
      snappyLiteral(
        matcherQuery(
          Buffer.concat([
            protobufInteger(1, 0),
            protobufString(2, 'bad\u0000label'),
          ]),
        ),
      ),
    );
    expect(utf8Matcher.queries[0]?.matchers[0]?.name).toBe('bad\u0000label');
    expect(() =>
      decodeRemoteReadRequest(
        snappyLiteral(
          matcherQuery(
            Buffer.concat([
              protobufInteger(1, 0),
              protobufBytes(2, Buffer.from([0xc0, 0xaf])),
            ]),
          ),
        ),
      ),
    ).toThrow();
    expect(() => decodeRemoteReadRequest(snappyLiteral(protobufBytes(1, Buffer.concat([
      protobufInteger(1, 10), protobufInteger(2, 9),
    ]))))).toThrow('must not be later');

    const validMatcher = Buffer.concat([protobufInteger(1, 0), protobufString(2, 'job'), protobufString(3, 'api')]);
    const manyMatchers = Buffer.concat(Array.from({ length: 10_001 }, () => protobufBytes(3, validMatcher)));
    expect(() => decodeRemoteReadRequest(snappyLiteral(protobufBytes(1, manyMatchers)))).toThrow('matcher limit');
    expect(() => decodeRemoteReadRequest(snappyLiteral(repeatedEmptyMessage(1, 1_001)))).toThrow('query limit');

    const query = { start: 0, end: 0, matchers: [] } as const;
    expect(() => encodeRemoteReadRequest(Array.from({ length: 1_001 }, () => query))).toThrow('query limit');
    expect(decodeRemoteReadRequest(encodeRemoteReadRequest([query], []))).toEqual({
      queries: [query], acceptedResponseTypes: [],
    });
    expect(decodeRemoteReadRequest(encodeRemoteReadRequest([], []))).toEqual({ queries: [], acceptedResponseTypes: [] });
    const operators = ['=', '!=', '=~', '!~'] as const;
    const operatorRoundTrip = decodeRemoteReadRequest(encodeRemoteReadRequest([{
      start: -1, end: 0, matchers: operators.map((operator) => ({ name: 'job', operator, value: 'api' })),
    }], [0]));
    expect(operatorRoundTrip.queries[0]?.matchers.map(({ operator }) => operator)).toEqual(operators);
    expect(operatorRoundTrip.queries[0]?.start).toBe(-1);
    expect(() => decodeRemoteReadRequest(snappyLiteral(Buffer.concat([
      protobufBytes(1, Buffer.alloc(0)), protobufBytes(2, Buffer.alloc(0)),
    ])))).not.toThrow();
  });

  test('round trips float and histogram samples through sample and streamed responses', async () => {
    const db = await database();
    const now = Date.now();
    const float = createSample({ labels: requestLabels, timestamp: now, value: 7 });
    const floatLater = createSample({ labels: requestLabels, timestamp: now + 2, value: 8 });
    const native = createNativeHistogramSample({ ...histogram, timestamp: now + 1 });
    const exemplar = createExemplar({
      seriesLabels: requestLabels, labels: [{ name: 'trace_id', value: 'abc' }], timestamp: now, value: 7,
    });
    await db.appendWithData([float, native, floatLater], [exemplar]);
    const query = { start: now - 1, end: now + 2, matchers: [] } as const;
    const [samples, mismatch] = decodeRemoteReadResponse(
      encodeRemoteReadSamplesBody(db, [query, query], { cluster: 'west' }), null, 2,
    );
    expect(samples).toHaveLength(2);
    expect(samples?.flatMap((series) => series.samples).map((sample) => sample.timestamp).sort((a, b) => a - b))
      .toEqual([now, now + 1, now + 2]);
    expect(samples?.flatMap((series) => series.samples).find((sample) => sample.kind === 'histogram'))
      .toMatchObject({ kind: 'histogram', histogram: { count: 3n, positiveDeltas: [2n] } });
    expect(samples?.[0]?.labels).toContainEqual({ name: 'cluster', value: 'west' });
    expect(mismatch).toEqual(samples);

    const externalMatcher = { start: now - 1, end: now + 2, matchers: [
      { name: 'cluster', operator: '=', value: 'east' },
    ] } as const;
    const filtered = decodeRemoteReadResponse(
      encodeRemoteReadSamplesBody(db, [externalMatcher], { cluster: 'west' }), null, 1,
    );
    expect(filtered).toEqual([[]]);
    const matchingExternalLabel = { ...externalMatcher, matchers: [
      { name: 'cluster', operator: '=', value: 'west' },
    ] } as const;
    const externallyMatched = decodeRemoteReadResponse(
      encodeRemoteReadSamplesBody(db, [matchingExternalLabel], { cluster: 'west' }), null, 1,
    );
    expect(externallyMatched[0]?.[0]?.labels).toContainEqual({ name: 'cluster', value: 'west' });

    const frames = encodeRemoteReadChunkFrames(db, [query], {});
    expect(frames.length).toBeGreaterThan(0);
    const streamed = decodeRemoteReadResponse(Buffer.concat(frames), 'application/x-streamed-protobuf; proto=prometheus.ChunkedReadResponse', 1);
    expect(streamed[0]?.flatMap((series) => series.samples).map((sample) => sample.timestamp).sort((a, b) => a - b))
      .toEqual([now, now + 1, now + 2]);
    const invalidFrame = Buffer.from(Buffer.concat(frames));
    invalidFrame[invalidFrame.length - 1] = (invalidFrame.at(-1) ?? 0) ^ 1;
    expect(() => decodeRemoteReadResponse(invalidFrame, 'application/x-streamed-protobuf', 1)).toThrow('checksum');
    await db.close();
  });

  test('accepts unknown protobuf fields and decodes packed or unpacked response types', () => {
    const matcher = Buffer.concat([
      protobufInteger(1, 0), protobufString(2, '__name__'), protobufString(3, 'requests_total'),
      protobufInteger(4, 17),
    ]);
    const query = Buffer.concat([
      protobufInteger(1, 1), protobufInteger(2, 10), protobufBytes(3, matcher), protobufString(4, 'ignored'),
    ]);
    const request = Buffer.concat([
      protobufBytes(1, query), protobufInteger(2, 0), protobufInteger(2, 1), protobufInteger(3, 123),
    ]);
    const decoded = decodeRemoteReadRequest(snappyLiteral(request));
    expect(decoded.queries).toMatchObject([{ start: 1, end: 10, matchers: [{ operator: '=', value: 'requests_total' }] }]);
    expect(decoded.acceptedResponseTypes).toEqual([0, 1]);

    const label = Buffer.concat([protobufString(1, '__name__'), protobufString(2, 'requests_total'), protobufInteger(3, 1)]);
    const sample = (timestamp: number, value: number) => Buffer.concat([
      protobufDouble(1, value), protobufInteger(2, timestamp), protobufInteger(3, 9),
    ]);
    const series = Buffer.concat([
      protobufBytes(1, label), protobufBytes(2, sample(20, 2)), protobufBytes(2, sample(10, 1)), protobufInteger(5, 1),
    ]);
    const queryResult = Buffer.concat([protobufBytes(1, series), protobufInteger(2, 1)]);
    const response = Buffer.concat([protobufBytes(1, queryResult), protobufInteger(2, 4)]);
    const results = decodeRemoteReadResponse(snappyLiteral(response), 'application/x-protobuf', 2);
    expect(results[0]?.[0]?.samples.map(({ timestamp }) => timestamp)).toEqual([10, 20]);
    expect(results[1]).toEqual([]);
  });

  test('decodes stale markers and rejects truncated or oversized sample responses', () => {
    const labels = protobufBytes(1, Buffer.concat([
      protobufString(1, '__name__'), protobufString(2, 'stale_metric'),
    ]));
    const staleValue = Buffer.alloc(8);
    staleValue.writeBigUInt64LE(0x7ff0000000000002n);
    const staleSample = Buffer.concat([
      protobufKey(1, 1), staleValue, protobufInteger(2, 10),
    ]);
    const staleSeries = Buffer.concat([labels, protobufBytes(2, staleSample)]);
    const staleResult = decodeRemoteReadResponse(
      snappyLiteral(protobufBytes(1, protobufBytes(1, staleSeries))), null, 1,
    );
    expect(staleResult[0]?.[0]?.samples[0]).toMatchObject({ stale: true, timestamp: 10, value: Number.NaN });
    expect(() => decodeRemoteReadResponse(snappyLiteral(protobufBytes(1, protobufBytes(1,
      Buffer.concat([labels, protobufBytes(2, Buffer.concat([protobufKey(1, 1), Buffer.from([1])]))]),
    ))), null, 1)).toThrow('Truncated remote read sample value');

    const tooManyLabels = Buffer.concat(Array.from({ length: 10_001 }, (_, index) => protobufBytes(1,
      protobufBytes(1, Buffer.from(`label_${index}`)),
    )));
    expect(() => decodeRemoteReadResponse(snappyLiteral(protobufBytes(1, protobufBytes(1, tooManyLabels))), null, 1))
      .toThrow('label limit');
    const tooManySamples = v1SeriesWithRepeatedMessages(2, 1_000_001);
    expect(() => decodeRemoteReadResponse(snappyLiteral(protobufBytes(1, protobufBytes(1, tooManySamples))), null, 1))
      .toThrow('sample limit');

    const tooManySeries = repeatedEmptyMessage(1, 100_001);
    expect(() => decodeRemoteReadResponse(snappyLiteral(protobufBytes(1, tooManySeries)), null, 1))
      .toThrow('series limit');
    expect(() => decodeRemoteReadResponse(snappyLiteral(repeatedEmptyMessage(1, 1_001)), null, 1_000))
      .toThrow('query or sample limit');
    expect(() => decodeRemoteReadResponse(Buffer.alloc(0), null, 1.5)).toThrow('query count is invalid');
    expect(() => decodeRemoteReadResponse(Buffer.alloc(0), null, 1_001)).toThrow('query count is invalid');
  });

  test('skips unknown fields in streamed remote read responses', async () => {
    const db = await database();
    const now = Date.now();
    await db.append([createSample({ labels: requestLabels, timestamp: now, value: 2 })]);
    const query: RemoteReadQuery = {
      start: now - 1, end: now + 1,
      matchers: [{ name: '__name__', operator: '=', value: 'requests_total' }],
    };
    const frames = encodeRemoteReadChunkFrames(db, [query], {});
    const decoded = decodeRemoteReadResponse(Buffer.concat(frames), 'application/x-streamed-protobuf', 1);
    expect(decoded[0]?.[0]?.samples[0]).toMatchObject({ timestamp: now, value: 2 });
    await db.close();
  });

  test('decodes streamed chunk fields, validates chunk bounds, and skips sparse inputs', () => {
    const sample = createSample({ labels: requestLabels, timestamp: 10, value: 2 });
    const chunkData = encodePrometheusXorChunk([sample]);
    const remoteChunk = (minTime: number, maxTime: number, data: Buffer) => Buffer.concat([
      protobufInteger(1, minTime), protobufInteger(2, maxTime), protobufInteger(3, 1), protobufBytes(4, data),
      protobufInteger(5, 99),
    ]);
    const chunkedSeries = Buffer.concat([
      ...requestLabels.map((label) => protobufBytes(1, Buffer.concat([
        protobufString(1, label.name), protobufString(2, label.value),
      ]))),
      protobufBytes(2, remoteChunk(10, 10, chunkData)),
      protobufInteger(3, 1),
    ]);
    const validMessage = Buffer.concat([protobufBytes(1, chunkedSeries), protobufInteger(2, 0), protobufInteger(3, 1)]);
    const decoded = decodeRemoteReadResponse(remoteReadFrame(validMessage), 'application/x-streamed-protobuf', 1);
    expect(decoded[0]?.[0]?.samples).toEqual([sample]);
    expect(() => decodeRemoteReadResponse(remoteReadFrame(Buffer.concat([
      protobufBytes(1, Buffer.concat([protobufBytes(2, remoteChunk(11, 11, chunkData))])), protobufInteger(2, 0),
    ])), 'application/x-streamed-protobuf', 1)).toThrow('timestamps do not match');
    expect(() => decodeRemoteReadResponse(remoteReadFrame(Buffer.concat([
      protobufBytes(1, protobufBytes(2, Buffer.concat([protobufInteger(1, 0), protobufInteger(2, 0)]))),
      protobufInteger(2, 0),
    ])), 'application/x-streamed-protobuf', 1)).toThrow('invalid time range or empty data');

    expect(() => decodeRemoteReadResponse(remoteReadFrame(protobufInteger(2, 1)), 'application/x-streamed-protobuf', 1))
      .toThrow('query index is out of range');
    expect(() => decodeRemoteReadResponse(remoteReadFrame(protobufInteger(2, 9_007_199_254_740_992n)), 'application/x-streamed-protobuf', 1))
      .toThrow('query index exceeds the safe integer range');
    expect(() => decodeRemoteReadResponse(Buffer.concat([protobufVarint(16 * 1024 * 1024 + 1)]), 'application/x-streamed-protobuf', 1))
      .toThrow('frame exceeds its byte limit');
    expect(() => decodeRemoteReadResponse(Buffer.concat([protobufVarint(1), Buffer.alloc(4)]), 'application/x-streamed-protobuf', 1))
      .toThrow('Truncated remote read frame');

    const sparseSamples = new Array<Sample>(2);
    sparseSamples[1] = sample;
    const fakeDatabase = {
      selectRawRange: () => [{ labels: requestLabels, samples: [] }],
      selectExemplars: () => [],
    } as unknown as TimeSeriesDatabase;
    const query = { start: 0, end: 20, matchers: [] } as const;
    const samplesBody = encodeRemoteReadSamplesBody(fakeDatabase, [query], {});
    expect(decodeRemoteReadResponse(samplesBody, null, 1)[0]).toEqual([]);
    const sparseDatabase = {
      selectRawRange: () => [{ labels: requestLabels, samples: sparseSamples }],
      selectExemplars: () => [],
    } as unknown as TimeSeriesDatabase;
    expect(encodeRemoteReadChunkFrames(sparseDatabase, [query], {})).toHaveLength(1);
    const middleHole = new Array<Sample>(3);
    middleHole[0] = sample;
    middleHole[2] = createSample({ labels: requestLabels, timestamp: 12, value: 3 });
    const middleHoleDatabase = {
      selectRawRange: () => [{ labels: requestLabels, samples: middleHole }],
      selectExemplars: () => [],
    } as unknown as TimeSeriesDatabase;
    expect(encodeRemoteReadChunkFrames(middleHoleDatabase, [query], {})).toHaveLength(1);
    const mixedStartSamples = [
      createSample({ labels: requestLabels, timestamp: 11, startTimestamp: 1, value: 4 }),
      createSample({ labels: requestLabels, timestamp: 12, value: 5 }),
    ];
    const mixedStartDatabase = {
      selectRawRange: () => [{ labels: requestLabels, samples: mixedStartSamples }],
      selectExemplars: () => [],
    } as unknown as TimeSeriesDatabase;
    expect(encodeRemoteReadChunkFrames(mixedStartDatabase, [query], {})).toHaveLength(1);
    const sparseQueries = new Array<typeof query>(1);
    expect(encodeRemoteReadChunkFrames(sparseDatabase, sparseQueries, {})).toEqual([]);
  });

  test('encodes stale sample markers in remote read responses', async () => {
    const db = await database();
    const stale = createSample({ labels: requestLabels, timestamp: 10, value: Number.NaN, stale: true });
    await db.append([stale]);
    const query = { start: 0, end: 20, matchers: [] } as const;
    const decoded = decodeRemoteReadResponse(encodeRemoteReadSamplesBody(db, [query], {}), null, 1);
    expect(decoded[0]?.[0]?.samples[0]).toEqual(stale);
    await db.close();
  });

  test('rejects encoded sample and streamed responses over the byte limit', () => {
    const sentinel = '__synthetic_remote_read_oversized_value__';
    const labels = normalizeLabels([
      { name: '__name__', value: 'oversized_metric' }, { name: 'payload', value: sentinel },
    ]);
    const sample = createSample({ labels, timestamp: 10, value: 1 });
    const fakeDatabase = {
      selectRawRange: () => [{ labels, samples: [sample] }],
      selectExemplars: () => [],
    } as unknown as TimeSeriesDatabase;
    const query = { start: 0, end: 20, matchers: [] } as const;
    const originalFrom = Buffer.from;
    const originalConcat = Buffer.concat;
    const fakeBuffer = (length: number) => ({
      length,
      [Symbol.iterator]: function* () { /* CRC input is synthetic for this limit check. */ },
    }) as unknown as Buffer;
    const fromDescriptor = Object.getOwnPropertyDescriptor(Buffer, 'from');
    const concatDescriptor = Object.getOwnPropertyDescriptor(Buffer, 'concat');
    Object.defineProperty(Buffer, 'from', {
      ...fromDescriptor,
      value: (...args: unknown[]) => args[0] === sentinel
        ? fakeBuffer(MAX_REMOTE_READ_RESPONSE_BYTES + 1)
        : Reflect.apply(originalFrom, Buffer, args),
    });
    Object.defineProperty(Buffer, 'concat', {
      ...concatDescriptor,
      value: (list: readonly Uint8Array[], totalLength?: number) => {
        const length = totalLength ?? list.reduce((total, item) => total + (item.byteLength ?? item.length), 0);
        return length > MAX_REMOTE_READ_RESPONSE_BYTES
          ? fakeBuffer(length)
          : Reflect.apply(originalConcat, Buffer, [list, totalLength]);
      },
    });
    try {
      expect(() => encodeRemoteReadSamplesResponse(fakeDatabase, [query], {})).toThrow('Remote read response exceeds');
      expect(() =>
        encodeRemoteReadChunkFrames(fakeDatabase, [query], {}),
      ).toThrow('Remote read frame exceeds');
    } finally {
      if (fromDescriptor) {Object.defineProperty(Buffer, 'from', fromDescriptor);}
      if (concatDescriptor) {Object.defineProperty(Buffer, 'concat', concatDescriptor);}
    }
  });

  test('enforces streamed chunk and series limits across frames', () => {
    const tinyChunk = Buffer.concat([
      protobufInteger(1, 0), protobufInteger(2, 0), protobufInteger(3, 1), protobufBytes(4, Buffer.from([0])),
    ]);
    const tooManyChunks = Buffer.concat([
      ...requestLabels.map((label) => protobufBytes(1, Buffer.concat([
        protobufString(1, label.name), protobufString(2, label.value),
      ]))),
      repeatBuffer(protobufBytes(2, tinyChunk), 1_000_001),
    ]);
    const chunkLimitFrame = remoteReadFrame(Buffer.concat([protobufBytes(1, tooManyChunks), protobufInteger(2, 0)]));
    expect(() => decodeRemoteReadResponse(chunkLimitFrame, 'application/x-streamed-protobuf', 1))
      .toThrow('chunked series exceeds its label or chunk limit');

    const seriesLimitFrame = remoteReadFrame(Buffer.concat([repeatedEmptyMessage(1, 100_001), protobufInteger(2, 0)]));
    expect(() => decodeRemoteReadResponse(seriesLimitFrame, 'application/x-streamed-protobuf', 1))
      .toThrow('Remote read frame exceeds its series limit');

    const maxSeriesFrame = remoteReadFrame(Buffer.concat([repeatedEmptyMessage(1, 100_000), protobufInteger(2, 0)]));
    const oneMoreSeriesFrame = remoteReadFrame(Buffer.concat([protobufBytes(1, Buffer.alloc(0)), protobufInteger(2, 0)]));
    expect(() => decodeRemoteReadResponse(Buffer.concat([maxSeriesFrame, oneMoreSeriesFrame]), 'application/x-streamed-protobuf', 1))
      .toThrow('streamed response exceeds its frame, series, or sample limit');
  }, 120_000);

  test('encodes float histogram chunks and XOR2 samples with start timestamps', async () => {
    const db = await database(true);
    const now = Date.now();
    const floatHistogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'float_histogram' }]),
      timestamp: now + 1,
      histogram: {
        representation: 'float', schema: 0, count: 3, sum: 2.5, zeroCount: 1, zeroThreshold: 0,
        negativeSpans: [{ offset: 0, length: 1 }], negativeCounts: [0.5],
        positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [1.5],
        customValues: [], counterResetHint: 'no-reset',
      },
    });
    const xor2 = createSample({
      labels: normalizeLabels([{ name: '__name__', value: 'started_total' }]),
      timestamp: now + 2, startTimestamp: now, value: 4,
    });
    await db.append([floatHistogram, xor2]);
    const query = { start: now, end: now + 3, matchers: [] } as const;
    const body = encodeRemoteReadSamplesBody(db, [query], {});
    const samples = decodeRemoteReadResponse(body, null, 1)[0] ?? [];
    expect(samples.flatMap(({ samples: entries }) => entries)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'histogram',
        histogram: expect.objectContaining({ representation: 'float', negativeCounts: [0.5], positiveCounts: [1.5] }),
      }),
      expect.objectContaining({ timestamp: now + 2, value: 4 }),
    ]));
    const frames = encodeRemoteReadChunkFrames(db, [query], {});
    expect(decodeRemoteReadResponse(Buffer.concat(frames), 'application/x-streamed-protobuf', 1)[0]?.flatMap(({ samples: entries }) => entries))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'histogram', histogram: expect.objectContaining({ representation: 'float' }) }),
        expect.objectContaining({ timestamp: now + 2, startTimestamp: now, value: 4 }),
      ]));
    await db.close();
  });
});

describe('remote write encoders and decoders', () => {
  test('round trips v1 floats, exemplars and metadata, then applies outgoing labels', () => {
    const sample = createSample({ labels: requestLabels, timestamp: 1_700_000_000_000, value: 3 });
    const exemplar = createExemplar({ seriesLabels: requestLabels, labels: [{ name: 'trace_id', value: 't1' }], timestamp: sample.timestamp, value: 3 });
    const metadata = createMetricMetadata({ metricFamilyName: 'requests_total', type: 'counter', help: 'Request count', unit: 'requests' });
    const encoded = encodeRemoteWriteRequests({ samples: [sample], exemplars: [exemplar], metadata: [metadata] }, writeConfig('prometheus.WriteRequest'), { cluster: 'west' });
    expect(encoded).toHaveLength(1);
    expect(encoded[0]).toMatchObject({ samples: 1, exemplars: 1, histograms: 0, minTimestamp: sample.timestamp, maxTimestamp: sample.timestamp });
    const decoded = decodeRemoteWriteV1Request(encoded[0]!.body);
    expect(decoded.samples[0]).toMatchObject({ value: 3, timestamp: sample.timestamp, labels: normalizeLabels([...requestLabels, { name: 'cluster', value: 'west' }]) });
    expect(decoded.exemplars[0]).toMatchObject({ value: 3, labels: [{ name: 'trace_id', value: 't1' }] });
    expect(decoded.metadata).toEqual([metadata]);
    expect(decodeRemoteWriteV1(encoded[0]!.body)).toEqual(decoded.samples);
  });

  test('skips unknown fields throughout remote write v1 messages', () => {
    const unknown = protobufInteger(99, 7);
    const label = Buffer.concat([
      protobufString(1, '__name__'), protobufString(2, 'requests_total'), unknown,
    ]);
    const sample = Buffer.concat([protobufDouble(1, 3), protobufInteger(2, 123), unknown]);
    const exemplarLabel = Buffer.concat([
      protobufString(1, 'trace_id'), protobufString(2, 'abc'), unknown,
    ]);
    const exemplar = Buffer.concat([
      protobufBytes(1, exemplarLabel), protobufDouble(2, 2), protobufInteger(3, 124), unknown,
    ]);
    const series = Buffer.concat([
      protobufBytes(1, label), protobufBytes(2, sample), protobufBytes(3, exemplar), unknown,
    ]);
    const metadata = Buffer.concat([
      protobufInteger(1, 1), protobufString(2, 'requests_total'),
      protobufString(4, 'Request count'), unknown,
    ]);
    const body = snappyLiteral(Buffer.concat([
      protobufBytes(1, series), protobufBytes(3, metadata), unknown,
    ]));

    expect(decodeRemoteWriteV1Request(body)).toMatchObject({
      samples: [{ timestamp: 123, value: 3, labels: [{ name: '__name__', value: 'requests_total' }] }],
      exemplars: [{ timestamp: 124, value: 2, labels: [{ name: 'trace_id', value: 'abc' }] }],
      metadata: [{ metricFamilyName: 'requests_total', type: 'counter', help: 'Request count' }],
    });
  });

  test('rejects truncated v1 values, invalid metadata, missing names, and oversized snappy headers', () => {
    const label = Buffer.concat([protobufString(1, '__name__'), protobufString(2, 'requests_total')]);
    const truncatedSample = Buffer.concat([protobufKey(1, 1), Buffer.alloc(4)]);
    const sampleSeries = Buffer.concat([protobufBytes(1, label), protobufBytes(2, truncatedSample)]);
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(protobufBytes(1, sampleSeries))))
      .toThrow('Truncated remote write sample value');

    const truncatedExemplar = protobufBytes(3, Buffer.concat([protobufKey(2, 1), Buffer.alloc(4)]));
    const exemplarSeries = Buffer.concat([protobufBytes(1, label), truncatedExemplar]);
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(protobufBytes(1, exemplarSeries))))
      .toThrow('Truncated remote write exemplar value');

    const exemplarLabel = protobufBytes(1, protobufString(1, 'trace_id'));
    const tooManyLabels = Buffer.concat(Array.from({ length: 129 }, () => exemplarLabel));
    const oversizedExemplarSeries = Buffer.concat([
      protobufBytes(1, label), protobufBytes(3, tooManyLabels),
    ]);
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(protobufBytes(1, oversizedExemplarSeries))))
      .toThrow(RemoteWritePayloadTooLargeError);

    const unsupportedMetadata = protobufBytes(3, protobufInteger(1, 8));
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(unsupportedMetadata)))
      .toThrow('Unsupported remote write metric metadata type');
    const missingName = protobufBytes(1, protobufBytes(1, Buffer.concat([
      protobufString(1, 'job'), protobufString(2, 'api'),
    ])));
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(missingName)))
      .toThrow('must include a non-empty __name__ label');

    expect(() => decompressSnappyBlock(protobufVarint(128 * 1024 * 1024 + 1)))
      .toThrow(RemoteWritePayloadTooLargeError);
    expect(() => decompressSnappyBlock(Buffer.from([1, 252])))
      .toThrow('Invalid Snappy literal length');
    expect(() => decompressSnappyBlock(Buffer.from([1])))
      .toThrow('Snappy output length does not match its header');

    const staleValue = Buffer.alloc(8);
    staleValue.writeBigUInt64LE(0x7ff0000000000002n);
    const staleSeries = Buffer.concat([
      protobufBytes(1, label),
      protobufBytes(2, Buffer.concat([protobufKey(1, 1), staleValue, protobufInteger(2, 1_700_000_000_000)])),
    ]);
    expect(decodeRemoteWriteV1(snappyLiteral(protobufBytes(1, staleSeries)))[0]).toMatchObject({ stale: true });
  });

  test('enforces v1 series, sample, exemplar, and metadata request limits', () => {
    const oversizedSamples = v1SeriesWithRepeatedMessages(2, 1_000_001);
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(protobufBytes(1, oversizedSamples))))
      .toThrow('exceeds 1000000 samples');

    const oversizedExemplars = v1SeriesWithRepeatedMessages(3, 1_000_001);
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(protobufBytes(1, oversizedExemplars))))
      .toThrow('exceeds 1000000 exemplars');

    const manySeries = repeatedEmptyMessage(1, 100_001);
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(manySeries)))
      .toThrow('exceeds the series or sample limit');

    const sampleAggregate = Buffer.concat([
      protobufBytes(1, v1SeriesWithRepeatedMessages(2, 500_001)),
      protobufBytes(1, v1SeriesWithRepeatedMessages(2, 500_000)),
    ]);
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(sampleAggregate)))
      .toThrow('exceeds 1000000 samples');

    const exemplarAggregate = Buffer.concat([
      protobufBytes(1, v1SeriesWithRepeatedMessages(3, 500_001)),
      protobufBytes(1, v1SeriesWithRepeatedMessages(3, 500_000)),
    ]);
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(exemplarAggregate)))
      .toThrow('exceeds 1000000 exemplars');

    const metadata = protobufString(2, 'requests_total');
    const manyMetadata = Buffer.concat(Array.from({ length: 100_001 }, () => protobufBytes(3, metadata)));
    expect(() => decodeRemoteWriteV1Request(snappyLiteral(manyMetadata)))
      .toThrow('exceeds 100000 metadata entries');
  }, 180_000);

  test('round trips v2 floats and native histograms and splits batches by sample limit', () => {
    const now = Date.now();
    const float = createSample({ labels: requestLabels, timestamp: now, startTimestamp: now - 100, value: 2 });
    const native = createNativeHistogramSample({ ...histogram, timestamp: now + 1, startTimestamp: now - 100 });
    const metadata = createMetricMetadata({ metricFamilyName: 'requests_total', type: 'counter', help: 'Requests', unit: 'requests' });
    const histogramMetadata = createMetricMetadata({ metricFamilyName: 'latency_seconds', type: 'histogram', help: 'Latency', unit: 'seconds' });
    const append = { samples: [float, native], exemplars: [], metadata: [metadata, histogramMetadata] };
    const encoded = encodeRemoteWriteRequests(append, writeConfig('io.prometheus.write.v2.Request', 'stateless-st'), { zone: 'a' }, true);
    expect(encoded).toHaveLength(1);
    expect(encoded[0]).toMatchObject({ samples: 1, histograms: 1, minTimestamp: now, maxTimestamp: now + 1 });
    const decoded = decodeRemoteWriteV2(encoded[0]!.body, 'stateless-st', true);
    expect(decoded.floatSamplesWritten).toBe(1);
    expect(decoded.histogramsWritten).toBe(1);
    expect(decoded.samples.some((sample) => !('kind' in sample))).toBe(true);
    expect(decoded.samples.some((sample) => sample.kind === 'histogram')).toBe(true);
    expect(decoded.samples[0]?.labels).toContainEqual({ name: 'zone', value: 'a' });
    expect(decoded.metadata).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricFamilyName: 'requests_total', type: 'counter', unit: 'requests' }),
      expect.objectContaining({ metricFamilyName: 'latency_seconds', type: 'histogram', unit: 'seconds' }),
    ]));

    const split = encodeRemoteWriteRequests({ samples: [float, createSample({ ...float, timestamp: now + 2 })], exemplars: [], metadata: [] }, writeConfig('prometheus.WriteRequest', 'none', 1), {});
    expect(split).toHaveLength(2);
    expect(split.map(({ minTimestamp, maxTimestamp }) => [minTimestamp, maxTimestamp])).toEqual([[now, now], [now + 2, now + 2]]);
    expect(split.flatMap(({ body }) => decodeRemoteWriteV1Request(body).samples).map(({ timestamp }) => timestamp)).toEqual([now, now + 2]);
    expect(encodeRemoteWriteRequests({ samples: [], exemplars: [], metadata: [] }, writeConfig('prometheus.WriteRequest'), {})).toEqual([]);
  });

  test('embeds v2 metadata on histogram series and omits metadata without a series', () => {
    const now = Date.now();
    const floatHistogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'latency_float' }]),
      timestamp: now,
      startTimestamp: now - 1,
      histogram: {
        representation: 'float', schema: 0, count: 4, sum: 2.5, zeroCount: 1, zeroThreshold: 0.25,
        negativeSpans: [{ offset: 0, length: 1 }], negativeCounts: [0.5],
        positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [2.5],
        customValues: [], counterResetHint: 'no-reset',
      },
    });
    const customHistogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'request_size' }]),
      timestamp: now + 1,
      startTimestamp: now,
      histogram: {
        representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 2, sum: 3, zeroCount: 0, zeroThreshold: 0,
        negativeSpans: [], negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 2 }], positiveCounts: [1, 1],
        customValues: [1, 2], counterResetHint: 'gauge',
      },
    });
    const metadata = [
      createMetricMetadata({ metricFamilyName: 'latency_float', type: 'histogram', help: 'Latency', unit: 'seconds' }),
      createMetricMetadata({ metricFamilyName: 'request_size', type: 'gaugehistogram', help: 'Request size', unit: 'bytes' }),
      createMetricMetadata({ metricFamilyName: 'unused_metric', type: 'gauge', help: 'No samples', unit: '' }),
    ];
    const encoded = encodeRemoteWriteRequests({
      samples: [floatHistogram, customHistogram], exemplars: [], metadata,
    }, writeConfig('io.prometheus.write.v2.Request'), {}, true);

    expect(encoded).toHaveLength(1);
    expect(encoded[0]).toMatchObject({ samples: 0, histograms: 2, minTimestamp: now, maxTimestamp: now + 1 });
    const decoded = decodeRemoteWriteV2(encoded[0]!.body, 'none', true);
    expect(decoded.histogramsWritten).toBe(2);
    expect(decoded.samples).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'histogram',
        histogram: expect.objectContaining({
          representation: 'float', negativeCounts: [0.5], positiveCounts: [2.5], counterResetHint: 'no-reset',
        }),
      }),
      expect.objectContaining({
        kind: 'histogram', startTimestamp: now,
        histogram: expect.objectContaining({
          schema: CUSTOM_BUCKET_SCHEMA, customValues: [1, 2], positiveCounts: [1, 1], counterResetHint: 'gauge',
        }),
      }),
    ]));
    expect(decoded.metadata.map(({ metricFamilyName }) => metricFamilyName)).toEqual(expect.arrayContaining([
      'latency_float', 'request_size',
    ]));
    expect(decoded.metadata.map(({ metricFamilyName }) => metricFamilyName)).not.toContain('unused_metric');
    expect(decoded.metadata).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricFamilyName: 'request_size', type: 'gaugehistogram' }),
    ]));
  });

  test('converts NHCBs to classic series and assigns exemplars to their buckets', () => {
    const source = customHistogramSample(1_000);
    const exemplar = createExemplar({
      seriesLabels: source.labels,
      labels: [{ name: 'trace_id', value: 'trace-1' }],
      timestamp: source.timestamp,
      value: 1.5,
    });
    const metadata = createMetricMetadata({
      metricFamilyName: 'request_size', type: 'histogram', help: 'Request size', unit: 'bytes',
    });
    const config = {
      ...writeConfig('io.prometheus.write.v2.Request'),
      convertNHCBToClassic: true,
      sendNativeHistograms: false,
    };
    const encoded = encodeRemoteWriteRequests({
      samples: [source], exemplars: [exemplar], metadata: [metadata],
    }, config, {});
    const decoded = decodeRemoteWriteV2(encoded[0]!.body);

    expect(encoded[0]).toMatchObject({ samples: 5, histograms: 0, exemplars: 1 });
    expect(decoded.samples).toEqual(expect.arrayContaining([
      expect.objectContaining({
        timestamp: source.timestamp, value: 2,
        labels: expect.arrayContaining([
          { name: '__name__', value: 'request_size_bucket' }, { name: 'le', value: '1.0' },
        ]),
      }),
      expect.objectContaining({
        timestamp: source.timestamp, value: 3,
        labels: expect.arrayContaining([
          { name: '__name__', value: 'request_size_bucket' }, { name: 'le', value: '2.0' },
        ]),
      }),
      expect.objectContaining({
        timestamp: source.timestamp, value: 4,
        labels: expect.arrayContaining([
          { name: '__name__', value: 'request_size_bucket' }, { name: 'le', value: '+Inf' },
        ]),
      }),
      expect.objectContaining({ value: 4, labels: expect.arrayContaining([{ name: '__name__', value: 'request_size_count' }]) }),
      expect.objectContaining({ value: 3, labels: expect.arrayContaining([{ name: '__name__', value: 'request_size_sum' }]) }),
    ]));
    expect(decoded.exemplars[0]?.seriesLabels).toEqual(expect.arrayContaining([
      { name: '__name__', value: 'request_size_bucket' }, { name: 'le', value: '2.0' },
    ]));
    expect(decoded.metadata.map(({ metricFamilyName }) => metricFamilyName).sort()).toEqual([
      'request_size_bucket', 'request_size_bucket', 'request_size_bucket', 'request_size_count', 'request_size_sum',
    ]);
    expect(decoded.metadata).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricFamilyName: 'request_size_bucket', type: 'histogram', help: 'Request size', unit: 'bytes' }),
      expect.objectContaining({ metricFamilyName: 'request_size_count', type: 'histogram', help: 'Request size', unit: 'bytes' }),
      expect.objectContaining({ metricFamilyName: 'request_size_sum', type: 'histogram', help: 'Request size', unit: 'bytes' }),
    ]));
  });

  test('uses the histogram total for the positive-infinity bucket', () => {
    const source = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'partial_histogram' }]),
      timestamp: 1_500,
      histogram: {
        representation: 'integer', schema: CUSTOM_BUCKET_SCHEMA, count: 5n, sum: 3,
        zeroCount: 0n, zeroThreshold: 0, negativeSpans: [], negativeDeltas: [],
        positiveSpans: [{ offset: 0, length: 1 }], positiveDeltas: [2n], customValues: [],
      },
    });
    const encoded = encodeRemoteWriteRequests({ samples: [source], exemplars: [], metadata: [] }, {
      ...writeConfig('prometheus.WriteRequest'), convertNHCBToClassic: true, sendNativeHistograms: false,
    }, {});
    const decoded = decodeRemoteWriteV1(encoded[0]!.body);
    expect(decoded).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 5, labels: expect.arrayContaining([
        { name: '__name__', value: 'partial_histogram_bucket' }, { name: 'le', value: '+Inf' },
      ]) }),
      expect.objectContaining({ value: 5, labels: expect.arrayContaining([{ name: '__name__', value: 'partial_histogram_count' }]) }),
    ]));
  });

  test('accumulates integer NHCB populations exactly and converts float NHCB populations', () => {
    const largeCount = (1n << 53n) + 1n;
    const integerHistogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'large_histogram' }]),
      timestamp: 1_600,
      histogram: {
        representation: 'integer', schema: CUSTOM_BUCKET_SCHEMA, count: largeCount + 2n, sum: 0,
        zeroCount: 0n, zeroThreshold: 0, negativeSpans: [], negativeDeltas: [],
        positiveSpans: [{ offset: 0, length: 3 }], positiveDeltas: [largeCount, -largeCount + 1n, 0n],
        customValues: [1, 2],
      },
    });
    const floatHistogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'float_nhcb' }]),
      timestamp: 1_601,
      histogram: {
        representation: 'float', schema: CUSTOM_BUCKET_SCHEMA, count: 4, sum: 5,
        zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 3 }], positiveCounts: [1.5, 0.5, 2],
        customValues: [1, 2],
      },
    });
    const encoded = encodeRemoteWriteRequests({
      samples: [integerHistogram, floatHistogram], exemplars: [], metadata: [],
    }, { ...writeConfig('prometheus.WriteRequest'), convertNHCBToClassic: true, sendNativeHistograms: false }, {});
    const decoded = decodeRemoteWriteV1(encoded[0]!.body);
    const integerUpperBound = decoded.find((sample) => sample.labels.some(({ name, value }) => name === '__name__' && value === 'large_histogram_bucket')
      && sample.labels.some(({ name, value }) => name === 'le' && value === '2.0'));
    const floatUpperBound = decoded.find((sample) => sample.labels.some(({ name, value }) => name === '__name__' && value === 'float_nhcb_bucket')
      && sample.labels.some(({ name, value }) => name === 'le' && value === '2.0'));

    expect(integerUpperBound?.value).toBe(Number((1n << 53n) + 2n));
    expect(floatUpperBound?.value).toBe(2);
  });

  test('stales retired NHCB buckets and the classic series when layouts or sample types change', () => {
    const config = { ...writeConfig('io.prometheus.write.v2.Request'), convertNHCBToClassic: true };
    const layoutState = new Map();
    const first = customHistogramSample(2_000);
    encodeRemoteWriteRequests({ samples: [first], exemplars: [], metadata: [] }, config, {}, false, layoutState);
    const changed = customHistogramSample(2_001, [1, 3]);
    const changedResult = encodeRemoteWriteRequests(
      { samples: [changed], exemplars: [], metadata: [] }, config, {}, false, layoutState,
    );
    const changedSamples = decodeRemoteWriteV2(changedResult[0]!.body).samples;
    const retiredBucket = changedSamples.find((sample) => sample.labels.some(({ name, value }) => name === 'le' && value === '2.0'));
    expect(retiredBucket).toMatchObject({ timestamp: 2_001, stale: true });
    expect(retiredBucket && Number.isNaN(retiredBucket.value)).toBe(true);

    const typeState = new Map();
    const converted = customHistogramSample(3_000);
    encodeRemoteWriteRequests({ samples: [converted], exemplars: [], metadata: [] }, config, {}, false, typeState);
    const replacement = createSample({ labels: converted.labels, timestamp: 3_001, value: 8 });
    const typeResult = encodeRemoteWriteRequests(
      { samples: [replacement], exemplars: [], metadata: [] }, config, {}, false, typeState,
    );
    const typeSamples = decodeRemoteWriteV2(typeResult[0]!.body).samples;
    expect(typeSamples).toEqual(expect.arrayContaining([
      expect.objectContaining({ timestamp: 3_001, value: 8, labels: converted.labels }),
      expect.objectContaining({ timestamp: 3_001, stale: true, value: Number.NaN }),
    ]));

    const staleState = new Map();
    const staleSource = customHistogramSample(4_000);
    encodeRemoteWriteRequests({ samples: [staleSource], exemplars: [], metadata: [] }, config, {}, false, staleState);
    const staleMarker = createSample({
      labels: staleSource.labels, timestamp: 4_001, value: Number.NaN, stale: true,
    });
    const staleResult = encodeRemoteWriteRequests(
      { samples: [staleMarker], exemplars: [], metadata: [] }, config, {}, false, staleState,
    );
    const staleSamples = decodeRemoteWriteV2(staleResult[0]!.body).samples;
    expect(staleSamples).toHaveLength(5);
    expect(staleSamples.every((sample) => sample.stale)).toBe(true);
    expect(staleSamples.every((sample) => sample.timestamp === 4_001)).toBe(true);
  });

  test('retires the active bucket layout without duplicates on a layout-changing stale marker', () => {
    const config = { ...writeConfig('io.prometheus.write.v2.Request'), convertNHCBToClassic: true };
    const untrackedStale = customHistogramSample(4_490, [1, 2], { stale: true });
    const untrackedResult = encodeRemoteWriteRequests(
      { samples: [untrackedStale], exemplars: [], metadata: [] }, config, {},
    );
    const untrackedSamples = decodeRemoteWriteV2(untrackedResult[0]!.body).samples;
    expect(untrackedSamples).toHaveLength(5);
    expect(untrackedSamples.every((sample) => sample.stale)).toBe(true);

    const sameLayoutState = new Map();
    const activeLayout = customHistogramSample(4_495);
    encodeRemoteWriteRequests({ samples: [activeLayout], exemplars: [], metadata: [] }, config, {}, false, sameLayoutState);
    const sameLayoutStale = customHistogramSample(4_496, [1, 2], { stale: true });
    const sameLayoutResult = encodeRemoteWriteRequests(
      { samples: [sameLayoutStale], exemplars: [], metadata: [] }, config, {}, false, sameLayoutState,
    );
    const sameLayoutSamples = decodeRemoteWriteV2(sameLayoutResult[0]!.body).samples;
    expect(sameLayoutSamples).toHaveLength(5);
    expect(sameLayoutSamples.every((sample) => sample.stale)).toBe(true);

    const state = new Map();
    const first = customHistogramSample(4_500);
    encodeRemoteWriteRequests({ samples: [first], exemplars: [], metadata: [] }, config, {}, false, state);
    const stale = customHistogramSample(4_501, [1, 3], { stale: true });
    const result = encodeRemoteWriteRequests({ samples: [stale], exemplars: [], metadata: [] }, config, {}, false, state);
    const staleSamples = decodeRemoteWriteV2(result[0]!.body).samples;
    const bucketNames = staleSamples
      .filter((sample) => sample.labels.some(({ name, value }) => name === '__name__' && value === 'request_size_bucket'))
      .map((sample) => sample.labels.find(({ name }) => name === 'le')?.value);

    expect(bucketNames).toEqual(['+Inf', '1.0', '2.0', '3.0'].sort());
    expect(new Set(bucketNames).size).toBe(bucketNames.length);
    expect(staleSamples).toHaveLength(6);
    expect(staleSamples.every((sample) => sample.stale)).toBe(true);
  });

  test('does not remap exemplars with a disabled conversion setting', () => {
    const convertedConfig = { ...writeConfig('io.prometheus.write.v2.Request'), convertNHCBToClassic: true };
    const state = new Map();
    const source = customHistogramSample(4_750);
    encodeRemoteWriteRequests({ samples: [source], exemplars: [], metadata: [] }, convertedConfig, {}, false, state);
    const exemplar = createExemplar({
      seriesLabels: source.labels,
      labels: [{ name: 'trace_id', value: 'trace-disabled' }],
      timestamp: source.timestamp,
      value: 1.5,
    });
    const result = encodeRemoteWriteRequests({ samples: [], exemplars: [exemplar], metadata: [] }, writeConfig('io.prometheus.write.v2.Request'), {}, false, state);
    const decoded = decodeRemoteWriteV2(result[0]!.body);
    expect(decoded.exemplars[0]?.seriesLabels).toEqual(source.labels);
  });

  test('retires converted series before forwarding a different native histogram type', () => {
    const config = { ...writeConfig('io.prometheus.write.v2.Request'), convertNHCBToClassic: true };
    const state = new Map();
    const converted = customHistogramSample(5_000);
    encodeRemoteWriteRequests({ samples: [converted], exemplars: [], metadata: [] }, config, {}, false, state);
    const native = createNativeHistogramSample({ ...histogram, labels: converted.labels, timestamp: 5_001 });
    const result = encodeRemoteWriteRequests(
      { samples: [native], exemplars: [], metadata: [] }, config, {}, false, state,
    );
    const decoded = decodeRemoteWriteV2(result[0]!.body);
    expect(decoded.histogramsWritten).toBe(1);
    expect(decoded.samples).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'histogram', timestamp: 5_001 }),
      expect.objectContaining({ stale: true, timestamp: 5_001 }),
    ]));
  });

  test('encodes v1 stale samples and histograms with sorted samples and external label precedence', () => {
    const replacedLabels = normalizeLabels([
      ...requestLabels,
      { name: 'cluster', value: '' },
    ]);
    const retainedLabels = normalizeLabels([
      ...requestLabels,
      { name: 'cluster', value: 'existing' },
    ]);
    const samples = [
      createSample({ labels: replacedLabels, timestamp: 5, value: 2 }),
      createSample({ labels: replacedLabels, timestamp: -1, value: 1 }),
      createSample({ labels: replacedLabels, timestamp: 7, value: Number.NaN, stale: true }),
      createSample({ labels: retainedLabels, timestamp: 3, value: 4 }),
    ];
    const native = createNativeHistogramSample({
      ...histogram,
      labels: normalizeLabels([{ name: '__name__', value: 'latency_native' }]),
      timestamp: 9,
      startTimestamp: 4,
    });
    const nativeWithoutStart = createNativeHistogramSample({
      ...histogram,
      labels: normalizeLabels([{ name: '__name__', value: 'latency_native_without_start' }]),
      timestamp: 11,
    });
    const encoded = encodeRemoteWriteRequests({ samples: [...samples, native, nativeWithoutStart], exemplars: [], metadata: [] },
      writeConfig('prometheus.WriteRequest'), { cluster: 'west' });

    expect(encoded).toHaveLength(1);
    expect(encoded[0]).toMatchObject({ samples: 4, histograms: 2, exemplars: 0, minTimestamp: -1, maxTimestamp: 11 });
    expect(encoded[0]?.body.length).toBeGreaterThan(0);
  });

  test('filters disabled or invalid remote write data and supports externally supplied metric names', () => {
    const unnamedLabels = normalizeLabels([{ name: 'job', value: 'api' }]);
    const unnamed = createSample({ labels: unnamedLabels, timestamp: 1, value: 1 });
    const unnamedExemplar = createExemplar({
      seriesLabels: unnamedLabels, labels: [{ name: 'trace_id', value: 'trace' }], timestamp: 1, value: 1,
    });
    const metadata = createMetricMetadata({ metricFamilyName: 'unused_metric', type: 'gauge', help: 'Unused', unit: '' });
    const native = createNativeHistogramSample({ ...histogram, labels: requestLabels, timestamp: 2 });
    const disabled = encodeRemoteWriteRequests({
      samples: [unnamed, native], exemplars: [unnamedExemplar], metadata: [metadata],
    }, {
      ...writeConfig('prometheus.WriteRequest'),
      sendNativeHistograms: false,
      sendExemplars: false,
      sendMetadata: false,
    }, {});
    expect(disabled).toEqual([]);

    const invalidExemplar = encodeRemoteWriteRequests({ samples: [], exemplars: [unnamedExemplar], metadata: [] },
      writeConfig('prometheus.WriteRequest'), {});
    expect(invalidExemplar).toEqual([]);

    const externallyNamed = encodeRemoteWriteRequests({ samples: [unnamed], exemplars: [], metadata: [] },
      writeConfig('prometheus.WriteRequest'), { __name__: 'external_metric' });
    expect(decodeRemoteWriteV1Request(externallyNamed[0]!.body).samples[0]?.labels)
      .toContainEqual({ name: '__name__', value: 'external_metric' });

    const droppedMetadata = encodeRemoteWriteRequests({ samples: [], exemplars: [], metadata: [metadata] }, {
      ...writeConfig('io.prometheus.write.v2.Request', 'stateless-st'),
      writeRelabelConfigs: [{
        sourceLabels: ['__name__'], separator: ';', regex: 'unused_metric', replacement: '$1', action: 'drop',
      }],
    }, {});
    expect(droppedMetadata).toEqual([]);
  });

  test('derives v2 metadata from type and unit labels and attaches it to exemplar-only series', () => {
    const labels = (name: string, type?: string, unit?: string) => normalizeLabels([
      { name: '__name__', value: name },
      ...(type === undefined ? [] : [{ name: '__type__', value: type }]),
      ...(unit === undefined ? [] : [{ name: '__unit__', value: unit }]),
    ]);
    const plainSamples = [
      createSample({ labels: labels('plain_metric'), timestamp: 1, startTimestamp: 1, value: 1 }),
      createSample({ labels: labels('plain_metric'), timestamp: 2, startTimestamp: 1, value: 2 }),
    ];
    const unitSample = createSample({ labels: labels('unit_metric', undefined, 'seconds'), timestamp: 3, startTimestamp: 1, value: 3 });
    const invalidTypeSample = createSample({ labels: labels('invalid_type_metric', 'custom_type'), timestamp: 4, startTimestamp: 1, value: 4 });
    const validTypeSample = createSample({ labels: labels('typed_metric', 'gauge'), timestamp: 5, startTimestamp: 1, value: 5 });
    const histogramSample = createNativeHistogramSample({
      ...histogram,
      labels: labels('histogram_only'),
      timestamp: 6,
      startTimestamp: 1,
    });
    const histogramWithFloatLabels = createNativeHistogramSample({
      ...histogram,
      labels: labels('plain_metric'),
      timestamp: 7,
      startTimestamp: 1,
    });
    const matchingExemplar = createExemplar({
      seriesLabels: labels('plain_metric'),
      labels: [{ name: 'trace_id', value: 'matching' }], timestamp: 8, value: 8,
    });
    const metadata = [
      createMetricMetadata({ metricFamilyName: 'histogram_only', type: 'histogram', help: 'Histogram', unit: 'items' }),
      createMetricMetadata({ metricFamilyName: 'histogram_only', type: 'gauge', help: 'Ignored duplicate', unit: '' }),
    ];
    const encoded = encodeRemoteWriteRequests({
      samples: [...plainSamples, unitSample, invalidTypeSample, validTypeSample, histogramSample, histogramWithFloatLabels],
      exemplars: [matchingExemplar],
      metadata,
    }, writeConfig('io.prometheus.write.v2.Request'), {}, true)[0];
    expect(encoded).toBeDefined();
    const decoded = decodeRemoteWriteV2(encoded!.body, 'none', true);
    expect(decoded.samples).toHaveLength(7);
    expect(decoded.exemplars).toHaveLength(1);
    expect(decoded.metadata).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricFamilyName: 'unit_metric', type: 'unknown', help: '', unit: 'seconds' }),
      expect.objectContaining({ metricFamilyName: 'invalid_type_metric', type: 'unknown', help: '', unit: '' }),
      expect.objectContaining({ metricFamilyName: 'typed_metric', type: 'gauge', help: '', unit: '' }),
      expect.objectContaining({ metricFamilyName: 'histogram_only', type: 'histogram', help: 'Histogram', unit: 'items' }),
    ]));

    const exemplarOnly = createExemplar({
      seriesLabels: labels('exemplar_only'),
      labels: [{ name: 'trace_id', value: 'exemplar' }], timestamp: 7, value: 7,
    });
    const exemplarOnlyRequest = encodeRemoteWriteRequests({
      samples: [], exemplars: [exemplarOnly],
      metadata: [createMetricMetadata({ metricFamilyName: 'exemplar_only', type: 'counter', help: 'Exemplar', unit: 'events' })],
    }, writeConfig('io.prometheus.write.v2.Request', 'none'), {}, true)[0];
    expect(exemplarOnlyRequest?.body.length).toBeGreaterThan(0);
    expect(decodeRemoteWriteV2(exemplarOnlyRequest!.body, 'none', true).metadata).toEqual([
      expect.objectContaining({ metricFamilyName: 'exemplar_only', type: 'counter', help: 'Exemplar', unit: 'events' }),
    ]);

    const metadataOnlyMetadata = createMetricMetadata({
      metricFamilyName: 'metadata_only', type: 'gauge', help: 'Metadata', unit: '',
    });
    const metadataOnly = encodeRemoteWriteRequests({
      samples: [], exemplars: [], metadata: [metadataOnlyMetadata],
    }, writeConfig('io.prometheus.write.v2.Request'), {});
    expect(metadataOnly).toEqual([]);

    const labelsWithoutTypeUnit = encodeRemoteWriteRequests({
      samples: [createSample({ labels: labels('metadata_only'), timestamp: 9, value: 9 })],
      exemplars: [], metadata: [metadataOnlyMetadata],
    }, writeConfig('io.prometheus.write.v2.Request'), {})[0];
    expect(labelsWithoutTypeUnit?.body.length).toBeGreaterThan(0);
  });

  test('filters exemplars to split series and preserves metadata in both write protocols', () => {
    const labelsA = normalizeLabels([{ name: '__name__', value: 'split_a' }]);
    const labelsB = normalizeLabels([{ name: '__name__', value: 'split_b' }]);
    const labelsOrphan = normalizeLabels([{ name: '__name__', value: 'orphan' }]);
    const samples = [
      createSample({ labels: labelsA, timestamp: 10, startTimestamp: 1, value: 1 }),
      createSample({ labels: labelsB, timestamp: 20, startTimestamp: 1, value: 2 }),
    ];
    const exemplars = [
      createExemplar({ seriesLabels: labelsA, labels: [], timestamp: 11, value: 1 }),
      createExemplar({ seriesLabels: labelsB, labels: [], timestamp: 21, value: 2 }),
      createExemplar({ seriesLabels: labelsOrphan, labels: [], timestamp: 30, value: 3 }),
    ];
    const metadata = [
      createMetricMetadata({ metricFamilyName: 'split_a', type: 'counter', help: 'A', unit: '' }),
      createMetricMetadata({ metricFamilyName: 'split_b', type: 'gauge', help: 'B', unit: '' }),
    ];
    const append = { samples, exemplars, metadata };
    const v1 = encodeRemoteWriteRequests(append, writeConfig('prometheus.WriteRequest', 'none', 1), {});
    expect(v1).toHaveLength(3);
    expect(decodeRemoteWriteV1Request(v1[0]!.body).exemplars.map((exemplar) => exemplar.seriesLabels))
      .toEqual([labelsA]);
    expect(decodeRemoteWriteV1Request(v1[1]!.body).exemplars.map((exemplar) => exemplar.seriesLabels))
      .toEqual([labelsB]);
    expect(decodeRemoteWriteV1Request(v1[1]!.body).metadata).toEqual([]);
    expect(decodeRemoteWriteV1Request(v1[2]!.body).exemplars.map((exemplar) => exemplar.seriesLabels))
      .toEqual([labelsOrphan]);
    expect(decodeRemoteWriteV1Request(v1[2]!.body).metadata).toEqual([]);

    const v2 = encodeRemoteWriteRequests({ ...append, exemplars: [] },
      writeConfig('io.prometheus.write.v2.Request', 'stateless-st', 1), {}, true);
    expect(v2).toHaveLength(2);
    expect(decodeRemoteWriteV2(v2[0]!.body, 'none', true).metadata.map((entry) => entry.metricFamilyName))
      .toEqual(['split_a']);
    expect(decodeRemoteWriteV2(v2[1]!.body, 'none', true).metadata.map((entry) => entry.metricFamilyName))
      .toEqual(['split_b']);
  });

  test('decodes v2 symbols, metadata, samples, stale markers and packed exemplar labels', () => {
    const symbols = ['', '__name__', 'requests_total', 'job', 'api', '__type__', 'counter', '__unit__', 'requests', 'trace_id', 'trace-1', 'help'];
    const staleValue = Buffer.alloc(8);
    staleValue.writeBigUInt64LE(0x7ff0000000000002n);
    const staleSample = Buffer.concat([protobufKey(1, 1), staleValue, protobufInteger(2, 101), protobufInteger(3, 100)]);
    const series = v2Series([1, 2, 3, 4], {
      samples: [v2Sample(100, 4, 90), staleSample],
      exemplars: [v2Exemplar([9, 10], 100, 4)],
      metadata: v2Metadata(1, 11, 8),
    });

    const decoded = decodeRemoteWriteV2(v2Request(symbols, [series]), 'none', true);
    expect(decoded).toMatchObject({ floatSamplesWritten: 2, histogramsWritten: 0, exemplarsWritten: 1 });
    expect(decoded.samples[0]).toMatchObject({ timestamp: 100, startTimestamp: 90, value: 4 });
    expect(decoded.samples[0]?.labels).toEqual(expect.arrayContaining([
      { name: '__type__', value: 'counter' }, { name: '__unit__', value: 'requests' },
    ]));
    expect(decoded.samples[1]).toMatchObject({ timestamp: 101, stale: true });
    expect(decoded.exemplars[0]).toMatchObject({ timestamp: 100, value: 4, labels: [{ name: 'trace_id', value: 'trace-1' }] });
    expect(decoded.metadata).toEqual([expect.objectContaining({
      metricFamilyName: 'requests_total', type: 'counter', help: 'help', unit: 'requests',
    })]);

    const defaults = decodeRemoteWriteV2(v2Request(['', '__name__', 'just_metric'], [
      v2Series([1, 2], { samples: [v2Sample(5)] }),
    ]));
    expect(defaults.samples[0]?.timestamp).toBe(5);
    expect(defaults.samples[0]?.labels).toEqual([{ name: '__name__', value: 'just_metric' }]);

    const metadataWithoutType = decodeRemoteWriteV2(v2Request(['', '__name__', 'untyped_metric'], [
      v2Series([1, 2], {
        samples: [v2Sample(6)],
        metadata: Buffer.concat([protobufInteger(3, 0), protobufInteger(4, 0)]),
      }),
    ]), 'none', true);
    expect(metadataWithoutType.metadata[0]).toMatchObject({
      metricFamilyName: 'untyped_metric', type: 'unknown', help: '', unit: '',
    });
  });

  test('async v2 decoding matches sync samples and handles large and invalid exemplars', async () => {
    const symbols = [
      '', '__name__', 'requests_total', 'job', 'api', 'latency_seconds', 'trace_id', 'trace-1',
      'help', 'requests', 'seconds',
    ];
    const largeSample = Buffer.concat([v2Sample(100, 4, 90), protobufBytes(99, Buffer.alloc(4_100))]);
    const largeExemplar = Buffer.concat([v2Exemplar([6, 7], 100, 4), protobufBytes(99, Buffer.alloc(4_100))]);
    const histogramSpan = Buffer.concat([protobufInteger(1, zigzag(0)), protobufInteger(2, 2)]);
    const histogram = Buffer.concat([
      protobufInteger(1, 9),
      protobufDouble(3, 2.5),
      protobufInteger(4, zigzag(-53)),
      protobufDouble(5, 0),
      protobufInteger(6, 0),
      protobufBytes(11, histogramSpan),
      protobufBytes(12, packedVarints([zigzag(2), zigzag(1)])),
      protobufInteger(14, 3),
      protobufInteger(15, 200),
      protobufBytes(16, packedDoubles([0.5, 1.5])),
      protobufInteger(17, 180),
    ]);
    const request = v2Request(symbols, [
      v2Series([1, 2, 3, 4], {
        samples: [largeSample],
        exemplars: [largeExemplar],
        metadata: v2Metadata(1, 8, 9),
      }),
      v2Series([1, 5, 3, 4], {
        histograms: [histogram],
        metadata: v2Metadata(3, 8, 10),
      }),
    ]);
    const syncDecoded = decodeRemoteWriteV2(request, 'none', true);
    const checkTimeout = vi.fn();
    const asyncDecoded = await decodeRemoteWriteV2Async(request, 'none', true, checkTimeout);
    expect(asyncDecoded).toEqual(syncDecoded);
    expect(checkTimeout).toHaveBeenCalled();

    const oversizedSymbols = ['', '__name__', 'oversized_exemplar'];
    const oversizedLabelRefs: number[] = [];
    for (let index = 0; index < 257; index += 1) {
      const suffix = String(index).padStart(3, '0');
      oversizedLabelRefs.push(oversizedSymbols.length);
      oversizedSymbols.push(`trace_${suffix}`);
      oversizedLabelRefs.push(oversizedSymbols.length);
      oversizedSymbols.push(`value_${suffix}`);
    }
    const oversizedExemplarRequest = v2Request(oversizedSymbols, [
      v2Series([1, 2], { exemplars: [v2Exemplar(oversizedLabelRefs)] }),
    ]);
    await expect(decodeRemoteWriteV2Async(oversizedExemplarRequest))
      .rejects.toThrow('Exemplar labels exceed 128 characters');
  });

  test('decodes native histograms, custom boundaries and stateless start timestamps', () => {
    const symbols = ['', '__name__', 'latency_seconds', 'job', 'api', 'seconds', 'help'];
    const span = Buffer.concat([protobufInteger(1, zigzag(0)), protobufInteger(2, 2)]);
    const histogramMessage = Buffer.concat([
      protobufInteger(1, 9),
      protobufDouble(3, 2.5),
      protobufInteger(4, zigzag(-53)),
      protobufDouble(5, 0),
      protobufInteger(6, 0),
      protobufBytes(11, span),
      protobufBytes(12, packedVarints([zigzag(2), zigzag(1)])),
      protobufInteger(14, 3),
      protobufInteger(15, 200),
      protobufBytes(16, packedDoubles([0.5, 1.5])),
      protobufInteger(17, 180),
    ]);
    const series = v2Series([1, 2, 3, 4], {
      histograms: [histogramMessage],
      metadata: v2Metadata(3, 6, 5),
    });
    const decoded = decodeRemoteWriteV2(v2Request(symbols, [series]), 'stateless-st', true);
    expect(decoded.histogramsWritten).toBe(1);
    expect(decoded.samples[0]).toMatchObject({
      kind: 'histogram', timestamp: 200, startTimestamp: 180,
      labels: expect.arrayContaining([{ name: '__type__', value: 'histogram' }, { name: '__unit__', value: 'seconds' }]),
      histogram: {
        representation: 'integer', count: 9n, sum: 2.5, zeroCount: 0n, zeroThreshold: 0,
        positiveSpans: [{ offset: 0, length: 2 }], positiveDeltas: [2n, 1n],
        customValues: [0.5, 1.5], counterResetHint: 'gauge',
      },
    });

    const floatSpan = Buffer.concat([protobufInteger(1, zigzag(0)), protobufInteger(2, 1)]);
    const floatHistogram = Buffer.concat([
      protobufDouble(2, 2.5), protobufDouble(3, 3.5), protobufDouble(7, 1),
      protobufBytes(11, floatSpan),
      protobufBytes(13, packedDoubles([1.25])), protobufInteger(15, 201),
    ]);
    const floatDecoded = decodeRemoteWriteV2(v2Request(['', '__name__', 'float_hist'], [
      v2Series([1, 2], { histograms: [floatHistogram] }),
    ]));
    expect(floatDecoded.samples[0]).toMatchObject({
      kind: 'histogram', histogram: { representation: 'float', count: 2.5, sum: 3.5, zeroCount: 1, positiveCounts: [1.25] },
    });
  });

  test('preserves stale v2 histograms and identifies unsupported remote-write modes', () => {
    const staleSum = Buffer.alloc(8);
    staleSum.writeBigUInt64LE(0x7ff0000000000002n);
    const staleHistogram = Buffer.concat([
      Buffer.concat([protobufKey(3, 1), staleSum]),
      protobufInteger(15, 200),
      protobufInteger(17, 180),
    ]);
    const decoded = decodeRemoteWriteV2(v2Request(['', '__name__', 'stale_histogram'], [
      v2Series([1, 2], { histograms: [staleHistogram] }),
    ]));
    expect(decoded.samples[0]).toMatchObject({
      kind: 'histogram', timestamp: 200, startTimestamp: 180, stale: true,
    });

    const unsupported = new RemoteWriteUnsupportedError('unsupported mode');
    expect(unsupported).toBeInstanceOf(Error);
    expect(unsupported.name).toBe('RemoteWriteUnsupportedError');
  });

  test('decodes unpacked protobuf fields and skips unknown v2 extensions', () => {
    const symbols = ['', '__name__', 'float_metric', 'trace_id', 'trace-value', 'help', 'unit', 'integer_histogram', 'float_histogram'];
    const unknown = protobufInteger(99, 1);
    const span = Buffer.concat([protobufInteger(1, zigzag(0)), protobufInteger(2, 1), unknown]);
    const floatSeries = Buffer.concat([
      protobufInteger(1, 1), protobufInteger(1, 2),
      protobufBytes(2, Buffer.concat([v2Sample(10), unknown])),
      protobufBytes(4, Buffer.concat([
        protobufInteger(1, 3), protobufInteger(1, 4), protobufDouble(2, 2), protobufInteger(3, 10), unknown,
      ])),
      protobufBytes(5, Buffer.concat([v2Metadata(1, 5, 6), unknown])),
      unknown,
    ]);
    const integerHistogram = Buffer.concat([
      protobufInteger(1, 3), protobufDouble(3, 1),
      protobufBytes(8, span), protobufInteger(9, zigzag(1)),
      protobufBytes(11, span), protobufInteger(12, zigzag(1)),
      protobufInteger(15, 20), unknown,
    ]);
    const integerSeries = Buffer.concat([
      protobufInteger(1, 1), protobufInteger(1, 7),
      protobufBytes(3, integerHistogram), unknown,
    ]);
    const floatHistogram = Buffer.concat([
      protobufDouble(2, 3), protobufDouble(3, 1), protobufDouble(7, 0),
      protobufBytes(8, span), protobufDouble(10, 1),
      protobufBytes(11, span), protobufDouble(13, 1),
      protobufInteger(15, 30), unknown,
    ]);
    const floatHistogramSeries = Buffer.concat([
      protobufInteger(1, 1), protobufInteger(1, 8),
      protobufBytes(3, floatHistogram),
    ]);
    const request = Buffer.concat([
      ...symbols.map((symbol) => protobufString(4, symbol)),
      protobufBytes(5, floatSeries), protobufBytes(5, integerSeries), protobufBytes(5, floatHistogramSeries), unknown,
    ]);
    const decoded = decodeRemoteWriteV2(snappyLiteral(request));
    expect(decoded).toMatchObject({ floatSamplesWritten: 1, histogramsWritten: 2, exemplarsWritten: 1 });
    expect(decoded.exemplars[0]).toMatchObject({ labels: [{ name: 'trace_id', value: 'trace-value' }] });
    expect(decoded.samples.filter((sample) => sample.kind === 'histogram').map((sample) => sample.histogram.representation))
      .toEqual(['integer', 'float']);
  });

  test('covers malformed histogram primitives and oversized v2 references', () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'wire_histogram' }]);
    expect(decodeRemoteHistogramSample(Buffer.alloc(0), labels)).toMatchObject({
      kind: 'histogram', histogram: { representation: 'integer', count: 0n, zeroCount: 0n },
    });
    const zeroSpan = Buffer.concat([protobufInteger(1, zigzag(0)), protobufInteger(2, 1)]);
    expect(decodeRemoteHistogramSample(Buffer.concat([
      protobufBytes(11, zeroSpan), protobufDouble(13, 0),
    ]), labels)).toMatchObject({
      kind: 'histogram', histogram: { representation: 'float', count: 0, zeroCount: 0 },
    });

    expect(() => decodeRemoteHistogramSample(
      Buffer.concat([protobufKey(3, 1), Buffer.from([0, 0, 0])]), labels,
    )).toThrow('Truncated Histogram sum double');
    expect(() => decodeRemoteHistogramSample(protobufBytes(10, Buffer.from([1])), labels))
      .toThrow('Negative histogram count length is not a multiple of eight bytes');

    const oversizedSpanOffset = protobufBytes(8, protobufInteger(1, 0x1_0000_0000n));
    expect(() => decodeRemoteHistogramSample(oversizedSpanOffset, labels)).toThrow('Histogram span offset exceeds sint32');
    const oversizedSpanLength = protobufBytes(8, protobufInteger(2, 0x1_0000_0000n));
    expect(() => decodeRemoteHistogramSample(oversizedSpanLength, labels)).toThrow('Histogram span length exceeds uint32');
    expect(() => decodeRemoteHistogramSample(protobufInteger(4, 0x1_0000_0000n), labels))
      .toThrow('Histogram schema exceeds sint32');

    const customHistogram = Buffer.concat([
      protobufInteger(1, 1), protobufInteger(4, zigzag(CUSTOM_BUCKET_SCHEMA)), protobufDouble(16, 1),
    ]);
    expect(decodeRemoteHistogramSample(customHistogram, labels)).toMatchObject({
      kind: 'histogram', histogram: { schema: CUSTOM_BUCKET_SCHEMA, customValues: [1] },
    });

    const symbols = ['', '__name__', 'metric', 'trace_id', 'trace'];
    const validLabels = [1, 2];
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(validLabels, {
      samples: [v2Sample(1)], exemplars: [v2Exemplar([0x1_0000_0000n, 2])],
    })]))).toThrow('exemplar label reference exceeds uint32');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(validLabels, {
      samples: [v2Sample(1)], metadata: Buffer.concat([protobufInteger(1, 8)]),
    })]))).toThrow('Unsupported metric metadata type');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(validLabels, {
      samples: [v2Sample(1)], metadata: protobufInteger(3, 0x1_0000_0000n),
    })]))).toThrow('Metric metadata symbol reference exceeds uint32');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [Buffer.concat([
      protobufInteger(1, 0x1_0000_0000n), protobufBytes(2, v2Sample(1)),
    ])]))).toThrow('Remote write v2 label reference exceeds uint32');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(validLabels, {
      samples: [v2Sample(1)], exemplars: [v2Exemplar([0, 2])],
    })]))).toThrow('exemplar labels must have non-empty names');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(validLabels, {
      samples: [v2Sample(1)], exemplars: [v2Exemplar([9, 2])],
    })]))).toThrow('exemplar label reference is outside the symbol table');
    expect(() => decodeRemoteWriteV2(v2Request(['', '__name__', 'metric'], [
      v2Series([0, 2], { samples: [v2Sample(1)] }),
    ]))).toThrow('labels must have non-empty names and values');
    expect(() => decodeRemoteWriteV2(v2Request(['', '__name__', 'metric'], [
      v2Series([1, 0], { samples: [v2Sample(1)] }),
    ]))).toThrow('labels must have non-empty names and values');
  });

  test('preserves v2 timestamps and skips the field in v1', () => {
    const staleSum = Buffer.alloc(8);
    staleSum.writeBigUInt64LE(0x7ff0000000000002n);
    const histogram = Buffer.concat([
      protobufKey(3, 1), staleSum, protobufInteger(15, 42), protobufInteger(17, 12),
    ]);
    const labels = normalizeLabels([
      { name: '__name__', value: 'standalone_histogram' },
    ]);
    const decodedV2 = decodeRemoteHistogramSample(histogram, labels);
    expect(decodedV2).toMatchObject({
      kind: 'histogram',
      timestamp: 42,
      startTimestamp: 12,
      stale: true,
    });

    const v1Series = Buffer.concat([
      protobufBytes(1, Buffer.concat([
        protobufString(1, '__name__'),
        protobufString(2, 'standalone_histogram'),
      ])),
      protobufBytes(4, histogram),
    ]);
    const decodedV1 = decodeRemoteWriteV1Request(
      snappyLiteral(protobufBytes(1, v1Series)),
    );
    expect(decodedV1.histograms[0]).toMatchObject({
      kind: 'histogram',
      timestamp: 42,
      stale: true,
    });
    expect(decodedV1.histograms[0]).not.toHaveProperty('startTimestamp');
  });

  test('enforces the remote write v2 packed-value, label and request limits', () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'wire_histogram' }]);
    expect(() => decodeRemoteHistogramSample(protobufBytes(9, Buffer.alloc(1_000_001)), labels))
      .toThrow('Negative histogram delta exceeds 1000000 values');
    expect(() => decodeRemoteHistogramSample(repeatBuffer(protobufInteger(9, 0), 1_000_001), labels))
      .toThrow('Negative histogram delta exceeds 1000000 values');
    expect(() => decodeRemoteHistogramSample(protobufBytes(10, Buffer.alloc(8 * 1_000_001)), labels))
      .toThrow('Negative histogram count exceeds 1000000 values');
    expect(() => decodeRemoteHistogramSample(repeatBuffer(protobufDouble(10, 0), 1_000_001), labels))
      .toThrow('Negative histogram count exceeds 1000000 values');
    expect(() => decodeRemoteHistogramSample(repeatedEmptyMessage(8, 1_000_001), labels))
      .toThrow('Negative histogram spans exceed the bucket limit');
    expect(() => decodeRemoteHistogramSample(repeatedEmptyMessage(11, 1_000_001), labels))
      .toThrow('Positive histogram spans exceed the bucket limit');
    expect(() => decodeRemoteHistogramSample(repeatBuffer(protobufDouble(16, 0), 1_000_001), labels))
      .toThrow('Custom histogram boundaries exceed the bucket limit');
  }, 180_000);

  test('enforces remote write v2 label and request limits', () => {
    const packedOversizedLabels = Buffer.concat([
      protobufBytes(1, packedVarints([0x1_0000_0000n])), protobufBytes(2, v2Sample(1)),
    ]);
    expect(() => decodeRemoteWriteV2(v2Request([''], [packedOversizedLabels])))
      .toThrow('Remote write v2 label reference exceeds uint32');
    const tooManyUnpackedLabels = Buffer.concat([
      repeatBuffer(protobufInteger(1, 0), 20_001), protobufBytes(2, v2Sample(1)),
    ]);
    expect(() => decodeRemoteWriteV2(v2Request([''], [tooManyUnpackedLabels])))
      .toThrow('A time series cannot contain more than 10000 labels');

    for (const field of [2, 3, 4]) {
      const oversizedSeries = repeatBuffer(protobufBytes(field, Buffer.alloc(0)), 1_000_001);
      expect(() => decodeRemoteWriteV2(v2Request([''], [oversizedSeries])))
        .toThrow('Remote write v2 request exceeds the sample and exemplar limit');
    }

    const oversizedRequest = Buffer.concat([
      protobufString(4, ''), repeatBuffer(protobufBytes(5, v2Series([1, 2])), 100_001),
    ]);
    expect(() => decodeRemoteWriteV2(snappyLiteral(oversizedRequest)))
      .toThrow('Remote write v2 request exceeds 100000 series');
    const manySymbols = repeatBuffer(protobufString(4, 's'), 1_000_001);
    expect(() => decodeRemoteWriteV2(snappyLiteral(manySymbols)))
      .toThrow('Remote write v2 request exceeds 1000000 symbols');
  }, 180_000);

  test('rejects unpacked exemplars that exceed the label limit', () => {
    const symbols = ['', '__name__', 'metric'];
    const exemplarReferences = Buffer.concat(Array.from({ length: 20_002 }, () => protobufInteger(1, 0)));
    const oversizedExemplar = Buffer.concat([exemplarReferences, protobufDouble(2, 1), protobufInteger(3, 10)]);
    const series = v2Series([1, 2], { samples: [v2Sample(10)], exemplars: [oversizedExemplar] });
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [series])))
      .toThrow('cannot contain more than 10000 labels');
  });

  test('rejects malformed v2 symbols, labels, exemplars and metadata references', () => {
    const validLabels = [1, 2];
    const oneSample = { samples: [v2Sample(10)] } as const;
    expect(() => decodeRemoteWriteV2(v2Request(['metric'], [v2Series(validLabels, oneSample)])))
      .toThrow('symbols must start with the empty string');
    expect(() => decodeRemoteWriteV2(v2Request(['', '', 'metric'], [v2Series(validLabels, oneSample)])))
      .toThrow('symbols must be unique');
    expect(() => decodeRemoteWriteV2(v2Request(['', '__name__', 'metric'], [v2Series([1], oneSample)])))
      .toThrow('name-value pairs');
    expect(() => decodeRemoteWriteV2(v2Request(['', '__name__', 'metric'], [v2Series([1, 9], oneSample)])))
      .toThrow('outside the symbol table');
    expect(() => decodeRemoteWriteV2(v2Request(['', 'job', 'api'], [v2Series([1, 2], oneSample)])))
      .toThrow('include a non-empty __name__');
    const utf8Label = decodeRemoteWriteV2(
      v2Request(
        ['', '__name__', 'metric', 'bad\u0001name', 'x'],
        [v2Series([1, 2, 3, 4], oneSample)],
      ),
    );
    expect(utf8Label.samples[0]?.labels).toContainEqual({
      name: 'bad\u0001name',
      value: 'x',
    });
    const invalidUtf8Symbols = snappyLiteral(
      Buffer.concat([
        protobufString(4, ''),
        protobufString(4, '__name__'),
        protobufString(4, 'metric'),
        protobufBytes(4, Buffer.from([0xc0, 0xaf])),
        protobufString(4, 'x'),
        protobufBytes(5, v2Series([1, 2, 3, 4], oneSample)),
      ]),
    );
    expect(() => decodeRemoteWriteV2(invalidUtf8Symbols)).toThrow();
    expect(() => decodeRemoteWriteV2(v2Request(['', 'job', 'api', '__name__', 'metric'], [v2Series([1, 2, 3, 4], oneSample)])))
      .toThrow('unique and sorted');
    expect(() => decodeRemoteWriteV2(v2Request(['', '__name__', 'metric', 'trace_id', 'x'], [
      v2Series(validLabels, { ...oneSample, exemplars: [v2Exemplar([3])] }),
    ]))).toThrow('name-value pairs');
    expect(() => decodeRemoteWriteV2(v2Request(['', '__name__', 'metric', 'trace_id', 'x'], [
      v2Series(validLabels, { ...oneSample, exemplars: [v2Exemplar([3, 4, 3, 4])] }),
    ]))).toThrow('unique and sorted');
    expect(() => decodeRemoteWriteV2(v2Request(['', '__name__', 'metric'], [
      v2Series(validLabels, { ...oneSample, metadata: v2Metadata(1, 8, 0) }),
    ]))).toThrow('metadata symbol reference is outside');
    expect(() => decodeRemoteWriteV2(v2Request(['', '__name__', 'metric'], [v2Series(validLabels, {
      metadata: v2Metadata(1, 0, 0),
    })])))
      .toThrow('must contain samples, histograms, or exemplars');
  });

  test('enforces v2 modes, timestamp ordering and histogram wire consistency', () => {
    const symbols = ['', '__name__', 'requests_total', 'help'];
    const labels = [1, 2];
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, { samples: [v2Sample(1)] })]), 'stateless'))
      .toThrow('requires a metric metadata type');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, {
      samples: [v2Sample(1)], metadata: v2Metadata(0, 3, 0),
    })]), 'stateless')).toThrow('requires a metric metadata type');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, {
      samples: [v2Sample(1)], metadata: v2Metadata(3, 3, 0),
    })]), 'stateless')).toThrow('Histogram message');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, {
      samples: [v2Sample(1)], metadata: v2Metadata(1, 3, 0),
    })]), 'stateless-st')).toThrow('non-zero start timestamps');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, {
      samples: [v2Sample(2), v2Sample(1)], metadata: v2Metadata(1, 3, 0),
    })]), 'stateless')).toThrow('strictly increasing');
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, {
      samples: [v2Sample(1)], histograms: [Buffer.alloc(0)],
    })]))).toThrow('cannot mix float and histogram');

    const integerAndFloatCounts = Buffer.concat([protobufDouble(2, 2), protobufInteger(6, 1), protobufInteger(15, 1)]);
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, { histograms: [integerAndFloatCounts] })])))
      .toThrow('cannot mix integer and floating point counts');
    const invalidResetHint = Buffer.concat([protobufInteger(14, 9), protobufInteger(15, 1)]);
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, { histograms: [invalidResetHint] })])))
      .toThrow('Invalid histogram reset hint');
    const customSpan = Buffer.concat([protobufInteger(1, zigzag(0)), protobufInteger(2, 1)]);
    const customWithoutBounds = Buffer.concat([
      protobufInteger(1, 1), protobufInteger(4, zigzag(-53)), protobufBytes(11, customSpan), protobufInteger(15, 1),
    ]);
    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, { histograms: [customWithoutBounds] })])))
      .toThrow('Custom histogram buckets require custom boundaries');

    expect(() => decodeRemoteWriteV2(v2Request(symbols, [v2Series(labels, {
      metadata: v2Metadata(1, 3, 0),
    })]), 'stateless')).toThrow('must contain samples, histograms, or exemplars');

    const summarySymbols = ['', '__name__', 'requests_count', 'help'];
    expect(() => decodeRemoteWriteV2(v2Request(summarySymbols, [v2Series([1, 2], {
      samples: [v2Sample(1)], metadata: v2Metadata(5, 3, 0),
    })]), 'stateless-st')).toThrow('non-zero start timestamps');

    const nonCumulativeSymbols = ['', '__name__', 'requests_total', 'help'];
    const nonCumulative = decodeRemoteWriteV2(v2Request(nonCumulativeSymbols, [v2Series([1, 2], {
      samples: [v2Sample(1)], metadata: v2Metadata(5, 3, 0),
    })]), 'stateless-st');
    expect(nonCumulative.samples[0]?.timestamp).toBe(1);
    const gauge = decodeRemoteWriteV2(v2Request(nonCumulativeSymbols, [v2Series([1, 2], {
      samples: [v2Sample(1)], metadata: v2Metadata(2, 3, 0),
    })]), 'stateless-st');
    expect(gauge.samples[0]?.timestamp).toBe(1);

    const unstampedHistogram = Buffer.concat([
      protobufInteger(1, 0), protobufDouble(3, 0), protobufInteger(4, zigzag(0)), protobufInteger(15, 1),
    ]);
    const histogramSymbols = ['', '__name__', 'latency', 'help'];
    expect(() => decodeRemoteWriteV2(v2Request(histogramSymbols, [v2Series([1, 2], {
      histograms: [unstampedHistogram], metadata: v2Metadata(3, 3, 0),
    })]), 'stateless-st')).toThrow('cumulative histograms');
  });
});

describe('Snappy block decoder', () => {
  test.each([
    ['copy-1', Buffer.from([5, 0, 65, 1, 1])],
    ['copy-2', Buffer.from([5, 0, 65, 14, 1, 0])],
    ['copy-4', Buffer.from([5, 0, 65, 15, 1, 0, 0, 0])],
  ])('expands overlapping %s references', (_name, block) => {
    expect(decompressSnappyBlock(block)).toEqual(Buffer.from('AAAAA'));
  });

  test('rejects malformed literal and copy blocks', () => {
    expect(() => decompressSnappyBlock(Buffer.from([1, 0]))).toThrow('input or output');
    expect(() => decompressSnappyBlock(Buffer.from([5, 1]))).toThrow('Truncated Snappy copy-1');
    expect(() => decompressSnappyBlock(Buffer.from([5, 2]))).toThrow('Truncated Snappy copy-2');
    expect(() => decompressSnappyBlock(Buffer.from([5, 3]))).toThrow('Truncated Snappy copy-4');
    expect(() => decompressSnappyBlock(Buffer.from([1, 5, 0, 0]))).toThrow('copy exceeds');
  });
});
