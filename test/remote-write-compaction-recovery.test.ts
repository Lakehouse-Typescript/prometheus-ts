import { mkdtemp, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { RemoteWriteConfig } from '../src/config/index.js';
import {
  defaultRemoteWriteQueueConfig,
} from '../src/config/config-remote-write-parsers.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { RemoteWriteQueue } from '../src/remote/write-manager-queue.js';
import type { PendingRequest } from '../src/remote/write-manager-types.js';
import { queuePath } from '../src/remote/write-manager-utils.js';
import * as logger from '../src/util/logger.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename) };
});

class InspectableQueue extends RemoteWriteQueue {
  failClose = false;
  closeFailure: unknown;
  compactions = 0;
  pauseRead: (() => Promise<void>) | undefined;

  compact() {return this.compactJournal();}
  scheduleCompaction() {this.scheduleJournalCompaction();}
  get references() {
    return this.pending.filter((entry): entry is PendingRequest => !!entry);
  }
  async ackFirst() {
    const reference = this.references[0]!;
    await this.acknowledge(await this.readPending(reference), true);
  }
  async ackFirstCount(count: number) {
    const requests = await Promise.all(
      this.references.slice(0, count).map((entry) => this.readPending(entry)),
    );
    await this.acknowledgeBatch(requests, true);
  }
  protected override async readPending(reference: PendingRequest) {
    await this.pauseRead?.();
    return super.readPending(reference);
  }
  protected override async closeReplacementJournal(handle: FileHandle) {
    if (this.closeFailure !== undefined) {
      const error = this.closeFailure;
      this.closeFailure = undefined;
      throw error;
    }
    if (this.failClose) {
      this.failClose = false;
      throw new Error('replacement close failed');
    }
    this.compactions += 1;
    await super.closeReplacementJournal(handle);
  }
}

const directories: string[] = [];
const queues: InspectableQueue[] = [];
afterEach(async () => {
  vi.mocked(open).mockReset();
  vi.mocked(rename).mockReset();
  await Promise.all(queues.splice(0).map((queue) => queue.stop()));
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

test.each([new Error('replacement unavailable'), 'replacement unavailable'])(
  'reports a scheduled compaction failure and allows a later retry',
  async (failure) => {
    const { directory, queue } = await fixture();
    await append(queue, 1);
    const log = vi.spyOn(logger, 'log').mockImplementation(() => undefined);
    try {
      queue.closeFailure = failure;
      queue.scheduleCompaction();
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(
        'error', expect.stringContaining('could not compact its journal: ' +
          'replacement unavailable'),
      ), { timeout: 5_000 });
      await append(queue, 2);
      await queue.compact();
      await queue.stop();
      queues.splice(queues.indexOf(queue), 1);
      const reopened = await openQueue(directory);
      expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
        .toEqual([1, 2]);
    } finally {
      log.mockRestore();
    }
  },
);

function configuration(): RemoteWriteConfig {
  return {
    url: 'http://127.0.0.1:1/write', timeoutMs: 1_000,
    protobufMessage: 'io.prometheus.write.v2.Request', mode: 'none',
    sendExemplars: true, sendNativeHistograms: true, sendMetadata: true,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: defaultRemoteWriteQueueConfig,
  };
}

async function openQueue(directory: string) {
  const queue = new InspectableQueue(configuration(), {}, directory);
  await queue.prepare();
  queues.push(queue);
  return queue;
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-queue-compact-'));
  directories.push(directory);
  return { directory, queue: await openQueue(directory) };
}

async function append(queue: InspectableQueue, timestamp: number) {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  await queue.append({
    samples: [createSample({ labels, timestamp, value: timestamp })],
    exemplars: [], metadata: [],
  });
}

test('compacts acknowledged records and preserves concurrent appends', async () => {
  const { directory, queue } = await fixture();
  await append(queue, 1);
  await append(queue, 2);
  await queue.ackFirst();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  queue.pauseRead = async () => {
    queue.pauseRead = undefined;
    entered.resolve();
    await resume.promise;
  };
  const compaction = queue.compact();
  await entered.promise;
  await append(queue, 3);
  resume.resolve();
  await compaction;
  expect(queue.references).toHaveLength(2);
  await queue.stop();
  queues.splice(queues.indexOf(queue), 1);
  const reopened = await openQueue(directory);
  expect(reopened.references).toHaveLength(2);
  expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
    .toEqual([2, 3]);
});

test('preserves concurrent acknowledgements and appends during compaction',
  async () => {
    const { directory, queue } = await fixture();
    await append(queue, 1);
    await append(queue, 2);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    queue.pauseRead = async () => {
      queue.pauseRead = undefined;
      entered.resolve();
      await resume.promise;
    };
    const first = queue.compact();
    await entered.promise;
    const second = queue.compact();
    try {
      await append(queue, 3);
      await queue.ackFirst();
    } finally {
      resume.resolve();
    }
    await Promise.all([first, second]);
    expect(queue.references.map(({ maxTimestamp }) => maxTimestamp))
      .toEqual([2, 3]);
    await queue.stop();
    queues.splice(queues.indexOf(queue), 1);
    const reopened = await openQueue(directory);
    expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
      .toEqual([2, 3]);
    expect(reopened.metrics().highestSentTimestamp).toBe(1);
  });

test('compacts before rejecting an append that fits after acknowledgement',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-queue-limit-'));
    directories.push(directory);
    const config = configuration();
    const queue = new InspectableQueue({
      ...config, queueConfig: { ...config.queueConfig, maxDiskBytes: 500 },
    }, {}, directory);
    await queue.prepare();
    queues.push(queue);
    await append(queue, 1);
    await queue.ackFirst();
    await append(queue, 2);
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 1, droppedRequests: 0, highestSentTimestamp: 1,
    });
    const path = queuePath(directory, queue.config);
    const entries = (await readFile(path, 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as { type: string });
    expect(entries.map(({ type }) => type)).toEqual(['sent', 'enqueue']);
    await queue.stop();
    queues.splice(queues.indexOf(queue), 1);
    const reopened = await openQueue(directory);
    expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
      .toEqual([2]);
    expect(reopened.metrics().highestSentTimestamp).toBe(1);
  });

test('rebuilds a large pending queue after acknowledging its first half',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-queue-large-'));
    directories.push(directory);
    const config = configuration();
    const queue = new InspectableQueue({
      ...config,
      queueConfig: { ...config.queueConfig, maxSamplesPerSend: 1 },
    }, {}, directory);
    await queue.prepare();
    queues.push(queue);
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    await queue.append({
      samples: Array.from({ length: 601 }, (_, index) => createSample({
        labels, timestamp: index + 1, value: index + 1,
      })),
      exemplars: [], metadata: [],
    });
    expect(queue.references).toHaveLength(601);
    await queue.ackFirstCount(301);
    expect(queue.references.map(({ maxTimestamp }) => maxTimestamp))
      .toEqual(Array.from({ length: 300 }, (_, index) => index + 302));
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 300, pendingSamples: 300, highestSentTimestamp: 301,
    });
    await queue.compact();
    await queue.stop();
    queues.splice(queues.indexOf(queue), 1);
    const reopened = await openQueue(directory);
    expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
      .toEqual(Array.from({ length: 300 }, (_, index) => index + 302));
    expect(reopened.metrics().highestSentTimestamp).toBe(301);
  });

test('schedules another compaction for acknowledgements made during a rewrite',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-queue-repeat-'));
    directories.push(directory);
    const config = configuration();
    const queue = new InspectableQueue({
      ...config, queueConfig: {
        ...config.queueConfig, maxSamplesPerSend: 1, maxDiskBytes: 150_000,
      },
    }, {}, directory);
    await queue.prepare();
    queues.push(queue);
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    await queue.append({
      samples: Array.from({ length: 400 }, (_, index) => createSample({
        labels, timestamp: index + 1, value: index + 1,
      })),
      exemplars: [], metadata: [],
    });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    queue.pauseRead = async () => {
      queue.pauseRead = undefined;
      entered.resolve();
      await resume.promise;
    };
    queue.scheduleCompaction();
    await entered.promise;
    try {
      await queue.ackFirstCount(300);
    } finally {
      resume.resolve();
    }
    await vi.waitFor(() => expect(queue.compactions).toBe(2), {
      timeout: 10_000,
    });
    await queue.compact();
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 100, highestSentTimestamp: 300,
    });
    expect(queue.metrics().journalBytes).toBeLessThan(60_000);
    await queue.stop();
    queues.splice(queues.indexOf(queue), 1);
    const reopened = await openQueue(directory);
    expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
      .toEqual(Array.from({ length: 100 }, (_, index) => index + 301));
  },
);

test('keeps the active journal usable when replacement creation fails', async () => {
  const { directory, queue } = await fixture();
  await append(queue, 1);
  const path = queuePath(directory, queue.config);
  const original = await readFile(path);
  queue.failClose = true;
  await expect(queue.compact()).rejects.toThrow('replacement close failed');
  expect(await readFile(path)).toEqual(original);
  expect((await readdir(join(path, '..'))).some((name) =>
    name.includes('.tmp-'))).toBe(false);
  await append(queue, 2);
  await queue.compact();
  await queue.stop();
  queues.splice(queues.indexOf(queue), 1);
  const reopened = await openQueue(directory);
  expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
    .toEqual([1, 2]);
});

test('keeps the original journal when the replacement rename fails', async () => {
  const { directory, queue } = await fixture();
  await append(queue, 1);
  await append(queue, 2);
  await queue.ackFirst();
  const path = queuePath(directory, queue.config);
  const original = await readFile(path);
  vi.mocked(rename).mockRejectedValueOnce(new Error('rename failed'));
  await expect(queue.compact()).rejects.toThrow('rename failed');
  expect(await readFile(path)).toEqual(original);
  await append(queue, 3);
  await queue.stop();
  queues.splice(queues.indexOf(queue), 1);
  const reopened = await openQueue(directory);
  expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
    .toEqual([2, 3]);
});

test.each(['directory sync', 'journal reopen'])(
  'recovers the rewritten journal after %s fails', async (failure) => {
    const { directory, queue } = await fixture();
    await append(queue, 1);
    await append(queue, 2);
    await queue.ackFirst();
    const path = queuePath(directory, queue.config);
    const actual = await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
    let failed = false;
    vi.mocked(open).mockImplementation(async (target, flags, mode) => {
      if (!failed && failure === 'journal reopen'
        && target === path && flags === 'a+') {
        failed = true;
        throw new Error('journal reopen failed');
      }
      const handle = await actual.open(target, flags, mode);
      if (!failed && failure === 'directory sync' && flags === 'r') {
        failed = true;
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(
          new Error('directory sync failed'),
        );
      }
      return handle;
    });
    await expect(queue.compact()).rejects.toThrow(`${failure} failed`);
    expect(failed).toBe(true);
    await append(queue, 3);
    await queue.stop();
    queues.splice(queues.indexOf(queue), 1);
    const reopened = await openQueue(directory);
    expect(reopened.references.map(({ maxTimestamp }) => maxTimestamp))
      .toEqual([2, 3]);
  },
);
