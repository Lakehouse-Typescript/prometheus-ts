import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('filters deleted exemplars before persisting and notifying listeners',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-exemplar-'));
    let database = await TimeSeriesDatabase.open({ directory });
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    const exemplar = (timestamp: number) => createExemplar({
      seriesLabels: labels,
      labels: [{ name: 'trace_id', value: String(timestamp) }],
      timestamp, value: timestamp,
    });
    try {
      await database.appendWithExemplars([
        createSample({ labels, timestamp: 1_000, value: 1 }),
      ], [exemplar(1_000)]);
      await database.deleteSeries({
        matchers: [[{ name: '__name__', operator: '=', value: 'requests' }]],
        start: 1_000, end: 1_000,
      });
      const observed: number[][] = [];
      database.onAppend(({ exemplars }) => {
        observed.push(exemplars.map(({ timestamp }) => timestamp));
      });
      expect(await database.appendWithExemplars([], [
        exemplar(1_000), exemplar(2_000),
      ])).toBe(1);
      expect(observed).toEqual([[2_000]]);
      await database.close();
      database = await TimeSeriesDatabase.open({ directory });
      expect(database.selectExemplars([], { start: 0, end: 2_000 }))
        .toEqual([exemplar(2_000)]);
    } finally {
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

test('deduplicates metadata across writes in the same append batch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-metadata-batch-'));
  const database = await TimeSeriesDatabase.open({ directory });
  const metadata = createMetricMetadata({
    metricFamilyName: 'requests', type: 'counter', help: 'Requests', unit: '',
  });
  const observed: number[] = [];
  database.onAppend(({ metadata: entries }) => {
    observed.push(entries.length);
  });
  try {
    await Promise.all([
      database.appendWithMetadata([], [metadata], 'scrape'),
      database.appendWithMetadata([], [metadata], 'scrape'),
      database.appendWithMetadata([], [metadata], 'remote_write'),
    ]);
    expect(observed).toEqual([1, 0, 1]);
    expect(await database.metricMetadataAsync({ source: 'scrape' }))
      .toEqual([metadata]);
    expect(await database.metricMetadataAsync()).toEqual([metadata, metadata]);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a retried exemplar stays unique across coalesced writes, WAL replay and ring rollover', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-retry-'));
  const open = () => TimeSeriesDatabase.open({ directory, maxExemplars: 3 });
  let database = await open();
  const exemplar = (job: string, trace: string, value = 1) => createExemplar({
    seriesLabels: [{ name: '__name__', value: 'fare' }, { name: 'job', value: job }],
    labels: [{ name: 'trace_id', value: trace }], timestamp: 2_001, value,
  });
  const a = exemplar('stable', 'a');
  const b = exemplar('candidate', 'b');
  const c = exemplar('candidate', 'c');
  const d = exemplar('candidate', 'c', 2);
  const append = (...items: typeof a[]) => database.appendWithExemplars([], items);
  const read = () => database.selectExemplars([], { start: 0, end: 3_000 });
  try {
    const delivered: number[] = [];
    database.onAppend((change) => { delivered.push(change.exemplars.length); });
    expect(await Promise.all([append(a, b, a), append(b, c, c)]))
      .toEqual([2, 1]);
    expect(delivered).toEqual([2, 1]);
    expect(read()).toEqual([b, c, a]);
    await database.close();
    database = await open();
    expect(await append(a, c)).toBe(0);
    expect(await append(d, d, a)).toBe(2);
    expect(read()).toEqual([c, d, a]);
    await database.reconfigure({
      maxExemplars: 1, retentionDurationMs: 0, outOfOrderTimeWindowMs: 0,
    });
    expect(await append(a, c, a, b, b)).toBe(3);
    expect(read()).toEqual([b]);
    expect(await append(b)).toBe(0);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
