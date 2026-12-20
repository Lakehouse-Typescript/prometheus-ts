import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { WriteAheadLog } from '../src/tsdb/wal-writer.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests_total' }]);
const sample = (timestamp: number) => createSample({
  labels, timestamp, value: timestamp,
});

test.each([undefined, 1_000])('serializes writes and close, bucket: %s',
  async (bucketDurationMs) => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-wal-writes-'));
    const { wal } = await WriteAheadLog.open(directory, undefined,
      bucketDurationMs === undefined ? {} : { bucketDurationMs });
    try {
      const writes = Array.from({ length: 100 }, (_, index) =>
        wal.append([sample(index + 1)]));
      if (bucketDurationMs === undefined) {
        writes.splice(50, 0, wal.append(new Array<Sample>(1)));
      }
      const results = Promise.allSettled(writes);
      const closing = wal.close();
      const outcomes = await results;
      await closing;
      expect(outcomes.filter(({ status }) => status === 'rejected'))
        .toHaveLength(bucketDurationMs === undefined ? 1 : 0);
      expect((await wal.read()).samples).toEqual(
        Array.from({ length: 100 }, (_, index) => sample(index + 1)),
      );
    } finally {
      await wal.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

test('orders replacement, staged writes, appends and reads', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-wal-stage-order-'),
  );
  const { wal } = await WriteAheadLog.open(directory);
  try {
    await wal.append([sample(1)]);
    const stage = await wal.prepareReplacement([sample(2)]);
    const staged = wal.appendPreparedReplacement(stage, [sample(3)], [], []);
    const committed = wal.commitPreparedReplacement(stage);
    const appended = wal.append([sample(4)]);
    const read = wal.read();
    await Promise.all([staged, committed, appended]);
    expect((await read).samples).toEqual([sample(2), sample(3), sample(4)]);
    const replacement = wal.replace([sample(5)]);
    const following = wal.append([sample(6)]);
    await Promise.all([replacement, following]);
    expect((await wal.read()).samples).toEqual([sample(5), sample(6)]);
  } finally {
    await wal.close();
    await rm(directory, { recursive: true, force: true });
  }
});
