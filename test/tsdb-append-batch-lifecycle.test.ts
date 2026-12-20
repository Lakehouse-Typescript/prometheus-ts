import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import type { DatabaseAppendContext } from '../src/tsdb/database/runtime.js';
import { DatabaseAppendService } from
  '../src/tsdb/database/services/append.js';

test('keeps later appends and durable data after failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-batch-'));
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const sample = (timestamp: number, value: number) => createSample({
    labels, timestamp, value,
  });
  let db: TimeSeriesDatabase | undefined;
  try {
    db = await TimeSeriesDatabase.open({ directory });
    const listenerFailure = new Error('listener unavailable');
    const observed: number[] = [];
    const unsubscribe = db.onAppend(async ({ samples }) => {
      const timestamp = samples[0]?.timestamp;
      if (timestamp !== undefined) {observed.push(timestamp);}
      if (timestamp === 1_003) {throw listenerFailure;}
    });
    const writes = Array.from({ length: 130 }, (_, index) =>
      db!.append([sample(1_000 + index, index)]));
    writes.splice(2, 0, db.append([sample(1_001, -1)]));
    const outcomes = await Promise.allSettled(writes);
    expect(outcomes[2]).toMatchObject({ status: 'rejected' });
    expect(outcomes[4]).toEqual({
      status: 'rejected', reason: listenerFailure,
    });
    expect(outcomes.filter(({ status }) => status === 'fulfilled'))
      .toHaveLength(129);
    expect(observed).toHaveLength(130);
    unsubscribe();
    await db.append([sample(1_130, 130)]);
    await db.close();
    db = await TimeSeriesDatabase.open({ directory });
    const series = db.selectRange([], { start: 1_000, end: 1_130 });
    const values = series[0]?.samples.map((item) =>
      'value' in item ? item.value : null);
    expect(values)
      .toEqual(Array.from({ length: 131 }, (_, index) => index));
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects queued appends when compaction recovery becomes required',
  async () => {
    const state = {
      closed: false, compactionCommitRecoveryRequired: false,
      appendQueue: Promise.resolve(),
    };
    const service = new DatabaseAppendService(
      { state } as unknown as DatabaseAppendContext,
    );
    const pending = Promise.allSettled([
      service.appendWithData([]), service.appendWithData([]),
    ]);
    state.compactionCommitRecoveryRequired = true;
    const results = await pending;
    for (const result of results) {
      expect(result).toMatchObject({ status: 'rejected',
        reason: expect.objectContaining({
          message: expect.stringContaining('compaction recovery'),
        }) });
    }
    await expect(service.appendWithData([]))
      .rejects.toThrow('compaction recovery');
    state.closed = true;
    await expect(service.appendWithData([])).rejects.toThrow('TSDB is closed');
    await expect(state.appendQueue).resolves.toBeUndefined();
  });
