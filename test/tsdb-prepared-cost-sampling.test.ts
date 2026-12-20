import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import type { QuerySelectorRange } from '../src/storage/interfaces.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('estimates sampled prepared ranges and instant reads consistently', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-cost-'));
  const database = await TimeSeriesDatabase.open({ directory });
  try {
    const samples = Array.from({ length: 51 }, (_, instance) => {
      const labels = normalizeLabels([
        { name: '__name__', value: 'cost_metric' },
        { name: 'instance', value: String(instance) },
      ]);
      return Array.from({ length: 105 }, (_, index) => createSample({
        labels, timestamp: index + 1,
        ...(index % 4 === 0
          ? { value: Number.NaN, stale: true as const }
          : { value: index }),
      }));
    }).flat();
    await database.append(samples);
    const selector: QuerySelectorRange = {
      start: 1, end: 105,
      matchers: [{ name: '__name__', operator: '=', value: 'cost_metric' }],
    };
    const context = { checkTimeout: vi.fn() };
    const prepared = await database.prepareQuery([selector], context);
    const range = { ...selector, estimatedEvaluations: 2, sampleWindowMs: 50 };
    const instant = {
      ...selector, estimatedEvaluations: 2, instantSamplesPerEvaluation: 3,
    };
    const present = Array.from({ length: 100 }, (_, index) =>
      Math.floor(index * 105 / 100)).filter((index) => index % 4 !== 0).length;
    expect(await prepared.estimateQueryCostAsync!([range], context))
      .toEqual({ seriesTouched: 51, samplesRead: 51 * present });
    expect(await prepared.estimateQueryCostAsync!([instant], context))
      .toEqual({ seriesTouched: 51, samplesRead: 306 });
    for (const query of [range, instant]) {
      expect(await prepared.estimateQueryCostAsync!([query], context))
        .toEqual(prepared.estimateQueryCost!([query], context));
    }
    const absent = {
      ...selector,
      matchers: [{ name: 'instance', operator: '=' as const, value: 'none' }],
    };
    expect(await prepared.estimateQueryCostAsync!([absent], context))
      .toEqual({ seriesTouched: 0, samplesRead: 0 });
    expect(context.checkTimeout).toHaveBeenCalledWith(true);
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
