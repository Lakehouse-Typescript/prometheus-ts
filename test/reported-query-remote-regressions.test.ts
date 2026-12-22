import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  defaultRemoteWriteQueueConfig,
} from '../src/config/config-remote-write-parsers.js';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { matchesLabels, normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import {
  createSample,
  type Sample,
  type TimeSeries,
} from '../src/model/sample.js';
import {
  PromQLQueryEngine,
  PromQLQueryPreparationLimiter,
  PromQLQueryResourceLimitError,
  PromQLQuerySampleLimitError,
} from '../src/promql/engine.js';
import {
  RemoteReadManager,
} from '../src/remote/read-manager-implementation.js';
import { readQueryResult } from '../src/remote/read-decode.js';
import { readQueryResultAsync } from '../src/remote/read-decode-async.js';
import { encodeReadTimeSeries } from '../src/remote/read-encode.js';
import { encodeBytesField } from '../src/remote/read-wire.js';
import { encodeRemoteWriteRequests } from '../src/remote/write-encode.js';
import { decodeRemoteWriteV2 } from '../src/remote/write-v2.js';
import type { Queryable } from '../src/storage/interfaces.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { replacePrometheusRegex } from '../src/util/prometheus-regex.js';

const labels = (name: string, instance = 'a') =>
  normalizeLabels([
    { name: '__name__', value: name },
    { name: 'instance', value: instance },
  ]);

function engineFor(
  series: readonly TimeSeries[], maxSamplesPerQuery = 50_000_000,
): PromQLQueryEngine {
  const storage: Queryable = {
    selectRange: (matchers, range) =>
      series
        .filter((item) => matchesLabels(item.labels, matchers))
        .map((item) => ({
          ...item,
          samples: item.samples.filter(
            (sample) =>
              sample.timestamp >= range.start && sample.timestamp <= range.end,
          ),
        }))
        .filter((item) => item.samples.length > 0),
    selectInstant: (matchers, timestamp, lookback) =>
      series
        .filter((item) => matchesLabels(item.labels, matchers))
        .map((item) =>
          item.samples.findLast(
            (sample) =>
              sample.timestamp <= timestamp &&
              timestamp - sample.timestamp < lookback,
          ),
        )
        .filter((sample): sample is Sample => sample !== undefined),
    selectSeries: () => [],
    labelNames: () => [],
    labelValues: () => [],
  };
  return new PromQLQueryEngine(storage, { maxSamplesPerQuery });
}

test('charges nested label transformations to the query budget', async () => {
  const metricLabels = labels('metric');
  const engine = engineFor([{
    labels: metricLabels,
    samples: [createSample({
      labels: metricLabels, timestamp: 1_000, value: 1,
    })],
  }], 3);
  const query = Array.from({ length: 4 }).reduce<string>(
    (input) => `label_replace(${input}, "copy", "$1", "instance", "(.*)")`,
    'metric',
  );
  expect(() => engine.evaluate(query, 1_000))
    .toThrow(PromQLQuerySampleLimitError);
  await expect(engine.evaluateAsync(query, 1_000))
    .rejects.toBeInstanceOf(PromQLQuerySampleLimitError);
});

test.each([
  ['sum', 10],
  ['avg', 2.5],
] as const)(
  'keeps %s equal across instant and range evaluation',
  (name, expected) => {
    const series = [2, 8, 1e100, -1e100].map((value, index) => {
      const metricLabels = labels('metric', String(index));
      return {
        labels: metricLabels,
        samples: [1_000, 2_000].map((timestamp) =>
          createSample({ labels: metricLabels, timestamp, value }),
        ),
      };
    });
    const engine = engineFor(series);
    const result = engine.evaluateRange(`${name}(metric)`, 1_000, 2_000, 1_000);
    expect(result.series[0]?.samples.map((sample) => sample.value)).toEqual([
      expected,
      expected,
    ]);
    const instant = engine.evaluate(`${name}(metric)`, 1_000);
    expect(instant.kind === 'vector' && instant.samples[0]?.value).toBe(
      expected,
    );
  },
);

test('keeps flat-series regression exact across moving windows', async () => {
  const metricLabels = labels('flat');
  const samples = Array.from({ length: 100 }, (_, index) =>
    createSample({
      labels: metricLabels,
      timestamp: index * 1_000,
      value: 0.1,
    }),
  );
  const engine = engineFor([{ labels: metricLabels, samples }]);
  for (const [query, expected] of [
    ['deriv(flat[10s])', 0],
    ['predict_linear(flat[10s], 2)', 0.1],
  ] as const) {
    const result = await engine.evaluateRangeAsync(
      query,
      10_000,
      99_000,
      1_000,
    );
    expect(result.series[0]?.samples).toHaveLength(90);
    expect(
      result.series[0]?.samples.every((sample) => sample.value === expected),
    ).toBe(true);
  }
});

test('bounds label replacement before building the result', () => {
  expect(replacePrometheusRegex('abcd', '(.*)', '$1$1', 8)).toBe('abcdabcd');
  expect(() => replacePrometheusRegex('abcd', '(.*)', '$1$1', 7)).toThrow(
    'size limit',
  );
  expect(replacePrometheusRegex('abcd', '(z)', '$1', 1)).toBeUndefined();
});

test('limits prepared series through remote read and releases reservations on failure and cache hits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-query-limit-'));
  let database = await TimeSeriesDatabase.open({ directory });
  try {
    await database.append(
      Array.from({ length: 20 }, (_, index) =>
        createSample({
          labels: labels('requests', String(index)),
          timestamp: 1_000,
          value: 1,
        }),
      ),
    );
    const limiter = new PromQLQueryPreparationLimiter(20, 1_000);
    for (const source of ['head', 'block']) {
      const engine = new PromQLQueryEngine(new RemoteReadManager(database), {
        queryPreparationLimiter: limiter,
      });
      await expect(
        engine.evaluateAsync('sum(requests)', 1_000),
      ).rejects.toBeInstanceOf(PromQLQueryResourceLimitError);
      expect(limiter.metrics().inFlightUnits).toBe(0);
      for (let pass = 0; pass < 2; pass += 1) {
        const result = await engine.evaluateAsync(
          'requests{instance="0"}',
          1_000,
        );
        expect(result.kind === 'vector' && result.samples[0]?.value).toBe(1);
        expect(limiter.metrics().inFlightUnits).toBe(0);
      }
      if (source === 'head') {
        await database.exportBlock();
        await database.close();
        database = await TimeSeriesDatabase.open({ directory });
      }
    }
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(['none', 'stateless'] as const)(
  'sends v2 metadata on every %s chunk and shard',
  (mode) => {
    const config: RemoteWriteConfig = {
      url: 'http://127.0.0.1:1/write',
      timeoutMs: 1_000,
      protobufMessage: 'io.prometheus.write.v2.Request',
      mode,
      sendExemplars: true,
      sendNativeHistograms: true,
      sendMetadata: true,
      headers: {},
      writeRelabelConfigs: [],
      queueConfig: {
        ...defaultRemoteWriteQueueConfig,
        maxSamplesPerSend: 1,
        maxShards: 2,
      },
    };
    const metadata = [
      createMetricMetadata({
        metricFamilyName: 'temperature',
        type: 'gauge',
        help: 'Temperature',
        unit: 'celsius',
      }),
    ];
    const samples = Array.from({ length: 8 }, (_, index) =>
      createSample({
        labels: labels('temperature', String(index)),
        timestamp: 1_000,
        value: index,
      }),
    );
    const requests = encodeRemoteWriteRequests(
      { samples, exemplars: [], metadata },
      config,
      {},
    );
    expect(requests).toHaveLength(8);
    expect(new Set(requests.map((request) => request.shard)).size).toBe(2);
    for (const request of requests) {
      expect(decodeRemoteWriteV2(request.body, mode).metadata).toEqual(
        metadata,
      );
    }
  },
);

test('merges split remote-read histogram series in both decoders', async () => {
  const metricLabels = labels('native');
  const histogram = (timestamp: number) =>
    createNativeHistogramSample({
      labels: metricLabels,
      timestamp,
      histogram: {
        representation: 'float',
        schema: 0,
        count: 1,
        sum: 1,
        zeroCount: 0,
        zeroThreshold: 0,
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveCounts: [1],
        negativeSpans: [],
        negativeCounts: [],
        customValues: [],
      },
    });
  const bytes = Buffer.concat(
    [2_000, 1_000].map((timestamp) =>
      encodeBytesField(
        1,
        encodeReadTimeSeries({
          labels: metricLabels,
          samples: [histogram(timestamp)],
          exemplars: [],
        }),
      ),
    ),
  );
  for (const result of [
    readQueryResult(bytes),
    await readQueryResultAsync(bytes, undefined),
  ]) {
    expect(result).toHaveLength(1);
    expect(result[0]?.samples.map((sample) => sample.timestamp)).toEqual([
      1_000, 2_000,
    ]);
  }
});
