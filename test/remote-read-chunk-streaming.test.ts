import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import {
  encodeRemoteReadChunkFrames, iterateChunksAsync,
  iterateRemoteReadChunkFramesAsync,
} from '../src/remote/read-encode-chunks.js';
import type { TimeSeriesDatabase } from '../src/tsdb/database.js';

function fixture(labelCount: number, sampleCount = 65) {
  const labels = normalizeLabels([
    { name: '__name__', value: 'streamed_metric' },
    ...Array.from({ length: labelCount }, (_, index) => ({
      name: `label_${String(index).padStart(5, '0')}`, value: 'value',
    })),
  ]);
  const samples = Array.from({ length: sampleCount }, (_, index) => ({
    labels, timestamp: index + 1, value: index,
    ...(index % 2 === 0 ? { startTimestamp: 1 } : {}),
  }));
  const selectRawRange = () => [{ labels, samples }];
  const queryable = { selectRawRange };
  const database = {
    selectRawRange, prepareQuery: async () => queryable,
  } as unknown as TimeSeriesDatabase;
  const query = { start: 0, end: 5_000, matchers: [] } as const;
  return { database, query, samples };
}

test('streams complete frames with the same bytes as synchronous reads',
  async () => {
    const { database, query } = fixture(1_025);
    const queries = new Array<typeof query>(2);
    queries[1] = query;
    const expected = encodeRemoteReadChunkFrames(database, queries, {});
    const frames: Buffer[] = [];
    for await (const frame of iterateRemoteReadChunkFramesAsync(
      database, queries, {},
    )) {frames.push(frame);}
    expect(frames).toHaveLength(1);
    expect(frames).toEqual(expected);
  });

test('checks cancellation after yielding a complete frame', async () => {
    const { database, query } = fixture(0);
  const controller = new AbortController();
  const failure = new Error('request cancelled');
  const frames = iterateRemoteReadChunkFramesAsync(
    database, [query, query], {}, controller.signal,
  );
  expect((await frames.next()).done).toBe(false);
  controller.abort(failure);
  await expect(frames.next()).rejects.toBe(failure);
});

test('splits large series near the frame byte target', () => {
  const { database, query } = fixture(0, 60_000);
  const frames = encodeRemoteReadChunkFrames(database, [query], {});
  expect(frames.length).toBeGreaterThan(1);
  expect(frames.every((frame) => frame.length < 1_050_000)).toBe(true);
});

test('checks timeouts while splitting large sample sets into chunks', async () => {
  const { samples } = fixture(0, 4_097);
  const checkTimeout = vi.fn();
  let count = 0;
  for await (const _chunk of iterateChunksAsync(samples, { checkTimeout })) {
    count += 1;
  }
  expect(count).toBe(samples.length);
  expect(checkTimeout.mock.calls.length).toBeGreaterThan(samples.length);
});
