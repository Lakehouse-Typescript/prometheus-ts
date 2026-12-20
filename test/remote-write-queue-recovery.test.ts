import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { defaultRemoteWriteQueueConfig } from
  '../src/config/config-remote-write-parsers.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { RemoteWriteQueue } from '../src/remote/write-manager-queue.js';
import type { PendingRequest } from '../src/remote/write-manager-types.js';
import * as encoding from '../src/remote/write-encode-protobuf.js';
import * as delivery from '../src/remote/write-manager-utils.js';

class RetryReadQueue extends RemoteWriteQueue {
  private failNextRead = true;

  protected override async readPending(reference: PendingRequest) {
    if (this.failNextRead) {
      this.failNextRead = false;
      throw new Error('temporary journal read failure');
    }
    return super.readPending(reference);
  }
}

class JournalQueue extends RemoteWriteQueue {
  get journal() {return this.handle!;}
}

test('retries journal reads and sends separately if batching fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-queue-read-'));
  const config: RemoteWriteConfig = {
    url: 'http://127.0.0.1:1/write', timeoutMs: 1_000,
    protobufMessage: 'prometheus.WriteRequest', mode: 'none',
    sendExemplars: false, sendNativeHistograms: true, sendMetadata: false,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: {
      ...defaultRemoteWriteQueueConfig, maxSamplesPerSend: 10,
      batchSendDeadlineMs: 20, minBackoffMs: 1, maxBackoffMs: 5,
    },
  };
  const send = vi.spyOn(delivery, 'sendRequest').mockResolvedValue({
    statusCode: 202, headers: {}, body: '',
  });
  const merge = vi.spyOn(encoding, 'mergeRemoteWriteRequests')
    .mockRejectedValueOnce(new Error('temporary merge failure'));
  const queue = new RetryReadQueue(config, {}, directory);
  try {
    await queue.prepare();
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    for (const timestamp of [1, 2]) {
      await queue.append({
        samples: [createSample({ labels, timestamp, value: 1 })],
        exemplars: [], metadata: [],
      });
    }
    queue.start();
    await vi.waitFor(() => {
      expect(queue.metrics().pendingRequests).toBe(0);
    }, { timeout: 5_000 });
    expect(merge).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(2);
    expect(queue.metrics()).toMatchObject({
      sentSamples: 2, retriedRequests: 1, inFlightRequestBytes: 0,
    });
  } finally {
    await queue.stop();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([202, 400])(
  'retries a failed acknowledgement without resending HTTP %i',
  async (statusCode) => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-ack-retry-'));
    const config: RemoteWriteConfig = {
      url: 'http://127.0.0.1:1/write', timeoutMs: 1_000,
      protobufMessage: 'prometheus.WriteRequest', mode: 'none',
      sendExemplars: false, sendNativeHistograms: true, sendMetadata: false,
      headers: {}, writeRelabelConfigs: [],
      queueConfig: {
        ...defaultRemoteWriteQueueConfig, minBackoffMs: 1, maxBackoffMs: 5,
      },
    };
    const send = vi.spyOn(delivery, 'sendRequest').mockResolvedValue({
      statusCode, headers: {}, body: '',
    });
    const queue = new JournalQueue(config, {}, directory);
    try {
      await queue.prepare();
      const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
      await queue.append({
        samples: [createSample({ labels, timestamp: 1, value: 1 })],
        exemplars: [], metadata: [],
      });
      vi.spyOn(queue.journal, 'sync')
        .mockRejectedValueOnce(new Error('temporary acknowledgement failure'));
      queue.start();
      await vi.waitFor(() => {
        expect(queue.metrics().pendingRequests).toBe(0);
      }, { timeout: 15_000 });
      expect(send).toHaveBeenCalledOnce();
      expect(queue.metrics()).toMatchObject({
        sentSamples: statusCode === 202 ? 1 : 0,
        failedSamples: statusCode === 400 ? 1 : 0,
      });
    } finally {
      await queue.stop();
      vi.restoreAllMocks();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
