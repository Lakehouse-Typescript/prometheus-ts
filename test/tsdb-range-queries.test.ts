import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('queries a rotated exemplar buffer and cancels large reads', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-range-'));
  const db = await TimeSeriesDatabase.open({ directory, maxExemplars: 4_096 });
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const otherLabels = normalizeLabels([{ name: '__name__', value: 'errors' }]);
  const range = { start: 0, end: 4_100 };
  try {
    const exemplars = Array.from({ length: 4_100 }, (_, index) =>
      createExemplar({
        seriesLabels: labels,
        labels: [{ name: 'trace_id', value: String(index) }],
        timestamp: index + 1, value: index,
      }));
    await db.appendWithExemplars([
      createSample({ labels, timestamp: 4_100, value: 1 }),
      createSample({ labels: otherLabels, timestamp: 2, value: 1 }),
    ], exemplars);
    const checks = vi.fn();
    const selected = await db.selectExemplarsAsync([], range, {
      checkTimeout: checks,
    });
    expect(selected).toEqual(db.selectExemplars([], range));
    expect(selected).toHaveLength(4_096);
    expect(selected[0]?.timestamp).toBe(5);
    expect(checks.mock.calls.length).toBeGreaterThan(4);

    const controller = new AbortController();
    const cancelled = new Error('exemplar query cancelled');
    setImmediate(() => controller.abort(cancelled));
    await expect(db.selectExemplarsAsync([], range, {
      checkTimeout: () => {if (controller.signal.aborted) {throw cancelled;}},
    })).rejects.toBe(cancelled);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('selects unique series labels across matcher sets with limits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-labels-'));
  const db = await TimeSeriesDatabase.open({ directory });
  try {
    const labels = ['a', 'b', 'c'].map((name) =>
      normalizeLabels([{ name: '__name__', value: name }]));
    await db.append(labels.map((item, index) =>
      createSample({ labels: item, timestamp: index + 1, value: 1 })));
    const sets = [
      [{ name: '__name__', operator: '=', value: 'a' }],
      [{ name: '__name__', operator: '=', value: 'b' }],
    ] as const;
    const range = { start: 1, end: 2 };
    expect(await db.selectSeriesLabels(sets, range))
      .toEqual(labels.slice(0, 2));
    expect(await db.selectSeriesLabels(sets, range, undefined, 1))
      .toEqual([labels[0]]);
    const reversed = [
      [{ name: '__name__', operator: '=', value: 'c' }],
      sets[1], sets[1], sets[0],
    ] as const;
    expect(await db.selectSeriesLabels(reversed, undefined, undefined, 2))
      .toEqual(labels.slice(0, 2));
    expect(await db.selectSeriesLabels([], range)).toEqual([]);
    await expect(db.selectSeriesLabels(sets, range, undefined, 0))
      .rejects.toThrow('selection limit');
    const controller = new AbortController();
    controller.abort(new Error('labels cancelled'));
    await expect(db.selectSeriesLabels(sets, range, controller.signal))
      .rejects.toThrow('labels cancelled');
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a grouped exemplar query preserves timestamp ties and filters overlapping selectors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-groups-'));
  const db = await TimeSeriesDatabase.open({ directory, maxExemplars: 7 });
  const labels = (region: string) => normalizeLabels([
    { name: '__name__', value: 'fare' }, { name: 'region', value: region },
  ]);
  const exemplar = (region: string, timestamp: number, trace: string) =>
    createExemplar({ seriesLabels: labels(region), timestamp, value: 1,
      labels: [{ name: 'trace', value: trace }] });
  const items = [
    exemplar('Berlin', 0, 'drop'), exemplar('東京', 2, 'a'),
    exemplar('Zürich', 2, 'b'), exemplar('東京', 1, 'c'),
    exemplar('Zürich', 1, 'd'), exemplar('東京', 1, 'e'),
    exemplar('Zürich', 2, 'f'), exemplar('Berlin', 4, 'g'),
  ];
  try {
    await db.appendWithExemplars([], items);
    const range = { start: 1, end: 2 };
    const all = [{ name: '__name__', operator: '=', value: 'fare' }] as const;
    const selectors = [all, [{ name: 'region', operator: '=', value: '東京' }]] as const;
    const result = await db.selectExemplarsForMatchersAsync(selectors, range);
    expect(result).toEqual(db.selectExemplars(all, range));
    expect(result.map((item) => item.labels[0]?.value)).toEqual(['d', 'b', 'f', 'c', 'e', 'a']);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a sparse ring switches to grouped reads after several updates per series', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-sparse-'));
  const db = await TimeSeriesDatabase.open({ directory, maxExemplars: 32 });
  const items = (timestamp: number) => Array.from({ length: 16 }, (_, index) =>
    createExemplar({
      seriesLabels: [{ name: '__name__', value: 'fare' },
        { name: 'instance', value: String(16 - index) }],
      labels: [{ name: 'trace_id', value: String(index) }],
      timestamp, value: index,
    }));
  const range = { start: 0, end: 10 };
  try {
    for (const time of [3, 1, 2]) {
      await db.appendWithExemplars([], items(time));
      expect(await db.selectExemplarsAsync([], range)).toEqual(db.selectExemplars([], range));
    }
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
