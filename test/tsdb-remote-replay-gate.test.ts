import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import type { DatabaseAppendContext } from '../src/tsdb/database/runtime.js';
import { DatabaseAppendService } from '../src/tsdb/database/services/append.js';

function replayService() {
  const release = vi.fn();
  const runtime = {
    state: { agentMode: false, walSamples: [], metadata: new Map() },
    storageState: {
      holdAppendQueue: () => ({ preceding: Promise.resolve(), release }),
      isDeleted: () => false,
    },
    headState: { snapshotWalSamples: async () => [] },
    headRead: { exemplarValues: () => [] },
  } as unknown as DatabaseAppendContext;
  return { service: new DatabaseAppendService(runtime), release };
}

test.each(['resolve', 'reject'] as const)(
  'holds the append gate until the replay callback can %s', async (outcome) => {
    const { service, release } = replayService();
    const entered = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<number>();
    const error = new Error('replay failed');
    const replay = service.withRemoteWriteReplay(async (data) => {
      expect(data).toEqual({ samples: [], exemplars: [], metadata: [] });
      entered.resolve();
      return finished.promise;
    });
    const result = outcome === 'resolve'
      ? expect(replay).resolves.toBe(42)
      : expect(replay).rejects.toBe(error);
    await entered.promise;
    expect(release).not.toHaveBeenCalled();
    if (outcome === 'resolve') {finished.resolve(42);}
    else {finished.reject(error);}
    await result;
    expect(release).toHaveBeenCalledOnce();
  },
);

test('keeps writes behind an asynchronous replay handoff', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-replay-gate-'));
  const db = await TimeSeriesDatabase.open({ directory });
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const sample = (timestamp: number) => createSample({
    labels, timestamp, value: timestamp,
  });
  const resume = Promise.withResolvers<void>();
  try {
    await db.append([sample(1)]);
    const entered = Promise.withResolvers<void>();
    const replay = db.withRemoteWriteReplay(async (data) => {
      entered.resolve();
      await resume.promise;
      return data.samples;
    });
    await entered.promise;
    const events: number[] = [];
    db.onAppend(({ samples }) => {events.push(samples[0]!.timestamp);});
    const append = db.append([sample(2)]);
    await yieldToEventLoop();
    await yieldToEventLoop();
    expect(events).toEqual([]);
    resume.resolve();
    await expect(replay).resolves.toEqual([sample(1)]);
    await append;
    expect(events).toEqual([2]);
    expect(db.selectRange([], { start: 1, end: 2 })[0]?.samples)
      .toEqual([sample(1), sample(2)]);
  } finally {
    resume.resolve();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
