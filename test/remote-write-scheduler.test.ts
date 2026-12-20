import { expect, test } from 'vitest';
import {
  RemoteWriteQueueScheduler,
} from '../src/remote/write-manager-scheduler.js';
import type { PendingRequest } from '../src/remote/write-manager-types.js';

function reference(id: number, shard: number, offset = id): PendingRequest {
  return {
    id: String(id), shard, journalOffset: offset, journalLength: 10,
    decompressedBytes: 20, samples: 2, histograms: 1, exemplars: 1,
    protobufMessage: 'prometheus.WriteRequest', mode: 'none',
  };
}

test('schedules shards by journal order while keeping each shard serial', () => {
  const scheduler = new RemoteWriteQueueScheduler();
  const pending = [
    reference(1, 4, 5), reference(2, 2, 2), reference(3, 5, 3),
    reference(4, 1, 2), reference(5, 3, 1), reference(6, 0, 6),
    reference(7, 3, 7),
  ];
  pending.forEach((entry) => scheduler.add(entry));
  const active: PendingRequest[] = [];
  for (let entry; (entry = scheduler.takeReady());) {
    active.push(entry);
  }
  expect(active.map((entry) => entry.id))
    .toEqual(['5', '4', '2', '3', '1', '6']);
  expect(scheduler.activeShardCount).toBe(6);
  const first = active[0]!;
  scheduler.remove(first, []);
  scheduler.release(first.shard!);
  expect(scheduler.takeReady()?.id).toBe('7');
  scheduler.remove(pending[6]!, []);
  scheduler.release(3);
  expect(scheduler.hasReady).toBe(false);
});

test('respects item, journal, memory and request limits when batching', () => {
  const scheduler = new RemoteWriteQueueScheduler();
  const pending = [1, 2, 3, 4].map((id) => reference(id, 0));
  pending.forEach((entry) => scheduler.add(entry));
  expect(scheduler.selectAdditionalBatchRequests(0, 1, 8, 20, 40, 3))
    .toEqual({ requests: pending.slice(1, 3), blockedByLimit: true });
  for (const limits of [
    [3, 100, 100, 10], [100, 9, 100, 10],
    [100, 100, 19, 10], [100, 100, 100, 0],
  ]) {
    expect(scheduler.selectAdditionalBatchRequests(
      0, 1, limits[0]!, limits[1]!, limits[2]!, limits[3]!,
    )).toEqual({ requests: [], blockedByLimit: true });
  }
  expect(scheduler.selectAdditionalBatchRequests(0, 1, 12, 30, 60, 3))
    .toEqual({ requests: pending.slice(1), blockedByLimit: false });
  expect(scheduler.selectAdditionalBatchRequests(9, 0, 0, 0, 0, 0))
    .toEqual({ requests: [], blockedByLimit: false });
});

test('rebuilds and compacts shard queues after removals', () => {
  const scheduler = new RemoteWriteQueueScheduler();
  const pending = Array.from({ length: 600 }, (_, id) => reference(id, 1));
  const other = reference(900, 2);
  scheduler.replaceAll([undefined, ...pending, other]);
  scheduler.remove(pending[2]!, [
    ...pending.slice(0, 2), ...pending.slice(3), other,
  ]);
  for (const entry of pending.filter((item) => item.id !== '2')) {
    scheduler.remove(entry, []);
  }
  expect(scheduler.takeReady()?.id).toBe('900');
  scheduler.remove(other, []);
  scheduler.release(2);
  expect(scheduler.takeReady()).toBeUndefined();
  scheduler.replaceAll([reference(901, 3), reference(902, 2)]);
  expect(scheduler.takeReady()?.id).toBe('901');
  scheduler.release(3);
  expect(scheduler.takeReady()?.id).toBe('901');
});

test('keeps shard order through interleaved acknowledgements and rebuilds', () => {
  const scheduler = new RemoteWriteQueueScheduler();
  const pending: PendingRequest[] = [];
  const active = new Set<number>();
  let seed = 17;
  let nextId = 0;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed % limit;
  };
  const ready = () => {
    const heads = new Map<number, PendingRequest>();
    for (const entry of pending) {
      const shard = entry.shard ?? 0;
      if (!heads.has(shard)) {heads.set(shard, entry);}
    }
    return [...heads.values()].filter((entry) => !active.has(entry.shard ?? 0))
      .sort((left, right) => left.journalOffset - right.journalOffset
        || (left.shard ?? 0) - (right.shard ?? 0));
  };
  for (let step = 0; step < 5_000; step += 1) {
    const operation = random(6);
    if (operation <= 1 && pending.length < 100) {
      const entry = reference(nextId++, random(13));
      pending.push(entry);
      scheduler.add(entry);
    } else if (operation === 2) {
      const expected = ready()[0];
      expect(scheduler.takeReady()).toBe(expected);
      if (expected) {active.add(expected.shard ?? 0);}
    } else if (operation === 3 && pending.length > 0) {
      const [removed] = pending.splice(random(pending.length), 1);
      scheduler.remove(removed!, pending);
    } else if (operation === 4 && active.size > 0) {
      const shard = [...active][random(active.size)]!;
      active.delete(shard);
      scheduler.release(shard);
    } else if (operation === 5) {
      scheduler.replaceAll([undefined, ...pending]);
    }
    expect(scheduler.readyShardCount).toBe(ready().length);
    expect(scheduler.activeShardCount).toBe(active.size);
  }
});
