import { describe, expect, test } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import { metadataIndex } from '../src/remote/write-encode-metadata.js';
import { encodeSample } from '../src/remote/read-encode.js';
import {
  encodeBytesField, encodeStringField, encodeVarint, encodeVarintField,
} from '../src/remote/read-wire.js';
import { compressSnappyBlock } from '../src/remote/snappy-compress.js';
import {
  encodeV1, encodeV2, mergeRemoteWriteRequests,
} from '../src/remote/write-encode-protobuf.js';
import {
  decodeRemoteWriteV1Request, decodeRemoteWriteV1RequestAsync,
  decompressSnappyBlock,
} from '../src/remote/write-v1.js';
import { decodeRemoteWriteV2 } from '../src/remote/write-v2.js';
import { readRequest } from '../src/remote/write-v2-wire-series.js';
import type { QueuedRequest } from '../src/remote/write-manager-types.js';

function labels(name: string, job: string) {
  return normalizeLabels([
    { name: '__name__', value: name }, { name: 'job', value: job },
  ]);
}

const counter = createMetricMetadata({
  metricFamilyName: 'requests_total', type: 'counter',
  help: 'Requests', unit: '',
});

test('merges v2 metadata with omitted protobuf defaults', async () => {
  const body = (timestamp: number, withType: boolean) => {
    const symbols = ['', '__name__', 'requests_total', 'Requests', 'seconds'];
    const metadata = withType ? Buffer.concat([
      encodeVarintField(1, 1), encodeVarintField(3, 3),
      encodeVarintField(4, 4),
    ]) : Buffer.alloc(0);
    const series = Buffer.concat([
      encodeBytesField(1, Buffer.concat([encodeVarint(1), encodeVarint(2)])),
      encodeBytesField(2, encodeSample(createSample({
        labels: firstLabels, timestamp, value: timestamp,
      }))),
      encodeBytesField(5, metadata),
    ]);
    return compressSnappyBlock(Buffer.concat([
      ...symbols.map((symbol) => encodeStringField(4, symbol)),
      encodeBytesField(5, series),
    ]));
  };
  const input = (timestamp: number, withType: boolean): QueuedRequest => ({
    id: String(timestamp), body: body(timestamp, withType), samples: 1,
    histograms: 0, exemplars: 0,
    protobufMessage: 'io.prometheus.write.v2.Request',
    mode: 'none',
  });
  const merged = await mergeRemoteWriteRequests([
    input(1, false), input(2, true),
  ]);
  expect(merged).toMatchObject({ samples: 2, histograms: 0, exemplars: 0 });
  expect(merged).not.toHaveProperty('minTimestamp');
  expect(merged).not.toHaveProperty('maxTimestamp');
  const raw = readRequest(decompressSnappyBlock(merged!.body));
  expect(raw.series[0]?.metadata).toEqual({ helpRef: 0, unitRef: 0 });
  const metadata = raw.series[1]?.metadata;
  expect(metadata).toBeDefined();
  expect(raw.symbols[metadata!.helpRef]).toBe('Requests');
  expect(raw.symbols[metadata!.unitRef]).toBe('seconds');
  expect(metadata?.type).toBe(1);
});

test('rejects v2 references outside the symbol table when merging', async () => {
  const references = Buffer.concat([encodeVarintField(1, 0),
    encodeVarintField(1, 999)]);
  const series = [
    references,
    encodeBytesField(4, references),
    encodeBytesField(5, encodeVarintField(3, 999)),
  ];
  const input = (contents: Buffer) => ({
    body: compressSnappyBlock(Buffer.concat([
      encodeStringField(4, ''), encodeBytesField(5, contents),
    ])),
    samples: 0, histograms: 0, exemplars: 0,
    protobufMessage: 'io.prometheus.write.v2.Request' as const,
    mode: 'none' as const,
  });
  for (const contents of series) {
    await expect(mergeRemoteWriteRequests([input(contents), input(contents)]))
      .rejects.toThrow('outside the symbol table');
  }
});
const histogramMetadata = createMetricMetadata({
  metricFamilyName: 'latency', type: 'histogram',
  help: 'Latency', unit: 'seconds',
});
const firstLabels = labels('requests_total', 'api');
const histogramLabels = labels('latency', 'worker');
const first = {
  samples: [createSample({
    labels: firstLabels, timestamp: 100, startTimestamp: 50, value: 2,
  })],
  exemplars: [createExemplar({
    seriesLabels: firstLabels,
    labels: [{ name: 'trace_id', value: 'abc' }],
    timestamp: 100, value: 2,
  })],
  metadata: [counter],
};
const second = {
  samples: [createNativeHistogramSample({
    labels: histogramLabels, timestamp: 200, startTimestamp: 60,
    histogram: {
      representation: 'integer', schema: 0, count: 3n, sum: 3,
      zeroCount: 1n, zeroThreshold: 0.1, negativeSpans: [], negativeDeltas: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveDeltas: [2n],
      customValues: [], counterResetHint: 'no-reset',
    },
  })],
  exemplars: [createExemplar({
    seriesLabels: histogramLabels,
    labels: [{ name: 'trace_id', value: 'xyz' }],
    timestamp: 200, value: 1,
  })],
  metadata: [histogramMetadata],
};

function request(
  encoded: ReturnType<typeof encodeV1>,
  protobufMessage: QueuedRequest['protobufMessage'],
  timestamp: number,
): QueuedRequest {
  return {
    ...encoded, id: String(timestamp), protobufMessage, mode: 'none',
    minTimestamp: timestamp, maxTimestamp: timestamp,
  };
}

const counts = {
  samples: 1, histograms: 1, exemplars: 2, minTimestamp: 100, maxTimestamp: 200,
};

describe('remote write request batching', () => {
  test('merges v1 samples, histograms, exemplars and metadata', async () => {
    const merged = await mergeRemoteWriteRequests([
      request(encodeV1(first), 'prometheus.WriteRequest', 100),
      request(encodeV1(second), 'prometheus.WriteRequest', 200),
    ]);
    expect(merged).toMatchObject(counts);
    const decoded = decodeRemoteWriteV1Request(merged!.body);
    expect(decoded.samples).toMatchObject([
      { labels: firstLabels, timestamp: 100, value: 2 },
    ]);
    expect(decoded.histograms).toMatchObject([
      { labels: histogramLabels, timestamp: 200, histogram: { count: 3n } },
    ]);
    expect(decoded.exemplars).toHaveLength(2);
    expect(decoded.metadata).toEqual([counter, histogramMetadata]);
    expect(await decodeRemoteWriteV1RequestAsync(merged!.body))
      .toEqual(decoded);
  });

  test('remaps v2 symbols for samples, histograms, exemplars and metadata',
    async () => {
      const metadata = metadataIndex([counter, histogramMetadata]);
      const encode = (append: typeof first | typeof second) =>
        encodeV2(append, false, false, metadata, new Map());
      const merged = await mergeRemoteWriteRequests([
        request(encode(first), 'io.prometheus.write.v2.Request', 100),
        request(encode(second), 'io.prometheus.write.v2.Request', 200),
      ]);
      expect(merged).toMatchObject(counts);
      const decoded = decodeRemoteWriteV2(merged!.body);
      expect(decoded.samples).toEqual([...first.samples, ...second.samples]);
      expect(decoded.exemplars).toEqual([
        ...first.exemplars, ...second.exemplars,
      ]);
      expect(decoded.metadata).toEqual([counter, histogramMetadata]);
    });

  test('keeps incompatible requests separate and enforces the budget', async () => {
    const v1 = request(encodeV1(first), 'prometheus.WriteRequest', 100);
    const v2 = request(
      encodeV2(first, false, false, new Map(), new Map()),
      'io.prometheus.write.v2.Request', 100,
    );
    expect(await mergeRemoteWriteRequests([])).toBeUndefined();
    expect(await mergeRemoteWriteRequests([v1])).toBeUndefined();
    expect(await mergeRemoteWriteRequests([v1, v2])).toBeUndefined();
    expect(await mergeRemoteWriteRequests([
      v1, { ...v1, mode: 'stateless' },
    ])).toBeUndefined();
    await expect(mergeRemoteWriteRequests([v1, v1], undefined, -1))
      .rejects.toThrow('non-negative safe integer');
    await expect(mergeRemoteWriteRequests([v1, v1], undefined, 0))
      .rejects.toThrow();
  });
});
