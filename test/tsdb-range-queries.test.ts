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
