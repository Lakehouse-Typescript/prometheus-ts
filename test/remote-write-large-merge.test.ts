import { expect, test } from 'vitest';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { defaultRemoteWriteQueueConfig } from
  '../src/config/config-remote-write-parsers.js';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  encodeV1, mergeRemoteWriteRequests,
} from '../src/remote/write-encode-protobuf.js';
import { iterateRemoteWriteChunks } from '../src/remote/write-encode-chunks.js';

test('merges a large v1 batch without exceeding the argument limit', async () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const samples = Array.from({ length: 135_000 }, (_, timestamp) =>
    createSample({ labels, timestamp, value: timestamp }));
  const request = (entries: typeof samples) => ({
    ...encodeV1({ samples: entries, exemplars: [], metadata: [] }),
    protobufMessage: 'prometheus.WriteRequest' as const,
    mode: 'none' as const,
  });
  const merged = await mergeRemoteWriteRequests([
    request(samples), request([createSample({ labels, timestamp: 135_000,
      value: 135_000 })]),
  ]);
  expect(merged?.samples).toBe(135_001);
}, 120_000);

test('encodes a large group of same-series exemplars', () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const exemplar = createExemplar({
    seriesLabels: labels, labels: [{ name: 'trace_id', value: 'trace' }],
    timestamp: 1, value: 1,
  });
  const config: RemoteWriteConfig = {
    url: 'http://localhost/write', timeoutMs: 1_000,
    protobufMessage: 'prometheus.WriteRequest', mode: 'none',
    sendExemplars: true, sendNativeHistograms: true, sendMetadata: true,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: {
      ...defaultRemoteWriteQueueConfig, maxSamplesPerSend: 150_000,
    },
  };
  const chunks = [...iterateRemoteWriteChunks({
    samples: [createSample({ labels, timestamp: 1, value: 1 })],
    exemplars: Array(135_000).fill(exemplar),
    metadata: [], metadataForTypes: [],
  }, config, false)];
  expect(chunks).toHaveLength(1);
  expect(chunks[0]).toMatchObject({ samples: 1, exemplars: 135_000 });
}, 120_000);
