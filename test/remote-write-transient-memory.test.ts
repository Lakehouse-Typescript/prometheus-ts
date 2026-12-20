import { expect, test } from 'vitest';
import {
  RemoteWriteTransientMemory,
} from '../src/remote/write-manager-transient-memory.js';

test('cancelling a queued reservation lets the next request proceed in order', async () => {
  const memory = new RemoteWriteTransientMemory(() => 10);
  const first = new AbortController();
  const cancelled = new AbortController();
  const next = new AbortController();
  const oversized = new AbortController();
  const last = new AbortController();
  const releaseFirst = await memory.acquire(7, first.signal);
  const cancelledReservation = memory.acquire(8, cancelled.signal);
  let nextGranted = false;
  const nextReservation = memory.acquire(2, next.signal).then((release) => {
    nextGranted = true;
    return release;
  });
  await Promise.resolve();
  expect(nextGranted).toBe(false);

  cancelled.abort();
  const releaseCancelled = await cancelledReservation;
  const releaseNext = await nextReservation;
  releaseCancelled();
  const oversizedReservation = memory.acquire(12, oversized.signal);
  let lastGranted = false;
  const lastReservation = memory.acquire(1, last.signal).then((release) => {
    lastGranted = true;
    return release;
  });
  releaseFirst();
  releaseFirst();
  await Promise.resolve();
  expect(lastGranted).toBe(false);
  releaseNext();
  const releaseOversized = await oversizedReservation;
  expect(lastGranted).toBe(false);
  releaseOversized();
  const releaseLast = await lastReservation;
  releaseLast();
});

test('already cancelled reservations and released signals do not retain memory', async () => {
  const memory = new RemoteWriteTransientMemory(() => 5);
  const cancelled = new AbortController();
  cancelled.abort();
  const releaseCancelled = await memory.acquire(5, cancelled.signal);
  const active = new AbortController();
  const releaseActive = await memory.acquire(5, active.signal);
  active.abort();
  releaseCancelled();
  const pending = memory.acquire(5, new AbortController().signal);
  releaseActive();
  const releasePending = await pending;
  releasePending();
});
