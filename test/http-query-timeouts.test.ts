import { afterEach, expect, test, vi } from 'vitest';
import type { PromQLQueryEngine } from '../src/promql/engine.js';
import { PromQLQueryTimeoutError } from '../src/promql/engine.js';
import {
  requestQueryContext, withRequestQueryTimeout,
} from '../src/server/http-query-context.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function engine(timeoutMs: number): PromQLQueryEngine {
  return {
    getQueryDurationLimit: () => timeoutMs,
    getQueryDurationReason: () => 'max_duration',
  } as unknown as PromQLQueryEngine;
}

test('propagates request cancellation with and without a reason', async () => {
  const request = new AbortController();
  const context = requestQueryContext(request.signal);
  expect(() => context.checkTimeout()).not.toThrow();
  const reason = new Error('request closed');
  request.abort(reason);
  expect(() => context.checkTimeout()).toThrow(reason);

  const noReason = new AbortController();
  noReason.abort(null);
  expect(() => requestQueryContext(noReason.signal).checkTimeout())
    .toThrow('HTTP request was cancelled');
  const operation = vi.fn(async () => 1);
  const result = withRequestQueryTimeout(
    engine(1_000), request.signal, operation,
  );
  await expect(result)
    .rejects.toBe(reason);
  expect(operation).not.toHaveBeenCalled();
});

test('times out pending work and clears its timer', async () => {
  vi.useFakeTimers();
  const request = new AbortController();
  const pending = Promise.withResolvers<number>();
  const result = withRequestQueryTimeout(
    engine(50), request.signal, async (ctx) => {
      expect(ctx.signal?.aborted).toBe(false);
      return pending.promise;
    },
  );
  const rejected = expect(result).rejects.toMatchObject({
    name: 'PromQLQueryTimeoutError', timeoutMs: 50, reason: 'max_duration',
  });
  await vi.advanceTimersByTimeAsync(50);
  pending.resolve(1);
  await rejected;
  expect(vi.getTimerCount()).toBe(0);
});

test('propagates cancellation during work and cleans up after failures',
  async () => {
    vi.useFakeTimers();
    const request = new AbortController();
    const pending = Promise.withResolvers<void>();
    const reason = new Error('client disconnected');
    const result = withRequestQueryTimeout(engine(1_000), request.signal,
      async (context) => {
        await pending.promise;
        context.checkTimeout();
      });
    const rejected = expect(result).rejects.toBe(reason);
    request.abort(reason);
    pending.resolve();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);

    const other = new AbortController();
    const failure = new Error('operation failed');
    const failed = withRequestQueryTimeout(
      engine(1_000), other.signal, async () => {throw failure;},
    );
    await expect(failed).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

test('rejects immediately when the duration is exhausted', async () => {
  const operation = vi.fn(async () => 1);
  await expect(withRequestQueryTimeout(engine(0), new AbortController().signal,
    operation)).rejects.toBeInstanceOf(PromQLQueryTimeoutError);
  expect(operation).not.toHaveBeenCalled();
});

test('detects an expired deadline before the timer can run', async () => {
  const clock = vi.spyOn(performance, 'now');
  clock.mockReturnValueOnce(0).mockReturnValueOnce(0)
    .mockReturnValueOnce(0).mockReturnValue(100);
  let signal: AbortSignal | undefined;
  const result = withRequestQueryTimeout(
    engine(50), new AbortController().signal, async (context) => {
      signal = context.signal;
      return 1;
    },
  );
  await expect(result).rejects.toMatchObject({
    name: 'PromQLQueryTimeoutError', timeoutMs: 50,
  });
  expect(signal?.aborted).toBe(true);
});
