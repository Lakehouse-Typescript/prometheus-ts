import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import type {
  QueryExecutionContext,
  QuerySelectorRange,
  TimeRange,
} from '../src/storage/interfaces.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

describe('prepared query coverage', () => {
  let directory: string | undefined;
  let database: TimeSeriesDatabase | undefined;

  afterEach(async () => {
    await database?.close();
    database = undefined;
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
    directory = undefined;
  });

  test('prepares, reuses, iterates, selects and estimates a head snapshot', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-query-preparation-'),
    );
    database = await TimeSeriesDatabase.open({ directory });
    const sample = (
      instance: string,
      timestamp: number,
      value: number,
      stale = false,
    ): Sample =>
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: 'prepared_metric' },
          { name: 'instance', value: instance },
        ]),
        timestamp,
        value: stale ? Number.NaN : value,
        ...(stale ? { stale: true as const } : {}),
      });
    await database.append([
      sample('a', 1_000, 1),
      sample('a', 2_000, 2),
      sample('a', 3_000, 3),
      sample('b', 1_000, 10),
      sample('b', 2_000, 20),
      sample('b', 3_000, 0, true),
    ]);

    const matchers = [
      { name: '__name__', operator: '=' as const, value: 'prepared_metric' },
    ];
    const selector: QuerySelectorRange = { start: 1_000, end: 3_000, matchers };
    const timeout = vi.fn();
    const preparedSamples: Sample[] = [];
    const prepared = await database.prepareQuery([selector], {
      checkTimeout: timeout,
      onSamplePrepared: (sample) => preparedSamples.push(sample),
    });
    expect(prepared.instantSeriesAreLabelOrdered).toBe(true);
    expect(prepared.instantSeriesCountHint).toBe(2);
    expect(preparedSamples).toHaveLength(6);

    const readLabels = vi.fn();
    const readSamples = vi.fn();
    const readContext: QueryExecutionContext = {
      checkTimeout: timeout,
      onSeriesRead: readLabels,
      onSampleRead: readSamples,
    };
    expect(
      prepared
        .selectInstant(matchers, 2_500, 2_000, readContext)
        .map(({ value }) => value),
    ).toEqual([2, 20]);
    expect(
      prepared
        .selectInstant(matchers, 3_500, 2_000, readContext)
        .map(({ value }) => value),
    ).toEqual([3]);

    const instantSamples: Sample[] = [];
    for await (const value of prepared.iterateInstant!(
      matchers,
      2_500,
      2_000,
      readContext,
    )) {
      instantSamples.push(value);
    }
    expect(instantSamples).toHaveLength(2);
    const laterInstantSamples: Sample[] = [];
    for await (const value of prepared.iterateInstant!(
      matchers,
      3_500,
      2_000,
      readContext,
    )) {
      laterInstantSamples.push(value);
    }
    expect(laterInstantSamples).toHaveLength(1);

    const allRaw: Array<{
      labels: readonly { name: string; value: string }[];
      samples: readonly Sample[];
    }> = [];
    for await (const value of prepared.iterateRawRange!(
      matchers,
      { start: 1_000, end: 4_000 },
      readContext,
    )) {
      allRaw.push(value);
    }
    expect(allRaw).toHaveLength(2);
    const partialRaw: Array<{ samples: readonly Sample[] }> = [];
    for await (const value of prepared.iterateRawRange!(
      matchers,
      { start: 2_000, end: 2_500 },
      readContext,
    )) {
      partialRaw.push(value);
    }
    expect(partialRaw).toHaveLength(2);
    expect(partialRaw.every(({ samples }) => samples.length === 1)).toBe(true);

    const range: TimeRange = { start: 2_000, end: 2_500 };
    expect(prepared.selectRawRange!(matchers, range, readContext)).toHaveLength(
      2,
    );
    expect(prepared.selectRange(matchers, range, readContext)).toHaveLength(2);
    expect(
      prepared
        .selectRange(matchers, { start: 1_000, end: 3_000 }, readContext)
        .map(({ samples }) => samples.length),
    ).toEqual([3, 2]);
    expect(prepared.selectSeries(matchers, range)).toHaveLength(2);
    expect(prepared.selectSeries(matchers)).toHaveLength(2);
    expect(prepared.labelNames(matchers)).toContain('instance');
    expect(prepared.labelValues('instance', matchers)).toEqual(['a', 'b']);
    expect(
      prepared.estimateQueryCost!([selector], readContext).seriesTouched,
    ).toBe(2);
    expect(
      (await prepared.estimateQueryCostAsync!([selector], readContext))
        .seriesTouched,
    ).toBe(2);
    expect(readLabels).toHaveBeenCalled();
    expect(readSamples).toHaveBeenCalled();

    let replayedSamples = 0;
    await database.prepareQuery([selector], {
      checkTimeout: timeout,
      onSamplePrepared: () => {replayedSamples += 1;},
    });
    expect(replayedSamples).toBe(6);

    const latest = await database.prepareQuery(
      [{ ...selector, latestSampleOnly: true }],
      { checkTimeout: timeout },
    );
    expect(latest.selectInstant(matchers, 3_001, 1, readContext)).toHaveLength(
      0,
    );
    expect(
      latest.selectInstant(matchers, 3_001, 1_001, readContext).length,
    ).toBeGreaterThan(0);

    const direct = await database.prepareQuery([], { checkTimeout: timeout });
    expect(direct.selectInstant(matchers, 3_000, 1_000)).toHaveLength(1);
    expect(direct.selectRange(matchers, range)).toHaveLength(2);
    expect(direct.selectRawRange!(matchers, range)).toHaveLength(2);
    expect(direct.selectSeries(matchers)).toHaveLength(2);
    expect(direct.labelNames(matchers)).toContain('instance');
    expect(direct.labelValues('instance', matchers)).toEqual(['a', 'b']);

    expect(() => prepared.selectInstant(matchers, Number.NaN, 1)).toThrow(
      'safe integer',
    );
    expect(() => prepared.selectInstant(matchers, 1_000, -1)).toThrow(
      'non-negative',
    );
    expect(timeout).toHaveBeenCalled();
  });

  test('filters deleted head samples and reports prepared sample units', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-query-preparation-delete-'),
    );
    database = await TimeSeriesDatabase.open({ directory });
    const labels = normalizeLabels([
      { name: '__name__', value: 'prepared_metric' },
      { name: 'instance', value: 'a' },
    ]);
    const otherLabels = normalizeLabels([
      { name: '__name__', value: 'prepared_metric' },
      { name: 'instance', value: 'b' },
    ]);
    await database.append([
      ...[1_000, 2_000, 3_000].map((timestamp) =>
        createSample({ labels, timestamp, value: timestamp / 1_000 }),
      ),
      ...[1_000, 2_000, 3_000].map((timestamp) =>
        createSample({
          labels: otherLabels,
          timestamp,
          value: timestamp / 1_000,
        }),
      ),
    ]);
    await database.deleteSeries({
      matchers: [[
        { name: '__name__', operator: '=', value: 'prepared_metric' },
        { name: 'instance', operator: '=', value: 'a' },
      ]],
      start: 2_000,
      end: 2_000,
    });

    const matcher = [
      { name: '__name__', operator: '=' as const, value: 'prepared_metric' },
    ];
    const units: number[] = [];
    const prepared = await database.prepareQuery([{
      start: 1_000,
      end: 3_000,
      matchers: matcher,
    }], {
      checkTimeout: () => undefined,
      onPreparedSampleUnits: (count) => units.push(count),
    });
    expect(
      prepared
        .selectRange(matcher, { start: 1_000, end: 3_000 })
        .map(({ samples }) => samples.map(({ timestamp }) => timestamp)),
    ).toEqual([
      [1_000, 3_000],
      [1_000, 2_000, 3_000],
    ]);
    expect(units.reduce((sum, count) => sum + count, 0)).toBe(5);
  });

  test('prepares samples from multiple compacted blocks and reuses a single block snapshot', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-query-preparation-blocks-'),
    );
    database = await TimeSeriesDatabase.open({
      directory,
      blockDurationMs: 2_000,
      retentionDurationMs: 100_000,
    });
    const labels = normalizeLabels([
      { name: '__name__', value: 'compacted_prepared_metric' },
    ]);
    const samples = [1_000, 3_000, 5_000].map((timestamp) => createSample({
      labels,
      timestamp,
      value: timestamp / 1_000,
    }));
    await database.append(samples);
    await database.compact();
    expect(database.blockMetadata().length).toBeGreaterThan(1);

    const matchers = [
      {
        name: '__name__',
        operator: '=' as const,
        value: 'compacted_prepared_metric',
      },
    ];
    const selector: QuerySelectorRange = { start: 1_000, end: 5_000, matchers };
    const prepared = await database.prepareQuery([selector], {
      checkTimeout: () => undefined,
    });
    expect(
      prepared
        .selectRange(matchers, { start: 1_000, end: 5_000 })[0]
        ?.samples.map(({ timestamp }) => timestamp),
    ).toEqual([1_000, 3_000, 5_000]);
    expect(prepared.instantSeriesAreLabelOrdered).toBe(true);

    const firstDirectory = directory;
    await database.close();
    database = undefined;
    if (firstDirectory !== undefined) {
      await rm(firstDirectory, { recursive: true, force: true });
    }
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-query-preparation-single-block-'),
    );
    database = await TimeSeriesDatabase.open({
      directory,
      blockDurationMs: 2_000,
      retentionDurationMs: 100_000,
    });
    await database.append([1_000, 3_000].map((timestamp) => createSample({
      labels,
      timestamp,
      value: timestamp / 1_000,
    })));
    await database.compact();
    expect(database.blockMetadata()).toHaveLength(1);
    const singleBlock = await database.prepareQuery([{
      start: 1_000, end: 3_000, matchers,
    }], { checkTimeout: () => undefined });
    expect(
      singleBlock
        .selectRange(matchers, { start: 1_000, end: 3_000 })[0]
        ?.samples.map(({ timestamp }) => timestamp),
    ).toEqual([1_000, 3_000]);
  });

  test('rejects preparation after the database closes', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-query-preparation-closed-'),
    );
    database = await TimeSeriesDatabase.open({ directory });
    await database.close();
    await expect(
      database.prepareQuery([], { checkTimeout: () => undefined }),
    ).rejects.toThrow('TSDB is closed');
  });

  test('reuses a reopened block for single and overlapping selectors', async () => {
    directory = await mkdtemp(
      join(tmpdir(), 'prometheus-ts-query-preparation-reopened-'),
    );
    const options = {
      directory, blockDurationMs: 2_000, retentionDurationMs: 100_000,
    };
    database = await TimeSeriesDatabase.open(options);
    const samples = Array.from({ length: 4_096 }, (_, index) => createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'reopened_metric' },
        { name: 'instance', value: String(index).padStart(4, '0') },
      ]),
      timestamp: 1_000, value: index,
    }));
    await database.append(samples);
    await database.compact();
    await database.close();
    database = await TimeSeriesDatabase.open(options);
    const matchers = [{ name: '__name__', operator: '=' as const,
      value: 'reopened_metric' }];
    const selector = { start: 0, end: 1_500, matchers };
    const units = vi.fn();
    for (const selectors of [[selector], [selector, selector]]) {
      const prepared = await database.prepareQuery(selectors, {
        checkTimeout: () => undefined, onPreparedSampleUnits: units,
      });
      const result = prepared.selectRange(matchers, { start: 0, end: 1_500 });
      expect(result).toHaveLength(samples.length);
      expect(result[0]?.samples[0]?.timestamp).toBe(1_000);
      expect(prepared.instantSeriesAreLabelOrdered).toBe(true);
    }
    expect(units).toHaveBeenCalled();
  });
});
