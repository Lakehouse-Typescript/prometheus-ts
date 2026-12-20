import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('prepared queries yield during large series and sample scans', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cooperative-'));
  const database = await TimeSeriesDatabase.open({ directory });
  try {
    const sampleLabels = normalizeLabels([
      { name: '__name__', value: 'bulk_samples' },
    ]);
    const samples = Array.from({ length: 16_400 }, (_, index) => createSample({
      labels: sampleLabels, timestamp: index + 1, value: index,
    }));
    for (let index = 0; index < 4_096; index += 1) {
      samples.push(createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'bulk_series' },
          { name: 'instance', value: String(index) },
        ]),
        timestamp: 1,
        value: index,
      }));
    }
    await database.append(samples);
    const sampleMatchers = [
      { name: '__name__', operator: '=' as const, value: 'bulk_samples' },
    ];
    const seriesMatchers = [
      { name: '__name__', operator: '=' as const, value: 'bulk_series' },
    ];
    const context = { checkTimeout: () => undefined };
    const prepared = await database.prepareQuery([
      { start: 1, end: 16_400, matchers: sampleMatchers },
      { start: 1, end: 1, matchers: seriesMatchers },
    ], context);

    async function expectYield(
      operation: () => Promise<number>, expected: number,
    ) {
      let yielded = false;
      setImmediate(() => {yielded = true;});
      expect(await operation()).toBe(expected);
      expect(yielded).toBe(true);
    }

    const ranges = [{ start: 1, end: 16_400 }, { start: 2, end: 16_399 }];
    for (const range of ranges) {
      await expectYield(async () => {
        let count = 0;
        for await (const series of prepared.iterateRawRange!(
          sampleMatchers, range, context,
        )) {
          count += series.samples.length;
        }
        return count;
      }, range.end - range.start + 1);

      let cancelled = false;
      const cancellation = new Error('query cancelled');
      setImmediate(() => {cancelled = true;});
      const iterator = prepared.iterateRawRange!(sampleMatchers, range, {
        checkTimeout: () => {if (cancelled) {throw cancellation;}},
      })[Symbol.asyncIterator]();
      await expect(iterator.next()).rejects.toBe(cancellation);
    }

    await expectYield(async () => {
      let count = 0;
      for await (const _sample of prepared.iterateInstant!(
        seriesMatchers, 1, 1, context,
      )) {count += 1;}
      return count;
    }, 4_096);
    await expectYield(async () => {
      let count = 0;
      for await (const _series of prepared.iterateRawRange!(
        seriesMatchers, { start: 1, end: 1 }, context,
      )) {count += 1;}
      return count;
    }, 4_096);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
