import { expect, test, vi } from 'vitest';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { defaultRemoteWriteQueueConfig } from
  '../src/config/config-remote-write-parsers.js';
import { createExemplar } from '../src/model/exemplar.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createMetricMetadata, type MetricType,
} from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import { iterateRemoteWriteChunks } from '../src/remote/write-encode-chunks.js';
import { decodeRemoteWriteV2 } from '../src/remote/write-v2.js';

function labels(name: string) {
  return normalizeLabels([{ name: '__name__', value: name }]);
}

function metadata(name: string, type: MetricType) {
  return createMetricMetadata({
    metricFamilyName: name, type, help: '', unit: '',
  });
}

test('requires start timestamps for cumulative stateless series', () => {
  const config: RemoteWriteConfig = {
    url: 'http://127.0.0.1:1/write', timeoutMs: 1_000,
    protobufMessage: 'io.prometheus.write.v2.Request', mode: 'stateless-st',
    sendExemplars: true, sendNativeHistograms: true, sendMetadata: true,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: defaultRemoteWriteQueueConfig,
  };
  const metadataForTypes = [
    metadata('requests_total', 'counter'), metadata('latency', 'histogram'),
    metadata('duration', 'summary'), metadata('temperature', 'gauge'),
  ];
  const sample = (name: string, startTimestamp?: number) => createSample({
    labels: labels(name), timestamp: 100, value: 3,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
  });
  const histogram = createNativeHistogramSample({
    labels: labels('latency'), timestamp: 100,
    histogram: {
      representation: 'float', schema: 0, count: 1, sum: 1,
      zeroCount: 0, zeroThreshold: 0, negativeSpans: [], negativeCounts: [],
      positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [1],
      customValues: [], counterResetHint: 'unknown',
    },
  });
  const droppedSamples = vi.fn();
  const droppedExemplars = vi.fn();
  const stale = createSample({
    labels: labels('requests_total'), timestamp: 101, value: NaN, stale: true,
  });
  const chunks = [...iterateRemoteWriteChunks({
    samples: [
      sample('requests_total'), sample('requests_total', 0), histogram,
      sample('duration_sum'), sample('duration_count'),
      sample('requests_total', 50), sample('duration'), sample('temperature'),
      sample('inferred_total'), stale,
    ],
    exemplars: [createExemplar({
      seriesLabels: labels('inferred_total'),
      labels: [{ name: 'trace_id', value: 'abc' }], timestamp: 100, value: 3,
    })],
    metadata: metadataForTypes, metadataForTypes,
  }, config, false, droppedExemplars, droppedSamples)];
  expect(droppedSamples).toHaveBeenCalledWith(6);
  expect(droppedExemplars).toHaveBeenCalledWith(1);
  expect(chunks).toHaveLength(1);
  const decoded = decodeRemoteWriteV2(chunks[0]!.body, 'none');
  expect(decoded.samples).toHaveLength(4);
});
