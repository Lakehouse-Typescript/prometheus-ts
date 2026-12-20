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
import type {
  PendingRequest, QueuedRequest,
} from '../src/remote/write-manager-types.js';
import * as delivery from '../src/remote/write-manager-utils.js';

const directories: string[] = [];
const queues: RemoteWriteQueue[] = [];
const config: RemoteWriteConfig = {
  url: 'http://127.0.0.1:1/write', timeoutMs: 1_000,
  protobufMessage: 'prometheus.WriteRequest', mode: 'none',
  sendExemplars: false, sendNativeHistograms: true, sendMetadata: false,
  headers: {}, writeRelabelConfigs: [],
  queueConfig: {
    ...defaultRemoteWriteQueueConfig, minBackoffMs: 1, maxBackoffMs: 5,
    batchSendDeadlineMs: 0,
  },
};

afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.stop()));
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-queue-cancel-'));
  directories.push(path);
  return path;
}

async function prepare<T extends RemoteWriteQueue>(queue: T): Promise<T> {
  await queue.prepare();
  queues.push(queue);
  return queue;
}

async function append(queue: RemoteWriteQueue): Promise<void> {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  await queue.append({
    samples: [createSample({ labels, timestamp: 1, value: 2 })],
    exemplars: [], metadata: [],
  });
}

test('preserves an in-flight request when the queue stops', async () => {
  const entered = Promise.withResolvers<void>();
  const send = vi.spyOn(delivery, 'sendRequest').mockImplementationOnce(
    async (_config, _settings, _request, signal) => {
      entered.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    },
  ).mockResolvedValue({ statusCode: 202, headers: {}, body: '' });
  const path = await directory();
  const queue = await prepare(new RemoteWriteQueue(config, {}, path));
  await append(queue);
  queue.start();
  await entered.promise;
  expect(queue.metrics().inFlightRequestBytes).toBeGreaterThan(0);
  await queue.stop();
  expect(queue.metrics()).toMatchObject({
    pendingRequests: 1, sentSamples: 0, retriedRequests: 0,
    inFlightRequestBytes: 0,
  });
  const reopened = await prepare(new RemoteWriteQueue(config, {}, path));
  reopened.start();
  await vi.waitFor(() => expect(reopened.metrics().pendingRequests).toBe(0));
  expect(reopened.metrics().sentSamples).toBe(1);
  expect(send).toHaveBeenCalledTimes(2);
});

test('keeps a request pending when a journal read stops mid-flight',
  async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    class PausedQueue extends RemoteWriteQueue {
      protected override async readPending(_reference: PendingRequest)
        : Promise<QueuedRequest> {
        entered.resolve();
        await resume.promise;
        throw 'journal read stopped';
      }
    }
    const send = vi.spyOn(delivery, 'sendRequest');
    const queue = await prepare(new PausedQueue(config, {}, await directory()));
    await append(queue);
    queue.start();
    await entered.promise;
    const stopped = queue.stop();
    resume.resolve();
    await stopped;
    expect(send).not.toHaveBeenCalled();
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 1, retriedRequests: 0, inFlightRequestBytes: 0,
    });
  });

test('retries non-Error read, send and acknowledgement failures', async () => {
  class RetryQueue extends RemoteWriteQueue {
    private readFailed = false;
    private ackFailed = false;

    protected override async readPending(reference: PendingRequest) {
      if (!this.readFailed) {
        this.readFailed = true;
        throw 'read unavailable';
      }
      return super.readPending(reference);
    }

    protected override async acknowledgeBatch(
      requests: readonly QueuedRequest[], sent = false,
    ) {
      if (!this.ackFailed) {
        this.ackFailed = true;
        throw 'acknowledgement unavailable';
      }
      return super.acknowledgeBatch(requests, sent);
    }
  }
  const send = vi.spyOn(delivery, 'sendRequest')
    .mockRejectedValueOnce('send unavailable')
    .mockResolvedValue({ statusCode: 202, headers: {}, body: '' });
  const queue = await prepare(new RetryQueue(config, {}, await directory()));
  await append(queue);
  queue.start();
  await vi.waitFor(() => expect(queue.metrics().pendingRequests).toBe(0));
  expect(send).toHaveBeenCalledTimes(2);
  expect(queue.metrics()).toMatchObject({
    sentSamples: 1, retriedRequests: 2, inFlightRequestBytes: 0,
  });
});
