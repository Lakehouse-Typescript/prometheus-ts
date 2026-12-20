import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createMetricMetadata } from '../src/model/metadata.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('queries and cancels large metadata families cooperatively', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-metadata-query-'));
  const database = await TimeSeriesDatabase.open({ directory });
  const metadata = [
    ...Array.from({ length: 1_024 }, (_, index) => createMetricMetadata({
      metricFamilyName: 'shared', type: 'counter', help: String(index),
      unit: '',
    })),
    ...Array.from({ length: 512 }, (_, index) => createMetricMetadata({
      metricFamilyName: `metric_${index}`, type: 'gauge', help: '', unit: '',
    })),
  ];
  try {
    await database.appendWithMetadata([], metadata, 'scrape');
    const all = await database.metricMetadataAsync();
    expect(all).toEqual(database.metricMetadata());
    expect(all).toHaveLength(1_536);
    expect(await database.metricMetadataAsync({
      metricNames: ['shared'], limitPerMetric: 1,
    })).toHaveLength(1);
    for (const limit of [-1, 1.5, Infinity, NaN]) {
      await expect(database.metricMetadataAsync({ limit }))
        .rejects.toThrow('Metadata limit');
      await expect(database.metricMetadataAsync({ limitPerMetric: limit }))
        .rejects.toThrow('Per-metric metadata limit');
    }
    const alreadyCancelled = new AbortController();
    alreadyCancelled.abort(null);
    await expect(database.metricMetadataAsync({}, alreadyCancelled.signal))
      .rejects.toMatchObject({ name: 'AbortError' });

    for (const metricNames of [
      ['shared'],
      Array.from({ length: 512 }, (_, index) => `metric_${index}`),
    ]) {
      const controller = new AbortController();
      const failure = new Error('metadata query cancelled');
      setImmediate(() => controller.abort(failure));
      const query = database.metricMetadataAsync(
        { metricNames }, controller.signal,
      );
      await expect(query)
        .rejects.toBe(failure);
    }
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
