import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { defaultRemoteWriteQueueConfig } from
  '../src/config/config-remote-write-parsers.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { RemoteWriteQueue } from '../src/remote/write-manager-queue.js';
import * as delivery from '../src/remote/write-manager-utils.js';
import * as waiting from '../src/remote/write-manager-wait.js';
import * as encoding from '../src/remote/write-encode-protobuf.js';
import { decodeRemoteWriteV1Request } from '../src/remote/write-v1.js';

const directories: string[] = [];
const queues: RemoteWriteQueue[] = [];

afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.stop()));
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function openQueue(
  overrides: Partial<RemoteWriteConfig['queueConfig']> = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-queue-batch-'));
  directories.push(directory);
  const config: RemoteWriteConfig = {
    url: 'http://127.0.0.1:1/write', timeoutMs: 1_000,
    protobufMessage: 'prometheus.WriteRequest', mode: 'none',
    sendExemplars: false, sendNativeHistograms: true, sendMetadata: false,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: {
      ...defaultRemoteWriteQueueConfig, minShards: 1, maxShards: 1,
      maxSamplesPerSend: 2, batchSendDeadlineMs: 5_000, ...overrides,
    },
  };
  const queue = new RemoteWriteQueue(config, {}, directory);
  await queue.prepare();
  queues.push(queue);
  return queue;
}

async function append(queue: RemoteWriteQueue, timestamp: number) {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  await queue.append({
    samples: [createSample({ labels, timestamp, value: timestamp })],
    exemplars: [], metadata: [],
  });
}

test.each([false, true])(
  'flushes a waiting batch with separate fallback set to %s',
  async (fallback) => {
    const wait = vi.spyOn(waiting, 'waitForRemoteWriteQueueChange');
    const send = vi.spyOn(delivery, 'sendRequest')
      .mockResolvedValue({ statusCode: 202, headers: {}, body: '' });
    if (fallback) {
      vi.spyOn(encoding, 'mergeRemoteWriteRequests')
        .mockRejectedValueOnce(new Error('batch encoding failed'));
    }
    const queue = await openQueue();
    await append(queue, 1);
    queue.start();
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    await append(queue, 2);
    await vi.waitFor(() => expect(queue.metrics().pendingRequests).toBe(0));
    expect(send).toHaveBeenCalledTimes(fallback ? 2 : 1);
    const timestamps = send.mock.calls.flatMap(([, , request]) =>
      decodeRemoteWriteV1Request(request.body).samples.map((sample) =>
        sample.timestamp));
    expect(timestamps).toEqual([1, 2]);
    expect(queue.metrics().sentSamples).toBe(2);
  },
);

test('sends independent shards concurrently and drains after scaling down',
  async () => {
    const release = Promise.withResolvers<void>();
    const send = vi.spyOn(delivery, 'sendRequest').mockImplementation(
      async () => {
        await release.promise;
        return { statusCode: 202, headers: {}, body: '' };
      },
    );
    const queue = await openQueue({
      minShards: 1, maxShards: 4, shardByLabels: ['job'],
      maxSamplesPerSend: 100, batchSendDeadlineMs: 0,
    });
    const samples = Array.from({ length: 32 }, (_, index) => createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'requests' },
        { name: 'job', value: `job-${index}` },
      ]),
      timestamp: index + 1, value: 1,
    }));
    try {
      await queue.append({ samples, exemplars: [], metadata: [] });
      queue.start();
      queue.start();
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4), {
        timeout: 15_000,
      });
      expect(new Set(send.mock.calls.map(([, , request]) => request.shard))
        .size).toBe(4);
      release.resolve();
      await vi.waitFor(() => expect(queue.metrics().pendingRequests).toBe(0));
      await append(queue, 50);
      await vi.waitFor(() => expect(queue.metrics().pendingRequests).toBe(0));
      expect(queue.metrics().sentSamples).toBe(33);
    } finally {
      release.resolve();
    }
  });

test('flushes the current batch when the next request exceeds its limit',
  async () => {
    const send = vi.spyOn(delivery, 'sendRequest').mockResolvedValue({
      statusCode: 202, headers: {}, body: '',
    });
    const queue = await openQueue();
    await append(queue, 1);
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    await queue.append({
      samples: [2, 3].map((timestamp) => createSample({
        labels, timestamp, value: timestamp,
      })),
      exemplars: [], metadata: [],
    });
    queue.start();
    await vi.waitFor(() => expect(queue.metrics().pendingRequests).toBe(0));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(([, , request]) => request.samples))
      .toEqual([1, 2]);
  });
