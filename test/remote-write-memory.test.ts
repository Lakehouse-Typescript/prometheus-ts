import { expect, test } from 'vitest';
import { RemoteWriteTransientMemory } from
  '../src/remote/write-manager-transient-memory.js';
import { waitForRemoteWriteQueueChange } from
  '../src/remote/write-manager-wait.js';

test('reserves memory in order and releases each reservation once', async () => {
  const memory = new RemoteWriteTransientMemory(() => 10);
  const signal = new AbortController().signal;
  const release = await memory.acquire(8, signal);
  const order: string[] = [];
  const first = memory.acquire(5, signal).then((done) => {
    order.push('first');
    return done;
  });
  const second = memory.acquire(2, signal).then((done) => {
    order.push('second');
    return done;
  });
  await Promise.resolve();
  expect(order).toEqual([]);
  release();
  release();
  const [releaseFirst, releaseSecond] = await Promise.all([first, second]);
  expect(order).toEqual(['first', 'second']);
  releaseFirst();
  releaseSecond();
});

test('allows an oversized request alone and cancels queued reservations',
  async () => {
    const memory = new RemoteWriteTransientMemory(() => 10);
    const active = new AbortController();
    const cancelled = new AbortController();
    const release = await memory.acquire(20, active.signal);
    const pending = memory.acquire(5, cancelled.signal);
    const next = memory.acquire(2, active.signal);
    cancelled.abort();
    (await pending)();
    release();
    (await next)();
    (await memory.acquire(1, cancelled.signal))();
  });

test('wakes queue waiters on notification and cancellation', async () => {
  const workers = new Set<() => void>();
  const controller = new AbortController();
  await waitForRemoteWriteQueueChange(workers, 0, controller.signal);
  const notified = waitForRemoteWriteQueueChange(
    workers, 60_000, controller.signal,
  );
  expect(workers.size).toBe(1);
  for (const wake of workers) {wake();}
  await notified;
  const cancelled = waitForRemoteWriteQueueChange(
    workers, 60_000, controller.signal,
  );
  controller.abort();
  await cancelled;
  await waitForRemoteWriteQueueChange(workers, 60_000, controller.signal);
  expect(workers.size).toBe(0);
});
