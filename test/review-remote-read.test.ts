import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import {
  RemoteReadManager,
} from '../src/remote/read-manager-implementation.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { HttpClient } from '../src/util/http-client.js';

test('returns local query data with a warning when remote read fails',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-read-warning-'));
    const database = await TimeSeriesDatabase.open({ directory });
    const manager = new RemoteReadManager(database, [{
      url: 'http://remote.invalid/read', timeoutMs: 1_000,
      requiredMatchers: {}, readRecent: true, filterExternalLabels: false,
      headers: {},
    }]);
    const request = vi.spyOn(HttpClient.prototype, 'request')
      .mockResolvedValue(new Response('maintenance', { status: 503 }) as never);
    try {
      const labels = normalizeLabels([
        { name: '__name__', value: 'local_metric' },
      ]);
      await database.append([createSample({
        labels, timestamp: 1_000, value: 7,
      })]);
      const warnings: string[] = [];
      const engine = new PromQLQueryEngine(manager);
      const result = await engine.evaluateAsync('local_metric', 1_000, {
        onAnnotation: ({ level, message }) => {
          if (level === 'warning') {warnings.push(message);}
        },
      });
      expect(result).toMatchObject({
        kind: 'vector', samples: [{ value: 7 }],
      });
      expect(warnings).toHaveLength(1);
      expect(manager.getMetrics()).toMatchObject({ queries: 1, errors: 1 });
    } finally {
      request.mockRestore();
      await manager.stop();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
