import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
const sample = (timestamp: number) => createSample({
  labels, timestamp, value: timestamp,
});

test('allows a listener to await another append', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-listener-'));
  const db = await TimeSeriesDatabase.open({ directory });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let nested: Promise<void> | undefined;
  db.onAppend(async ({ samples }) => {
    if (samples[0]?.timestamp !== 1) {return;}
    nested = db.append([sample(2)]);
    entered.resolve();
    await Promise.race([nested, release.promise]);
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const outer = db.append([sample(1)]);
    await entered.promise;
    const completed = await Promise.race([
      outer.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 1_000);
      }),
    ]);
    release.resolve();
    await outer;
    await nested;
    expect(completed).toBe(true);
    expect(db.selectRange([], { start: 1, end: 2 })[0]?.samples)
      .toEqual([sample(1), sample(2)]);
  } finally {
    clearTimeout(timer);
    release.resolve();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('waits for listeners during close while allowing later writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-append-close-'));
  const db = await TimeSeriesDatabase.open({ directory });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  db.onAppend(async ({ samples }) => {
    if (samples[0]?.timestamp === 1) {
      entered.resolve();
      await release.promise;
    }
  });
  try {
    const first = db.append([sample(1)]);
    await entered.promise;
    await db.append([sample(2)]);
    let closed = false;
    const closing = db.close().then(() => {closed = true;});
    let secondClosed = false;
    const secondClosing = db.close().then(() => {secondClosed = true;});
    await yieldToEventLoop();
    expect(closed).toBe(false);
    expect(secondClosed).toBe(false);
    release.resolve();
    await first;
    await closing;
    await secondClosing;
    expect(closed).toBe(true);
    expect(secondClosed).toBe(true);
  } finally {
    release.resolve();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([false, true])('allows listener close, already closing: %s',
  async (alreadyClosing) => {
    const directory = await mkdtemp(
      join(tmpdir(), 'prometheus-listener-close-'),
    );
    const db = await TimeSeriesDatabase.open({ directory });
    const entered = Promise.withResolvers<void>();
    const start = Promise.withResolvers<void>();
    const escape = Promise.withResolvers<void>();
    let timer: NodeJS.Timeout | undefined;
    db.onAppend(async () => {
      entered.resolve();
      await start.promise;
      await Promise.race([db.close(), escape.promise]);
    });
    try {
      const append = db.append([sample(1)]);
      await entered.promise;
      const closing = alreadyClosing ? db.close() : undefined;
      start.resolve();
      const completed = await Promise.race([
        append.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 5_000);
        }),
      ]);
      escape.resolve();
      await append;
      await closing;
      expect(completed).toBe(true);
    } finally {
      clearTimeout(timer);
      start.resolve();
      escape.resolve();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

test('close waits for remaining listeners after one fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-listener-error-'));
  const db = await TimeSeriesDatabase.open({ directory });
  const release = Promise.withResolvers<void>();
  const failure = new Error('listener failed');
  db.onAppend(async () => {throw failure;});
  db.onAppend(() => release.promise);
  try {
    await expect(db.append([sample(1)])).resolves.toBeUndefined();
    let closed = false;
    const closing = db.close().then(() => {closed = true;});
    await yieldToEventLoop();
    expect(closed).toBe(false);
    release.resolve();
    await closing;
    expect(closed).toBe(true);
  } finally {
    release.resolve();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
