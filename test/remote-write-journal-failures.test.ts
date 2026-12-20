import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  defaultRemoteWriteQueueConfig,
} from '../src/config/config-remote-write-parsers.js';
import type { RemoteWriteConfig } from '../src/config/index.js';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  createMetricMetadata, type MetricMetadata,
} from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import { RemoteWriteQueue } from '../src/remote/write-manager-queue.js';
import type { PendingRequest } from '../src/remote/write-manager-types.js';
import { queuePath } from '../src/remote/write-manager-utils.js';

class InspectableQueue extends RemoteWriteQueue {
  get journal() {return this.handle!;}
  get failure() {return this.journalFailure;}
  get path() {return queuePath(this.directory, this.config);}
  get reference() {return [...this.pendingById.values()][0]!;}
  read(reference = this.reference) {return this.readPending(reference);}
  replace(reference: PendingRequest) {
    this.pendingById.set(reference.id, reference);
  }
  remember(entries: readonly MetricMetadata[]) {
    this.rememberMetadata(entries);
  }
  writeBytes(bytes: Buffer) {return this.writeJournalBytesUnlocked(bytes);}
}

const directories: string[] = [];
const queues: InspectableQueue[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(queues.splice(0).map((queue) => queue.stop()));
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function queue(
  overrides: Partial<RemoteWriteConfig['queueConfig']> = {},
  mode: RemoteWriteConfig['mode'] = 'none',
) {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-journal-'));
  directories.push(directory);
  const config: RemoteWriteConfig = {
    url: 'http://127.0.0.1:1/write', timeoutMs: 1_000,
    protobufMessage: 'io.prometheus.write.v2.Request', mode,
    sendExemplars: true, sendNativeHistograms: true, sendMetadata: true,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: { ...defaultRemoteWriteQueueConfig, ...overrides },
  };
  const instance = new InspectableQueue(config, {}, directory);
  await instance.prepare();
  queues.push(instance);
  return instance;
}

test('rolls back an unsynced journal append and accepts a later write',
  async () => {
    const instance = await queue();
    await instance.writeBytes(Buffer.from('first\n'));
    vi.spyOn(instance.journal, 'sync').mockRejectedValueOnce(new Error('sync'));
    await expect(instance.writeBytes(Buffer.from('second\n')))
      .rejects.toThrow('sync');
    expect((await instance.journal.stat()).size).toBe(6);
    expect(instance.failure).toBeUndefined();
    expect(await instance.writeBytes(Buffer.from('third\n'))).toBe(6);
    expect((await instance.journal.stat()).size).toBe(12);
  });

test('stops further writes when journal rollback also fails', async () => {
  const instance = await queue();
  await instance.writeBytes(Buffer.from('first\n'));
  vi.spyOn(instance.journal, 'sync').mockRejectedValueOnce(new Error('sync'));
  vi.spyOn(instance.journal, 'truncate')
    .mockRejectedValueOnce(new Error('truncate'));
  await expect(instance.writeBytes(Buffer.from('second\n')))
    .rejects.toThrow('Unable to roll back');
  expect(instance.failure).toBeInstanceOf(AggregateError);
  await expect(instance.writeBytes(Buffer.from('third\n')))
    .rejects.toBe(instance.failure);
});

test('recovers valid requests around damaged journal records', async () => {
  const originalQueue = await queue();
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  for (const timestamp of [1, 2]) {
    await originalQueue.append({
      samples: [createSample({ labels, timestamp, value: timestamp })],
      exemplars: [], metadata: [],
    });
  }
  const path = originalQueue.path;
  await originalQueue.stop();
  const original = await readFile(path, 'utf8');
  const records = original.split('\n').filter(Boolean);
  const enqueue = records.find((record) =>
    JSON.parse(record).type === 'enqueue');
  expect(enqueue).toBeDefined();
  const damaged = Buffer.concat([
    Buffer.from(original), Buffer.from(`${enqueue}\r\n`),
    Buffer.from([0xff, 0x0a]), Buffer.from('null\ninvalid\n'),
    Buffer.from('{"type":"sent","timestamp":123}'),
  ]);
  await writeFile(path, damaged);

  const recovered = new InspectableQueue(
    originalQueue.config, {}, dirname(path),
  );
  queues.push(recovered);
  await recovered.prepare();
  expect(recovered.metrics()).toMatchObject({
    pendingRequests: 2, pendingSamples: 2, journalRecoveries: 1,
    journalRecoveredRecords: records.length + 1, journalCorruptRecords: 4,
  });
  const archive = (await readdir(dirname(path)))
    .find((name) => name.startsWith(`.corrupt-${basename(path)}-`));
  expect(archive).toBeDefined();
  expect(await readFile(join(dirname(path), archive!, basename(path))))
    .toEqual(damaged);
  await recovered.stop();

  const reopened = new InspectableQueue(
    originalQueue.config, {}, dirname(path),
  );
  queues.push(reopened);
  await reopened.prepare();
  expect(reopened.metrics()).toMatchObject({
    pendingRequests: 2, pendingSamples: 2, journalRecoveries: 0,
  });
});

test('detects a journal truncated below its tracked offset', async () => {
  const instance = await queue();
  await instance.writeBytes(Buffer.from('first\n'));
  await instance.journal.truncate(0);
  vi.spyOn(instance.journal, 'writeFile')
    .mockRejectedValueOnce(new Error('write'));
  await expect(instance.writeBytes(Buffer.from('second\n')))
    .rejects.toMatchObject({
      errors: [expect.any(Error), expect.objectContaining({
        message: 'Remote write queue journal is shorter than its ' +
          'tracked offset',
      })],
    });
});

test('drops expired samples and exemplars and enforces the disk limit',
  async () => {
    const instance = await queue({ sampleAgeLimitMs: 1_000, maxDiskBytes: 1 });
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    const now = Date.now();
    await instance.append({
      samples: [now - 10_000, now].map((timestamp) =>
        createSample({ labels, timestamp, value: 1 })),
      exemplars: [now - 10_000, now].map((timestamp) => createExemplar({
        seriesLabels: labels, labels: [{ name: 'trace_id', value: 'abc' }],
        timestamp, value: 1,
      })),
      metadata: [],
    });
    expect(instance.metrics()).toMatchObject({
      pendingRequests: 0, droppedRequests: 1, droppedSamples: 2,
      droppedExemplars: 2,
    });
  });

test('tracks samples and exemplars dropped in start-timestamp mode',
  async () => {
    const instance = await queue({}, 'stateless-st');
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests_total' },
    ]);
    const metadata = [createMetricMetadata({
      metricFamilyName: 'requests_total', type: 'counter', help: '', unit: '',
    })];
    const exemplar = createExemplar({
      seriesLabels: labels, labels: [{ name: 'trace_id', value: 'abc' }],
      timestamp: 100, value: 1,
    });
    for (const timestamp of [100, 200]) {
      await instance.append({
        samples: [createSample({ labels, timestamp, value: 1 })],
        exemplars: [exemplar], metadata,
      });
    }
    await instance.append({
      samples: [createSample({ labels, timestamp: 300, startTimestamp: 50,
        value: 2 })], exemplars: [], metadata,
    });
    expect(instance.metrics()).toMatchObject({
      droppedSamples: 2, droppedExemplars: 2, pendingRequests: 1,
    });
  });

test('detects truncated and changed disk-backed queue records', async () => {
  const instance = await queue({ maxMemoryBytes: 1 });
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  await instance.append({
    samples: [createSample({ labels, timestamp: 1, value: 2 })],
    exemplars: [], metadata: [],
  });
  const reference = instance.reference;
  expect(reference.body).toBeUndefined();
  const original = await readFile(instance.path);
  const queued = await instance.read();
  expect(queued).toMatchObject({ id: reference.id, samples: 1 });
  await writeFile(instance.path, Buffer.alloc(0));
  await expect(instance.read()).rejects.toThrow('truncated');
  await writeFile(instance.path, original.toString('utf8')
    .replace(reference.id, 'x'.repeat(reference.id.length)));
  await expect(instance.read()).rejects.toThrow('is invalid');
  await writeFile(instance.path, original);
  instance.replace({ ...reference, decompressedBytes:
    reference.decompressedBytes + 1 });
  await expect(instance.read()).rejects.toThrow('changed size metadata');
  instance.replace(reference);
  expect(await instance.read()).toEqual(queued);
});

test('deduplicates metadata variants for stateless queues', async () => {
  const first = createMetricMetadata({
    metricFamilyName: 'requests', type: 'counter', help: 'Requests', unit: '',
  });
  const second = createMetricMetadata({ ...first, help: 'Request count' });
  const stateless = await queue({}, 'stateless');
  stateless.remember([first, first, second, second]);
  expect(stateless.metrics()).toMatchObject({
    metadataCatalogFamilies: 1, metadataCatalogEntries: 2,
  });
  const regular = await queue();
  regular.remember([first]);
  expect(regular.metrics()).toMatchObject({
    metadataCatalogFamilies: 0, metadataCatalogEntries: 0,
  });
});
