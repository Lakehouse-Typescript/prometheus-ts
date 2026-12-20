import { expect, test } from 'vitest';
import {
  defaultRemoteWriteQueueConfig,
} from '../src/config/config-remote-write-parsers.js';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { createExemplar } from '../src/model/exemplar.js';
import { getLabel, normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import { iterateRemoteWriteRequests } from '../src/remote/write-encode.js';
import { decodeRemoteWriteV1Request } from '../src/remote/write-v1.js';

const config: RemoteWriteConfig = {
  url: 'http://localhost/write', timeoutMs: 1_000,
  protobufMessage: 'prometheus.WriteRequest', mode: 'none',
  sendExemplars: true, sendNativeHistograms: true, sendMetadata: true,
  headers: {}, writeRelabelConfigs: [],
  queueConfig: {
    ...defaultRemoteWriteQueueConfig, maxShards: 16,
    shardByLabels: ['job'],
  },
};

test('keeps selected labels and their exemplars on the same shard', () => {
  const samples = Array.from({ length: 30 }, (_, index) =>
    [0, 1].map((instance) => createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'requests_total' },
        { name: 'job', value: `job-${index}` },
        { name: 'instance', value: String(instance) },
      ]),
      timestamp: 1_000, value: index,
    }))).flat();
  const exemplars = samples.map((sample) => createExemplar({
    seriesLabels: sample.labels, labels: [{ name: 'trace_id', value: 'x' }],
    timestamp: 1_000, value: 1,
  }));
  const metadata = [createMetricMetadata({
    metricFamilyName: 'requests_total', type: 'counter', help: '', unit: '',
  })];
  const requests = [...iterateRemoteWriteRequests(
    { samples, exemplars, metadata }, config, {},
  )];
  expect(requests.length).toBeGreaterThan(1);
  const shards = requests.map(({ shard }) => shard!);
  expect(shards).toEqual([...shards].sort((a, b) => a - b));
  const jobs = new Map<string, number>();
  let sampleCount = 0;
  let exemplarCount = 0;
  let metadataCount = 0;
  for (const request of requests) {
    const decoded = decodeRemoteWriteV1Request(request.body);
    metadataCount += decoded.metadata.length;
    sampleCount += decoded.samples.length;
    exemplarCount += decoded.exemplars.length;
    for (const labels of [
      ...decoded.samples.map((sample) => sample.labels),
      ...decoded.exemplars.map((exemplar) => exemplar.seriesLabels),
    ]) {
      const job = getLabel(labels, 'job')!;
      if (jobs.has(job)) {expect(jobs.get(job)).toBe(request.shard);}
      else {jobs.set(job, request.shard!);}
    }
  }
  expect([sampleCount, exemplarCount, metadataCount]).toEqual([60, 60, 1]);
  expect(jobs.size).toBe(30);
});

test('handles metadata-only, empty and invalid shard configurations', () => {
  const metadata = [createMetricMetadata({
    metricFamilyName: 'requests_total', type: 'counter', help: '', unit: '',
  })];
  const empty = { samples: [], exemplars: [], metadata: [] };
  expect([...iterateRemoteWriteRequests(empty, config, {})]).toEqual([]);
  const requests = [...iterateRemoteWriteRequests(
    { ...empty, metadata }, config, {},
  )];
  expect(requests).toHaveLength(1);
  expect(requests[0]?.shard).toBe(0);
  expect(decodeRemoteWriteV1Request(requests[0]!.body).metadata)
    .toEqual(metadata);
  expect(() => [...iterateRemoteWriteRequests(
    empty, config, {}, false, new Map(), undefined, undefined, undefined, 257,
  )]).toThrow('max_shards');
});
