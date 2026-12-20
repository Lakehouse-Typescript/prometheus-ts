import { expect, test, vi } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { handleFederationRoute } from
  '../src/server/http-core-federation-route.js';
import type { HttpCoreRequest } from '../src/server/http-core-types.js';

test('selects federation samples and yields while collecting exemplars',
  async () => {
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests' },
      { name: 'instance', value: 'api' },
    ]);
    const timestamp = Date.now();
    const sample = createSample({ labels, timestamp, value: 3 });
    const exemplars = Array.from({ length: 4_096 }, (_, index) =>
      createExemplar({ seriesLabels: labels,
        labels: [{ name: 'trace_id', value: String(index) }],
        timestamp: timestamp - index, value: 1 }));
    const selectExemplarsAsync = vi.fn(async () => exemplars);
    const run = (
      streaming: boolean, signal: AbortSignal, end: (body: Buffer) => void,
    ) => handleFederationRoute({
      options: {
        queryEngine: {
          enableUnquotedUTF8Names: false,
          lookbackDeltaMs: 300_000,
        },
        config: { externalLabels: {} },
        database: {
          prepareQuery: async () => streaming
            ? { async *iterateInstant() {yield sample;} }
            : { selectInstant: () => [sample] },
          selectExemplarsAsync,
        },
      },
      request: { method: 'GET', headers: {} },
      response: { writeHead: () => undefined, end },
      url: new URL('/federate?match%5B%5D=requests', 'http://localhost'),
      requestSignal: signal,
    } as unknown as HttpCoreRequest);

    for (const streaming of [false, true]) {
      const end = vi.fn();
      await expect(run(streaming, new AbortController().signal, end))
        .resolves.toBe(true);
      expect(end.mock.calls[0]?.[0].toString()).toContain('requests');
      const controller = new AbortController();
      const reason = new Error('federation cancelled');
      setImmediate(() => controller.abort(reason));
      await expect(run(streaming, controller.signal, end)).rejects.toBe(reason);
      expect(end).toHaveBeenCalledOnce();
    }
    expect(selectExemplarsAsync).toHaveBeenCalledTimes(4);
  });
