import { expect, test, vi } from 'vitest';
import { Response } from 'undici';
import { readBody } from '../src/remote/read-manager-utils.js';

function response(chunks: readonly Uint8Array[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {controller.enqueue(chunk);}
      controller.close();
    },
  });
  return new Response(stream);
}

test('releases chunk reservations while retaining the assembled body', async () => {
  const active = new Set<number>();
  const reserve = vi.fn((_size: number) => {
    const token = active.size;
    active.add(token);
    return () => {active.delete(token);};
  });
  const result = await readBody(response([
    Buffer.alloc(700, 1), Buffer.alloc(800, 2),
  ]), 2_000, reserve);
  expect(reserve.mock.calls.map(([size]) => size))
    .toEqual([1_024, 1_024, 1_500]);
  expect(result.body).toEqual(Buffer.concat([
    Buffer.alloc(700, 1), Buffer.alloc(800, 2),
  ]));
  expect(active.size).toBe(1);
  result.release();
  expect(active.size).toBe(0);
});

test('releases input leases on success and on size or reservation failure', async () => {
  const reserve = vi.fn();
  const release = vi.fn();
  const lease = () => ({ reserve, release });
  const releaseBody = vi.fn();
  const result = await readBody(response([
    Buffer.alloc(3), Buffer.alloc(5),
  ]), 10, () => releaseBody, lease);
  expect(reserve.mock.calls).toEqual([[3], [5]]);
  expect(release).toHaveBeenCalledOnce();
  expect(releaseBody).not.toHaveBeenCalled();
  result.release();
  expect(releaseBody).toHaveBeenCalledOnce();

  reserve.mockClear();
  release.mockClear();
  await expect(readBody(response([
    Buffer.alloc(3), Buffer.alloc(8),
  ]), 10, undefined, lease)).rejects.toThrow('exceeds 10 bytes');
  expect(reserve.mock.calls).toEqual([[3]]);
  expect(release).toHaveBeenCalledOnce();

  const failure = new Error('body reservation failed');
  release.mockClear();
  await expect(readBody(response([Buffer.alloc(3)]), 10, () => {
    throw failure;
  }, lease)).rejects.toBe(failure);
  expect(release).toHaveBeenCalledOnce();
});

test('accepts responses without a body', async () => {
  const result = await readBody(new Response(null), 10);
  expect(result.body).toHaveLength(0);
  result.release();
});
