import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from 'vitest';
import { handleRemoteWrite } from '../src/server/http-remote-handlers.js';
import {
  RemoteWriteDecodeBudget, remoteWriteDecodeBudget,
} from '../src/server/remote-write-budget.js';
import type { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('bounds concurrent remote write decoding and releases reservations', () => {
  const budget = new RemoteWriteDecodeBudget(10);
  const first = budget.reserve(6)!;
  expect(budget.reserve(5)).toBeUndefined();
  const second = budget.reserve(4)!;
  first();
  first();
  expect(budget.reserve(6)).toBeDefined();
  expect(budget.reserve(1)).toBeUndefined();
  second();
  expect(() => budget.reserve(-1)).toThrow(RangeError);
});

test('returns a retryable response when remote write capacity is full',
  async () => {
    const release = remoteWriteDecodeBudget.reserve(256 * 1024 * 1024)!;
    const server = createServer((request, response) => {
      void handleRemoteWrite(request, response, {} as TimeSeriesDatabase, true,
        false);
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {throw new Error('No port');}
      const response = await fetch(`http://127.0.0.1:${address.port}/write`, {
        method: 'POST',
        headers: {
          'content-encoding': 'snappy',
          'content-type':
            'application/x-protobuf; proto=prometheus.WriteRequest',
        },
        body: Buffer.from([1, 0, 0]),
      });
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      await response.text();
    } finally {
      release();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
