import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { normalizeLabels, type LabelMatcher } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('selects new matchers and moves prepared cursors in both directions',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-prepared-'));
    const database = await TimeSeriesDatabase.open({ directory });
    try {
      const samples = ['b', 'a'].flatMap((instance) => {
        const labels = normalizeLabels([
          { name: '__name__', value: 'prepared_metric' },
          { name: 'instance', value: instance },
        ]);
        return Array.from({ length: 130 }, (_, index) => createSample({
          labels, timestamp: (index + 1) * 1_000, value: index,
          ...(index === 2 ? { value: Number.NaN, stale: true as const } : {}),
        }));
      });
      await database.append(samples);
      const matchers: LabelMatcher[] = [
        { name: '__name__', operator: '=', value: 'prepared_metric' },
      ];
      const context = { checkTimeout: vi.fn() };
      const prepared = await database.prepareQuery([
        { start: 1_000, end: 130_000, matchers },
      ], context);
      const onlyA: LabelMatcher[] = [
        { name: 'instance', operator: '=', value: 'a' },
      ];
      const range = { start: 1_000, end: 3_000 };
      expect(prepared.selectRange(onlyA, range, context)[0]?.samples)
        .toHaveLength(2);
      expect(prepared.selectRawRange!(onlyA, range, context)[0]?.samples)
        .toHaveLength(3);
      expect(prepared.selectInstant(onlyA, 0, 2_000, context)).toEqual([]);
      expect(prepared.selectInstant(onlyA, 1_000, 2_000, context)[0]?.value)
        .toBe(0);
      expect(prepared.selectInstant(onlyA, 120_000, 2_000, context)[0]?.value)
        .toBe(119);
      expect(prepared.selectInstant(onlyA, 2_000, 2_000, context)[0]?.value)
        .toBe(1);
      const onlyB: LabelMatcher[] = [
        { name: 'instance', operator: '=', value: 'b' },
      ];
      const cost = await prepared.estimateQueryCostAsync!([
        { ...range, matchers: onlyB },
      ], context);
      expect(cost).toEqual({ seriesTouched: 1, samplesRead: 2 });
      expect(prepared.selectRange([], range, context)).toHaveLength(2);
    } finally {
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

test('merges overlapping prepared ranges without duplicate samples', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-overlap-'));
  const database = await TimeSeriesDatabase.open({ directory });
  try {
    const labels = normalizeLabels([{ name: '__name__', value: 'work' }]);
    const samples = Array.from({ length: 5_000 }, (_, index) =>
      createSample({ labels, timestamp: index + 1, value: index }));
    await database.append(samples);
    const matchers: LabelMatcher[] = [
      { name: '__name__', operator: '=', value: 'work' },
    ];
    let preparedUnits = 0;
    const context = {
      checkTimeout: vi.fn(),
      onPreparedSampleUnits: (units: number) => {preparedUnits += units;},
    };
    const prepared = await database.prepareQuery([
      { start: 1, end: 5_000, matchers },
      { start: 2_500, end: 5_000, matchers },
    ], context);
    const range = { start: 1, end: 5_000 };
    expect(prepared.selectRawRange!(matchers, range)[0]?.samples)
      .toEqual(samples);
    const iterated = [];
    for await (const series of prepared.iterateRawRange!(matchers, range)) {
      iterated.push(...series.samples);
    }
    expect(iterated).toEqual(samples);
    expect(preparedUnits).toBeGreaterThanOrEqual(samples.length);
    expect(context.checkTimeout).toHaveBeenCalled();
    const latest = await database.prepareQuery([
      { ...range, matchers, latestSampleOnly: true },
    ], context);
    expect(latest.selectInstant(matchers, 5_000, 1)[0]?.value).toBe(4_999);
    expect(latest.selectInstant(matchers, 0, 1)).toEqual([]);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
