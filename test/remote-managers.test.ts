import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  appendFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type {
  RemoteReadConfig,
  RemoteWriteConfig,
} from '../src/config/index.js';
import { createExemplar } from '../src/model/exemplar.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample } from '../src/model/sample.js';
import { normalizeLabels } from '../src/model/labels.js';
import {
  decodeRemoteReadRequest,
  encodeRemoteReadSamplesBody,
  RemoteReadManager,
  RemoteWriteManager,
  RemoteWriteQueue,
} from '../src/remote/index.js';
import { encodeV2 } from '../src/remote/write-encode-protobuf.js';
import { decodeRemoteWriteV2 } from '../src/remote/write-v2.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';
import { HttpClient } from '../src/util/http-client.js';

const directories: string[] = [];
const servers: Server[] = [];

function journalBody(): string {
  const sample = createSample({
    labels: [{ name: '__name__', value: 'up' }],
    timestamp: 50,
    value: 1,
  });
  const append = { samples: [sample], exemplars: [], metadata: [] };
  return encodeV2(append, false, false, new Map(), new Map()).body.toString(
    'base64',
  );
}

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function directory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  directories.push(path);
  return path;
}

async function listen(
  handler: Parameters<typeof createServer>[0],
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP server address');
  }
  return `http://127.0.0.1:${address.port}`;
}

async function bodyOf(
  request: AsyncIterable<Buffer | string>,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(predicate()).toBe(true);
}

function writeConfig(
  url: string,
  overrides: Partial<RemoteWriteConfig> = {},
): RemoteWriteConfig {
  return {
    url,
    timeoutMs: 1_000,
    protobufMessage: 'io.prometheus.write.v2.Request',
    mode: 'none',
    sendExemplars: true,
    sendNativeHistograms: true,
    sendMetadata: true,
    headers: {},
    writeRelabelConfigs: [],
    queueConfig: {
      capacity: 100,
      maxSamplesPerSend: 100,
      minBackoffMs: 1,
      maxBackoffMs: 10,
    },
    ...overrides,
  };
}

function readConfig(
  url: string,
  overrides: Partial<RemoteReadConfig> = {},
): RemoteReadConfig {
  return {
    url,
    timeoutMs: 1_000,
    requiredMatchers: {},
    readRecent: true,
    filterExternalLabels: false,
    headers: {},
    ...overrides,
  };
}

const labels = normalizeLabels([
  { name: '__name__', value: 'requests_total' },
  { name: 'job', value: 'api' },
]);

describe('remote read manager', () => {
  test('releases decoded sample reservations in both accounting modes',
    async () => {
      const remote = await TimeSeriesDatabase.open({
        directory: await directory('prometheus-ts-accounting-remote-'),
      });
      const local = await TimeSeriesDatabase.open({
        directory: await directory('prometheus-ts-accounting-local-'),
      });
      const timestamp = Date.now();
      await remote.append([1, 2].map((offset) => createSample({
        labels, timestamp: timestamp + offset, value: offset,
      })));
      const url = await listen(async (request, response) => {
        const decoded = decodeRemoteReadRequest(await bodyOf(request));
        response.setHeader('content-type', 'application/x-protobuf');
        response.end(encodeRemoteReadSamplesBody(remote, decoded.queries, {}));
      });
      const manager = new RemoteReadManager(local, [readConfig(url)]);
      const selector = {
        start: timestamp, end: timestamp + 3, matchers: [],
      };
      try {
        const leases: Array<{
          reserve: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>;
        }> = [];
        const releases: Array<ReturnType<typeof vi.fn>> = [];
        const reserveBytes = vi.fn((_size: number) => {
          const release = vi.fn();
          releases.push(release);
          return release;
        });
        const context = {
          checkTimeout: () => undefined,
          reservePreparedQueryBytes: reserveBytes,
        };
        const snapshot = await manager.prepareQuery([selector], context);
        expect(snapshot.selectRange([], selector)[0]?.samples).toHaveLength(2);
        expect(reserveBytes.mock.calls.filter(([size]) => size === 1_024))
          .toHaveLength(3);
        for (const release of releases) {
          expect(release).toHaveBeenCalledOnce();
        }

        const leased = await manager.prepareQuery([selector], {
          ...context,
          createPreparedQueryByteLease: () => {
            const lease = { reserve: vi.fn(), release: vi.fn() };
            leases.push(lease);
            return lease;
          },
        });
        expect(leased.selectRange([], selector)[0]?.samples).toHaveLength(2);
        expect(leases).toHaveLength(2);
        expect(leases[1]?.reserve.mock.calls).toEqual([[1_024], [1_024]]);
        for (const lease of leases) {
          expect(lease.release).toHaveBeenCalledOnce();
        }
        for (const release of releases) {
          expect(release).toHaveBeenCalledOnce();
        }
      } finally {
        await manager.stop();
        await local.close();
        await remote.close();
      }
    });

  test('prepares remote queries, filters external labels, merges data, reloads and reports failures', async () => {
    const now = Date.now();
    const remoteDbPath = await directory('prometheus-ts-remote-source-');
    const localDbPath = await directory('prometheus-ts-remote-local-');
    const remoteDb = await TimeSeriesDatabase.open({ directory: remoteDbPath });
    await remoteDb.append([
      createSample({
        labels: normalizeLabels([
          ...labels,
          { name: 'cluster', value: 'west' },
        ]),
        timestamp: now,
        value: 8,
      }),
    ]);
    const url = await listen(async (request, response) => {
      const requestBytes = await bodyOf(request);
      if (request.url === '/error') {
        response.writeHead(503).end('maintenance');
        return;
      }
      const decoded = decodeRemoteReadRequest(requestBytes);
      expect(decoded.queries[0]?.matchers).toContainEqual({
        name: 'cluster',
        operator: '=',
        value: 'west',
      });
      expect(request.headers['x-query-source']).toBe('test-suite');
      response.setHeader('content-type', 'application/x-protobuf');
      response
        .writeHead(200)
        .end(encodeRemoteReadSamplesBody(remoteDb, decoded.queries, {}));
    });
    const localDb = await TimeSeriesDatabase.open({ directory: localDbPath });
    const manager = new RemoteReadManager(
      localDb,
      [
        readConfig(`${url}/read`, {
          name: 'primary',
          requiredMatchers: { job: 'api' },
          filterExternalLabels: true,
          headers: { 'x-query-source': 'test-suite' },
        }),
      ],
      { cluster: 'west' },
    );
    const context = { checkTimeout: () => undefined };
    const selector = {
      start: now - 1,
      end: now + 1,
      matchers: [{ name: 'job', operator: '=', value: 'api' }],
    } as const;
    const snapshot = await manager.prepareQuery([selector], context);
    const series = snapshot.selectRange(selector.matchers, {
      start: selector.start,
      end: selector.end,
    });
    expect(series).toHaveLength(1);
    expect(series[0]?.labels).toEqual(labels);
    expect(series[0]?.samples[0]?.value).toBe(8);
    const selectionCallbacks: string[] = [];
    expect(
      snapshot.selectInstant(selector.matchers, now, 1, {
        checkTimeout: () => undefined,
        onSeriesRead: (selectedLabels) =>
          selectionCallbacks.push(`series:${selectedLabels.length}`),
        onSampleRead: (sample) =>
          selectionCallbacks.push(`sample:${sample.value}`),
      }),
    ).toMatchObject([{ timestamp: now, value: 8 }]);
    expect(selectionCallbacks).toEqual(['series:2', 'sample:8']);
    expect(
      snapshot.selectSeries(selector.matchers, {
        start: selector.start,
        end: selector.end,
      }),
    ).toHaveLength(1);
    expect(snapshot.labelNames(selector.matchers)).toEqual(['__name__', 'job']);
    expect(snapshot.labelValues('job', selector.matchers)).toEqual(['api']);
    expect(snapshot.labelValues('job')).toEqual(['api']);
    expect(snapshot.estimateQueryCost?.([selector], context)).toMatchObject({
      seriesTouched: 1,
      samplesRead: 1,
    });
    expect(
      snapshot.estimateQueryCost?.(
        [
          {
            ...selector,
            estimatedEvaluations: 3,
            instantSamplesPerEvaluation: 2,
          },
        ],
        context,
      ),
    ).toMatchObject({ seriesTouched: 1, samplesRead: 6 });
    expect(manager.getMetrics()).toMatchObject({
      endpoints: 1,
      queries: 1,
      errors: 0,
      series: 1,
      samples: 1,
    });
    expect(
      manager.selectSeries([{ name: 'job', operator: '=', value: 'local' }]),
    ).toEqual([]);

    await manager.reload([readConfig(`${url}/error`)], {});
    await expect(manager.prepareQuery([selector], context)).rejects.toThrow(
      'HTTP 503: maintenance',
    );
    expect(manager.getMetrics()).toMatchObject({
      endpoints: 1,
      errors: 1,
      queries: 2,
    });
    await manager.stop();
    await localDb.close();
    await remoteDb.close();
  });

  test('clips historical reads and preserves local samples when timestamps overlap', async () => {
    const now = Date.now();
    const remoteDbPath = await directory(
      'prometheus-ts-remote-clipped-source-',
    );
    const localDbPath = await directory('prometheus-ts-remote-clipped-local-');
    const remoteDb = await TimeSeriesDatabase.open({ directory: remoteDbPath });
    const localDb = await TimeSeriesDatabase.open({ directory: localDbPath });
    await remoteDb.append([
      createSample({
        labels: normalizeLabels([
          ...labels,
          { name: 'cluster', value: 'west' },
        ]),
        timestamp: now,
        value: 8,
      }),
    ]);
    await localDb.append([createSample({ labels, timestamp: now, value: 7 })]);
    const requestedRanges: Array<{ start: number; end: number }> = [];
    const url = await listen(async (request, response) => {
      const decoded = decodeRemoteReadRequest(await bodyOf(request));
      const query = decoded.queries[0];
      if (!query) {
        throw new Error('Expected one remote selector');
      }
      requestedRanges.push({ start: query.start, end: query.end });
      response.setHeader('content-type', 'application/x-protobuf');
      response
        .writeHead(200)
        .end(encodeRemoteReadSamplesBody(remoteDb, decoded.queries, {}));
    });
    const manager = new RemoteReadManager(
      localDb,
      [readConfig(url, { readRecent: false, filterExternalLabels: true })],
      {
        cluster: 'west',
      },
    );
    const context = { checkTimeout: () => undefined };
    const matchers = [{ name: 'job', operator: '=', value: 'api' }] as const;
    const historical = await manager.prepareQuery(
      [{ start: now - 1_000, end: now + 1_000, matchers }],
      context,
    );
    expect(
      historical.selectRange(matchers, {
        start: now - 1_000,
        end: now + 1_000,
      })[0]?.samples,
    ).toMatchObject([{ timestamp: now, value: 7 }]);
    expect(requestedRanges).toEqual([{ start: now - 1_000, end: now }]);

    await manager.prepareQuery(
      [{ start: now, end: now + 1_000, matchers }],
      context,
    );
    expect(requestedRanges).toHaveLength(1);
    await manager.stop();
    await localDb.close();
    await remoteDb.close();
  });

  test('filters eligible selectors and covers merged snapshot query boundaries', async () => {
    const now = Date.now();
    const remotePath = await directory('prometheus-ts-remote-snapshot-source-');
    const localPath = await directory('prometheus-ts-remote-snapshot-local-');
    const remoteDb = await TimeSeriesDatabase.open({ directory: remotePath });
    const localDb = await TimeSeriesDatabase.open({ directory: localPath });
    const errorsLabels = normalizeLabels([
      { name: '__name__', value: 'errors_total' },
      { name: 'job', value: 'api' },
      { name: 'cluster', value: 'west' },
    ]);
    const staleLabels = normalizeLabels([
      { name: '__name__', value: 'stale_total' },
      { name: 'job', value: 'api' },
      { name: 'cluster', value: 'west' },
    ]);
    await remoteDb.append([
      createSample({
        labels: normalizeLabels([
          ...labels,
          { name: 'cluster', value: 'west' },
        ]),
        timestamp: now - 1,
        value: 6,
      }),
      createSample({
        labels: normalizeLabels([
          ...labels,
          { name: 'cluster', value: 'west' },
        ]),
        timestamp: now,
        value: 8,
      }),
      createSample({ labels: errorsLabels, timestamp: now, value: 2 }),
      createSample({
        labels: staleLabels,
        timestamp: now,
        value: Number.NaN,
        stale: true,
      }),
    ]);
    let requests = 0;
    const url = await listen(async (request, response) => {
      requests += 1;
      const decoded = decodeRemoteReadRequest(await bodyOf(request));
      expect(decoded.queries[0]?.matchers).toContainEqual({
        name: 'cluster',
        operator: '=',
        value: 'west',
      });
      response.setHeader('content-type', 'application/x-protobuf');
      response
        .writeHead(200)
        .end(encodeRemoteReadSamplesBody(remoteDb, decoded.queries, {}));
    });
    const manager = new RemoteReadManager(
      localDb,
      [
        readConfig(url, {
          requiredMatchers: { job: 'api' },
          filterExternalLabels: true,
        }),
      ],
      { cluster: 'west' },
    );
    const context = { checkTimeout: () => undefined };
    const selector = {
      start: now - 1,
      end: now,
      matchers: [{ name: 'job', operator: '=', value: 'api' }],
    } as const;
    const snapshot = await manager.prepareQuery([selector], context);
    const signal = new AbortController().signal;
    const range = snapshot.selectRange(
      selector.matchers,
      { start: selector.start, end: selector.end },
      {
        checkTimeout: () => undefined,
        signal,
      },
    );
    expect(range).toHaveLength(2);
    expect(
      range.flatMap(({ samples }) => samples.map(({ value }) => value)).sort(),
    ).toEqual([2, 6, 8]);
    expect(snapshot.selectInstant(selector.matchers, now, 1)).toHaveLength(2);
    expect(snapshot.selectSeries(selector.matchers)).toHaveLength(3);
    expect(snapshot.labelValues('missing', selector.matchers)).toEqual([]);
    expect(
      snapshot.estimateQueryCost?.(
        [
          {
            ...selector,
            estimatedEvaluations: 2,
            instantSamplesPerEvaluation: 1,
          },
        ],
        context,
      ),
    ).toMatchObject({ seriesTouched: 2, samplesRead: 4 });
    expect(() =>
      snapshot.selectInstant(selector.matchers, Number.NaN, 1),
    ).toThrow('Query timestamp must be safe integer');
    expect(() =>
      snapshot.selectInstant(selector.matchers, now, Number.POSITIVE_INFINITY),
    ).toThrow('lookbackMs');
    expect(() => snapshot.selectInstant(selector.matchers, now, -1)).toThrow(
      'lookbackMs',
    );

    const withExternalMatcher = {
      ...selector,
      matchers: [
        ...selector.matchers,
        { name: 'cluster', operator: '=', value: 'west' },
      ],
    } as const;
    await manager.prepareQuery([withExternalMatcher], context);
    const beforeIneligible = requests;
    const ineligible = {
      ...selector,
      matchers: [{ name: 'job', operator: '=', value: 'other' }],
    } as const;
    await manager.prepareQuery([ineligible], context);
    expect(requests).toBe(beforeIneligible);

    await manager.stop();
    await localDb.close();
    await remoteDb.close();
  });

  test('filters untrusted remote responses and drops samples outside the requested range', async () => {
    const now = Date.now();
    const remotePath = await directory('prometheus-ts-remote-filter-source-');
    const localPath = await directory('prometheus-ts-remote-filter-local-');
    const remoteDb = await TimeSeriesDatabase.open({ directory: remotePath });
    const localDb = await TimeSeriesDatabase.open({ directory: localPath });
    const mismatchedLabels = normalizeLabels([
      { name: '__name__', value: 'mismatch_total' },
      { name: 'job', value: 'other' },
    ]);
    const oldLabels = normalizeLabels([
      { name: '__name__', value: 'old_total' },
      { name: 'job', value: 'api' },
    ]);
    const currentLabels = normalizeLabels([
      { name: '__name__', value: 'current_total' },
      { name: 'job', value: 'api' },
    ]);
    await remoteDb.append([
      createSample({ labels: mismatchedLabels, timestamp: now, value: 1 }),
      createSample({ labels: oldLabels, timestamp: now - 10, value: 2 }),
      createSample({ labels: currentLabels, timestamp: now, value: 3 }),
    ]);
    const url = await listen(async (request, response) => {
      const decoded = decodeRemoteReadRequest(await bodyOf(request));
      const unfiltered = decoded.queries.map((query) => ({
        ...query,
        start: Number.MIN_SAFE_INTEGER,
        end: Number.MAX_SAFE_INTEGER,
        matchers: [],
      }));
      response.setHeader('content-type', 'application/x-protobuf');
      response
        .writeHead(200)
        .end(encodeRemoteReadSamplesBody(remoteDb, unfiltered, {}));
    });
    const localOnly = await new RemoteReadManager(localDb, [
      readConfig(url),
    ]).prepareQuery(
      [
        {
          start: now,
          end: now,
          matchers: [{ name: 'job', operator: '=', value: 'api' }],
        },
      ],
      { checkTimeout: () => undefined },
    );
    expect(
      localOnly.selectRange([{ name: 'job', operator: '=', value: 'api' }], {
        start: now,
        end: now,
      }),
    ).toMatchObject([
      {
        labels: expect.arrayContaining([
          { name: '__name__', value: 'current_total' },
        ]),
      },
    ]);
    await remoteDb.close();
    await localDb.close();
  });

  test('handles empty and sparse response streams and rejected body cancellation', async () => {
    const localPath = await directory('prometheus-ts-remote-stream-local-');
    const localDb = await TimeSeriesDatabase.open({ directory: localPath });
    const selector = {
      start: 0,
      end: 10,
      matchers: [{ name: '__name__', operator: '=', value: 'requests_total' }],
    } as const;
    const request = vi.spyOn(HttpClient.prototype, 'request');
    const managers: RemoteReadManager[] = [];
    try {
      const noBody = new RemoteReadManager(localDb, [
        readConfig('http://remote.invalid/no-body'),
      ]);
      managers.push(noBody);
      request.mockResolvedValueOnce(
        new Response(null, {
          status: 204,
          headers: { 'content-type': 'application/x-protobuf' },
        }) as never,
      );
      await expect(
        noBody.prepareQuery([selector], { checkTimeout: () => undefined }),
      ).rejects.toThrow();

      const emptyChunkStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(undefined as unknown as Uint8Array);
          controller.close();
        },
      });
      const sparseBody = new RemoteReadManager(localDb, [
        readConfig('http://remote.invalid/empty-chunk'),
      ]);
      managers.push(sparseBody);
      request.mockResolvedValueOnce(
        new Response(emptyChunkStream, {
          headers: { 'content-type': 'application/x-protobuf' },
        }) as never,
      );
      await expect(
        sparseBody.prepareQuery([selector], { checkTimeout: () => undefined }),
      ).rejects.toThrow();

      const oversizedErrorStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(4 * 1024 + 1));
        },
        cancel() {
          return Promise.reject(new Error('body cancellation failed'));
        },
      });
      const rejectedCancel = new RemoteReadManager(localDb, [
        readConfig('http://remote.invalid/large-error'),
      ]);
      managers.push(rejectedCancel);
      request.mockResolvedValueOnce(
        new Response(oversizedErrorStream, { status: 503 }) as never,
      );
      await expect(
        rejectedCancel.prepareQuery([selector], {
          checkTimeout: () => undefined,
        }),
      ).rejects.toThrow('Remote read response exceeds 4096 bytes');
    } finally {
      request.mockRestore();
      await Promise.all(managers.map((manager) => manager.stop()));
      await localDb.close();
    }
  });

  test('cancels oversized remote read error bodies and updates endpoint metrics', async () => {
    const localPath = await directory(
      'prometheus-ts-remote-large-error-local-',
    );
    const localDb = await TimeSeriesDatabase.open({ directory: localPath });
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      response.writeHead(503).end('x'.repeat(4 * 1024 + 1));
    });
    const manager = new RemoteReadManager(localDb, [readConfig(url)]);
    await expect(
      manager.prepareQuery(
        [
          {
            start: 0,
            end: 10,
            matchers: [
              { name: '__name__', operator: '=', value: 'requests_total' },
            ],
          },
        ],
        { checkTimeout: () => undefined },
      ),
    ).rejects.toThrow('Remote read response exceeds 4096 bytes');
    expect(manager.getMetrics()).toMatchObject({
      endpoints: 1,
      queries: 1,
      errors: 1,
    });
    await manager.stop();
    await localDb.close();
  });

  test('delegates local storage queries and closes earlier clients when validation fails', async () => {
    const localPath = await directory('prometheus-ts-remote-local-only-');
    const localDb = await TimeSeriesDatabase.open({ directory: localPath });
    const now = Date.now();
    await localDb.append([createSample({ labels, timestamp: now, value: 3 })]);
    const manager = new RemoteReadManager(localDb);
    const context = { checkTimeout: () => undefined };
    expect(manager.estimateQueryCost([], context)).toEqual({
      seriesTouched: 0,
      samplesRead: 0,
    });
    expect(manager.selectInstant([], now, 1)).toMatchObject([
      { timestamp: now, value: 3 },
    ]);
    expect(manager.selectRange([], { start: now, end: now })).toMatchObject([
      { samples: [{ value: 3 }] },
    ]);
    expect(manager.labelNames()).toEqual(['__name__', 'job']);
    expect(manager.labelValues('job')).toEqual(['api']);
    await expect(manager.prepareQuery([], context)).resolves.toBe(manager);
    await manager.stop();

    const invalid = new RemoteReadManager(localDb, [
      readConfig('http://127.0.0.1:1/good'),
      readConfig('http://127.0.0.1:1/bad', {
        httpConfig: {
          tlsConfig: { caFile: '/definitely-missing-prometheus-ts-ca.pem' },
        } as RemoteReadConfig['httpConfig'],
      }),
    ]);
    await expect(invalid.prepare()).rejects.toThrow();
    expect(invalid.getMetrics().endpoints).toBe(0);
    await invalid.stop();

    const duplicate = new RemoteReadManager(localDb, [
      readConfig('http://remote.invalid/one', { name: 'duplicate' }),
      readConfig('http://remote.invalid/two', { name: 'duplicate' }),
    ]);
    await expect(duplicate.prepare()).rejects.toThrow(
      'identity "duplicate" must be unique',
    );
    await duplicate.stop();
    await localDb.close();
  });

  test('reports cancellation and request timeout failures distinctly', async () => {
    let requestStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    const url = await listen((request) => {
      requestStarted?.();
      request.on('close', () => undefined);
    });
    const localPath = await directory('prometheus-ts-remote-cancel-');
    const localDb = await TimeSeriesDatabase.open({ directory: localPath });
    const selector = {
      start: 0,
      end: 10,
      matchers: [{ name: '__name__', operator: '=', value: 'requests_total' }],
    } as const;
    const controller = new AbortController();
    const cancelled = new RemoteReadManager(localDb, [readConfig(url)]);
    const pending = cancelled.prepareQuery([selector], {
      checkTimeout: () => undefined,
      signal: controller.signal,
    });
    await started;
    controller.abort(new Error('caller stopped waiting'));
    await expect(pending).rejects.toThrow('caller stopped waiting');
    expect(cancelled.getMetrics()).toMatchObject({ queries: 1, errors: 1 });
    await cancelled.stop();

    const timeoutUrl = await listen(() => undefined);
    const timedOut = new RemoteReadManager(localDb, [
      readConfig(timeoutUrl, { timeoutMs: 15 }),
    ]);
    await expect(
      timedOut.prepareQuery([selector], { checkTimeout: () => undefined }),
    ).rejects.toThrow('timed out after 15ms');
    expect(timedOut.getMetrics()).toMatchObject({ queries: 1, errors: 1 });
    await timedOut.stop();
    await localDb.close();
  });
});

describe('remote write queue journal and delivery', () => {
  test('batches queued requests and retries the combined payload', async () => {
    const path = await directory('prometheus-ts-remote-batch-');
    const received: number[][] = [];
    const url = await listen(async (request, response) => {
      const decoded = decodeRemoteWriteV2(await bodyOf(request));
      received.push(decoded.samples.map((sample) => sample.timestamp));
      response.writeHead(received.length === 1 ? 503 : 202).end();
    });
    const config = writeConfig(url, {
      queueConfig: {
        capacity: 100, maxSamplesPerSend: 3, batchSendDeadlineMs: 20,
        minShards: 1, maxShards: 3, minBackoffMs: 1, maxBackoffMs: 10,
      },
    });
    const queue = new RemoteWriteQueue(config, {}, path);
    await queue.prepare();
    try {
      for (const timestamp of [1, 2, 3, 4]) {
        await queue.append({
          samples: [createSample({ labels, timestamp, value: timestamp })],
          exemplars: [], metadata: [],
        });
      }
      queue.start();
      await waitFor(() => queue.metrics().pendingRequests === 0);
      expect(received).toEqual([[1, 2, 3], [1, 2, 3], [4]]);
      expect(queue.metrics()).toMatchObject({
        sentSamples: 4, retriedRequests: 1,
      });
    } finally {
      await queue.stop();
    }
  });

  test('rejects corrupt complete journal records with field-specific errors', async () => {
    const invalidEntries: readonly Readonly<{
      entry: unknown;
      message: string;
    }>[] = [
      { entry: 'not-json', message: 'Unexpected token' },
      {
        entry: { type: 'bootstrap', fingerprint: 1 },
        message: 'Invalid remote write queue bootstrap marker',
      },
      {
        entry: { type: 'ack', id: 1 },
        message: 'Invalid remote write queue acknowledgement',
      },
      {
        entry: { type: 'ack', id: 'request-1', sentTimestamp: 1.5 },
        message: 'Invalid remote write queue sent timestamp',
      },
      {
        entry: { type: 'sent', timestamp: null },
        message: 'Invalid remote write queue sent timestamp',
      },
      { entry: null, message: 'Invalid remote write queue journal entry' },
      {
        entry: {
          type: 'enqueue',
          id: 'request-1',
          body: '',
          samples: -1,
          histograms: 0,
          exemplars: 0,
        },
        message: 'Invalid remote write queue request record',
      },
      {
        entry: {
          type: 'enqueue',
          id: 'request-1',
          body: '',
          samples: 0,
          histograms: 0,
          exemplars: 0,
          minTimestamp: 1.25,
        },
        message: 'Invalid remote write queue request timestamp range',
      },
    ];

    for (const [index, invalid] of invalidEntries.entries()) {
      const path = await directory(
        `prometheus-ts-remote-invalid-journal-${index}-`,
      );
      const url = `http://127.0.0.1:1/invalid-journal-${index}`;
      const serializedEntry =
        typeof invalid.entry === 'string'
          ? invalid.entry
          : JSON.stringify(invalid.entry);
      const journalName =
        `${createHash('sha256').update(url).digest('hex').slice(0, 32)}` +
        '.jsonl';
      await appendFile(join(path, journalName), `${serializedEntry}\n`);
      const queue = new RemoteWriteQueue(writeConfig(url), {}, path);
      await expect(queue.prepare()).rejects.toThrow(invalid.message);
      await queue.close();
    }
  });

  test('replays a complete unterminated record and rejects use before preparation', async () => {
    const path = await directory('prometheus-ts-remote-tail-record-');
    const url = 'http://127.0.0.1:1/unterminated-record';
    const journalName =
      `${createHash('sha256').update(url).digest('hex').slice(0, 32)}` +
      '.jsonl';
    await appendFile(
      join(path, journalName),
      JSON.stringify({
        type: 'enqueue',
        id: 'tail-record',
        body: journalBody(),
        samples: 1,
        histograms: 0,
        exemplars: 0,
        minTimestamp: 7,
        maxTimestamp: 7,
        protobufMessage: 'io.prometheus.write.v2.Request',
        mode: 'none',
      }),
    );
    const queue = new RemoteWriteQueue(writeConfig(url), {}, path);
    await queue.prepare();
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 1,
      pendingSamples: 1,
    });
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 1,
      pendingSamples: 1,
    });
    await (
      queue as unknown as { compactJournal(): Promise<void> }
    ).compactJournal();
    await queue.stop();
    await (
      queue as unknown as { compactJournal(): Promise<void> }
    ).compactJournal();

    const unprepared = new RemoteWriteQueue(writeConfig(url), {}, path);
    expect(() => unprepared.start()).toThrow('has not been prepared');
    await expect(
      unprepared.append({
        samples: [createSample({ labels, timestamp: 8, value: 1 })],
        exemplars: [],
        metadata: [],
      }),
    ).rejects.toThrow('has not been prepared');
    await unprepared.close();
  });

  test('replays acknowledgements, blank lines and timestamp-safe pending requests', async () => {
    const path = await directory('prometheus-ts-remote-ack-replay-');
    const url = 'http://127.0.0.1:1/ack-replay';
    const journalName =
      `${createHash('sha256').update(url).digest('hex').slice(0, 32)}` +
      '.jsonl';
    const enqueue = (
      id: string,
      minTimestamp?: number,
      maxTimestamp?: number,
    ) => ({
      type: 'enqueue',
      id,
      body: journalBody(),
      samples: 1,
      histograms: 0,
      exemplars: 0,
      ...(minTimestamp === undefined ? {} : { minTimestamp }),
      ...(maxTimestamp === undefined ? {} : { maxTimestamp }),
      protobufMessage: 'io.prometheus.write.v2.Request',
      mode: 'none',
    });
    const entries = [
      { type: 'sent', timestamp: 100 },
      enqueue('acknowledged'),
      { type: 'ack', id: 'acknowledged', sentTimestamp: 100 },
      { type: 'ack', id: 'without-sent-time' },
      enqueue('pending-known-time', 50, 60),
    ];
    await appendFile(
      join(path, journalName),
      `\n${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    );

    const queue = new RemoteWriteQueue(writeConfig(url), {}, path);
    await queue.prepare();
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 1,
      highestSentTimestamp: 50,
    });
    const internal = queue as unknown as {
      pending: Array<unknown>;
      acknowledge(queued: unknown): Promise<void>;
    };
    const pending = internal.pending[0];
    await internal.acknowledge(pending);
    await internal.acknowledge(pending);
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 0,
      pendingSamples: 0,
      highestSentTimestamp: 100,
    });
    await queue.stop();
  });

  test('persists metadata-only requests without timestamp bounds', async () => {
    const path = await directory('prometheus-ts-remote-metadata-only-');
    const url = 'http://127.0.0.1:1/metadata-only';
    const queue = new RemoteWriteQueue(
      writeConfig(url, { protobufMessage: 'prometheus.WriteRequest' }),
      {},
      path,
    );
    await queue.prepare();
    await queue.append({
      samples: [],
      exemplars: [],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'requests_total',
          type: 'counter',
          help: '',
          unit: '',
        }),
      ],
    });
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 1,
      pendingSamples: 0,
      highestSentTimestamp: 0,
    });
    await (
      queue as unknown as { compactJournal(): Promise<void> }
    ).compactJournal();
    await queue.stop();

    const recovered = new RemoteWriteQueue(
      writeConfig(url, { protobufMessage: 'prometheus.WriteRequest' }),
      {},
      path,
    );
    await recovered.prepare();
    expect(recovered.metrics()).toMatchObject({
      pendingRequests: 1,
      pendingSamples: 0,
      highestSentTimestamp: 0,
    });
    await recovered.stop();
  });

  test('accepts non-ENOENT journal reads and legacy v1 responses', async () => {
    const path = await directory('prometheus-ts-remote-read-error-');
    const badUrl = 'http://127.0.0.1:1/journal-directory';
    const badName =
      `${createHash('sha256').update(badUrl).digest('hex').slice(0, 32)}` +
      '.jsonl';
    await mkdir(join(path, badName));
    const badQueue = new RemoteWriteQueue(writeConfig(badUrl), {}, path);
    await expect(badQueue.prepare()).rejects.toThrow();
    await badQueue.close();

    const v1Path = await directory('prometheus-ts-remote-v1-');
    let contentType = '';
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      contentType = String(request.headers['content-type']);
      response.writeHead(204).end();
    });
    const queue = new RemoteWriteQueue(
      writeConfig(url, { protobufMessage: 'prometheus.WriteRequest' }),
      {},
      v1Path,
    );
    await queue.prepare();
    await queue.append({
      samples: [createSample({ labels, timestamp: 40, value: 4 })],
      exemplars: [],
      metadata: [],
    });
    queue.start();
    queue.start();
    await waitFor(() => queue.metrics().pendingRequests === 0);
    expect(contentType).toBe('application/x-protobuf');
    expect(queue.metrics()).toMatchObject({ sentSamples: 1, failedSamples: 0 });
    await queue.stop();
  });

  test('recovers a journal rewrite when writing and closing the replacement fail', async () => {
    const path = await directory('prometheus-ts-remote-compaction-failure-');
    const url = 'http://127.0.0.1:1/compaction-failure';
    const queue = new RemoteWriteQueue(writeConfig(url), {}, path);
    await queue.prepare();
    await queue.append({
      samples: [createSample({ labels, timestamp: 1, value: 1 })],
      exemplars: [],
      metadata: [],
    });
    const probe = await open(join(path, 'file-handle-probe'), 'w');
    const fileHandleMethods = Object.getPrototypeOf(probe);
    await probe.close();
    const writeFailure = vi
      .spyOn(fileHandleMethods, 'writeFile')
      .mockRejectedValueOnce(new Error('replacement write failed'));
    const internal = queue as unknown as {
      compactJournal(): Promise<void>;
      closeReplacementJournal(handle: typeof probe): Promise<void>;
      handle: typeof probe;
    };
    const activeHandle = internal.handle;
    const closeActiveHandle = vi.spyOn(activeHandle, 'close');
    const closeFailure = vi
      .spyOn(internal, 'closeReplacementJournal')
      .mockImplementationOnce(async (handle) => {
        await handle.close();
        throw new Error('replacement close failed');
      });
    try {
      await expect(internal.compactJournal()).rejects.toThrow(
        'replacement write failed',
      );
      expect(closeActiveHandle).toHaveBeenCalledOnce();
    } finally {
      writeFailure.mockRestore();
      closeFailure.mockRestore();
      closeActiveHandle.mockRestore();
    }
    await queue.stop();
  });

  test('compacts acknowledged journal history and restores the sent timestamp', async () => {
    const path = await directory('prometheus-ts-remote-compaction-');
    const now = Date.now();
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      response
        .writeHead(204, {
          'x-prometheus-remote-write-samples-written': '1',
          'x-prometheus-remote-write-histograms-written': '0',
          'x-prometheus-remote-write-exemplars-written': '0',
        })
        .end();
    });
    const config = writeConfig(url);
    const journalName =
      `${createHash('sha256').update(url).digest('hex').slice(0, 32)}` +
      '.jsonl';
    await appendFile(
      join(path, journalName),
      `${JSON.stringify({ type: 'sent', timestamp: 1 })}` +
        `${' '.repeat(8 * 1024 * 1024)}` +
        '\n',
    );
    const queue = new RemoteWriteQueue(config, {}, path);
    await queue.prepare();
    await queue.bootstrap({ samples: [], exemplars: [], metadata: [] });
    await queue.append({
      samples: [createSample({ labels, timestamp: now, value: 1 })],
      exemplars: [],
      metadata: [],
    });

    queue.start();
    await waitFor(() => queue.metrics().pendingRequests === 0);
    expect(queue.metrics()).toMatchObject({
      sentSamples: 1,
      pendingRequests: 0,
      highestSentTimestamp: now,
    });
    await queue.stop();
    const compactedJournal = await import('node:fs/promises').then(({ stat }) =>
      stat(join(path, journalName)),
    );
    expect(compactedJournal.size).toBeLessThan(2_000);

    const recovered = new RemoteWriteQueue(config, {}, path);
    await recovered.prepare();
    expect(recovered.metrics()).toMatchObject({
      pendingRequests: 0,
      highestSentTimestamp: now,
    });
    await recovered.stop();
  });

  test('resets the replay timestamp when bootstrap inputs change', async () => {
    const path = await directory('prometheus-ts-remote-bootstrap-change-');
    const url = 'http://127.0.0.1:1/bootstrap-change';
    const journalName =
      `${createHash('sha256').update(url).digest('hex').slice(0, 32)}` +
      '.jsonl';
    await appendFile(
      join(path, journalName),
      `${JSON.stringify({
        type: 'bootstrap',
        fingerprint: 'previous-config',
      })}\n`,
    );
    const externalLabels: Record<string, string> = { cluster: 'west' };
    const queue = new RemoteWriteQueue(writeConfig(url), externalLabels, path);
    await queue.prepare();
    expect(queue.metrics().highestSentTimestamp).toBe(0);

    externalLabels.cluster = 'east';
    await queue.bootstrap({ samples: [], exemplars: [], metadata: [] });

    expect(queue.needsBootstrap()).toBe(false);
    expect(queue.metrics().highestSentTimestamp).toBe(0);
    await queue.stop();
  });

  test('replays queued requests after restart and retries until v2 headers confirm writes', async () => {
    const path = await directory('prometheus-ts-remote-queue-');
    const now = Date.now();
    const sample = createSample({ labels, timestamp: now, value: 2 });
    let requests = 0;
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      requests += 1;
      expect(request.headers['content-type']).toContain(
        'io.prometheus.write.v2.Request',
      );
      expect(request.headers['x-write-source']).toBe('test-suite');
      if (requests > 1) {
        response.writeHead(204, {
          'x-prometheus-remote-write-samples-written': '1',
          'x-prometheus-remote-write-histograms-written': '0',
          'x-prometheus-remote-write-exemplars-written': '0',
        });
      } else {
        response.writeHead(429, {
          'retry-after': new Date(Date.now() - 1_000).toUTCString(),
        });
      }
      response.end();
    });
    const config = writeConfig(url, {
      headers: { 'x-write-source': 'test-suite' },
      queueConfig: {
        capacity: 100,
        maxSamplesPerSend: 100,
        minBackoffMs: 1,
        maxBackoffMs: 10,
        retryOnHttp429: true,
      },
    });
    const first = new RemoteWriteQueue(config, {}, path);
    await first.prepare();
    await first.append({ samples: [sample], exemplars: [], metadata: [] });
    expect(first.metrics()).toMatchObject({
      pendingRequests: 1,
      pendingSamples: 1,
    });
    await first.stop();

    const journal = (await readdir(path)).find((name) =>
      name.endsWith('.jsonl'),
    );
    expect(journal).toBeDefined();
    await appendFile(join(path, journal!), '{unfinished');
    const replayed = new RemoteWriteQueue(config, {}, path);
    await replayed.prepare();
    expect(replayed.metrics()).toMatchObject({
      pendingRequests: 1,
      pendingSamples: 1,
    });
    replayed.start();
    await waitFor(() => replayed.metrics().pendingRequests === 0);
    expect(replayed.metrics()).toMatchObject({
      sentSamples: 1,
      retriedRequests: 1,
      failedSamples: 0,
    });
    await replayed.stop();
    expect(requests).toBe(2);
  });

  test('retries incomplete v2 acknowledgements and reports exemplars the receiver did not write', async () => {
    const path = await directory('prometheus-ts-remote-v2-ack-');
    const now = Date.now();
    let requests = 0;
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      requests += 1;
      if (requests === 1) {
        response
          .writeHead(204, {
            'x-prometheus-remote-write-samples-written': 'invalid',
            'x-prometheus-remote-write-histograms-written': '0',
          })
          .end();
        return;
      }
      if (requests === 2) {
        response
          .writeHead(204, {
            'x-prometheus-remote-write-samples-written': '1',
            'x-prometheus-remote-write-histograms-written': '0',
            'x-prometheus-remote-write-exemplars-written': '2',
          })
          .end();
        return;
      }
      response
        .writeHead(204, {
          'x-prometheus-remote-write-samples-written': '1',
          'x-prometheus-remote-write-histograms-written': '0',
          'x-prometheus-remote-write-exemplars-written': '0',
        })
        .end();
    });
    const sample = createSample({ labels, timestamp: now, value: 4 });
    const exemplar = createExemplar({
      seriesLabels: labels,
      labels: [{ name: 'trace_id', value: 'trace-remote' }],
      timestamp: now,
      value: 4,
    });
    const queue = new RemoteWriteQueue(writeConfig(url), {}, path);
    await queue.prepare();
    await queue.append({
      samples: [sample],
      exemplars: [exemplar],
      metadata: [],
    });
    queue.start();

    await waitFor(() => queue.metrics().pendingRequests === 0);

    expect(requests).toBe(3);
    expect(queue.metrics()).toMatchObject({
      sentSamples: 1,
      failedSamples: 0,
      retriedRequests: 2,
    });
    await queue.stop();
  });

  test('uses numeric, invalid and missing retry-after headers and stops a pending retry promptly', async () => {
    const path = await directory('prometheus-ts-remote-retry-after-');
    let requests = 0;
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      requests += 1;
      if (requests === 1) {
        response.writeHead(503).end();
      } else if (requests === 2) {
        response.writeHead(503, { 'retry-after': '0.001' }).end();
      } else if (requests === 3) {
        response.writeHead(503, { 'retry-after': 'not a date' }).end();
      } else {
        response
          .writeHead(204, {
            'x-prometheus-remote-write-samples-written': '1',
            'x-prometheus-remote-write-histograms-written': '0',
            'x-prometheus-remote-write-exemplars-written': '0',
          })
          .end();
      }
    });
    const queue = new RemoteWriteQueue(writeConfig(url), {}, path);
    await queue.prepare();
    await queue.append({
      samples: [createSample({ labels, timestamp: 10, value: 1 })],
      exemplars: [],
      metadata: [],
    });
    (queue as unknown as { retriedRequests: number }).retriedRequests = 99;
    queue.start();
    await waitFor(() => queue.metrics().pendingRequests === 0);
    expect(queue.metrics()).toMatchObject({
      sentSamples: 1,
      retriedRequests: 102,
    });
    await queue.stop();

    const retryingUrl = await listen(async (request, response) => {
      await bodyOf(request);
      response.writeHead(503).end();
    });
    const retrying = new RemoteWriteQueue(
      writeConfig(retryingUrl, {
        queueConfig: {
          capacity: 10,
          maxSamplesPerSend: 10,
          minBackoffMs: 100,
          maxBackoffMs: 100,
        },
      }),
      {},
      path,
    );
    await retrying.prepare();
    await retrying.append({
      samples: [createSample({ labels, timestamp: 12, value: 1 })],
      exemplars: [],
      metadata: [],
    });
    retrying.start();
    await waitFor(() => retrying.metrics().retriedRequests === 1);
    await retrying.stop();
    expect(retrying.metrics()).toMatchObject({
      pendingRequests: 1,
      retriedRequests: 1,
    });
  });

  test('bootstraps a named stateless endpoint without replay samples', async () => {
    const path = await directory('prometheus-ts-remote-named-');
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      expect(request.headers['content-type']).toContain(';mode=stateless');
      response.writeHead(400).end('invalid series');
    });
    const queue = new RemoteWriteQueue(
      writeConfig(url, { name: 'named_remote', mode: 'stateless' }),
      {},
      path,
    );
    await queue.prepare();
    const empty = { samples: [], exemplars: [], metadata: [] } as const;
    await queue.bootstrap(empty);
    await queue.bootstrap(empty);
    expect(queue.needsBootstrap()).toBe(false);
    await queue.append({
      samples: [createSample({ labels, timestamp: 20, value: 2 })],
      exemplars: [],
      metadata: [],
    });
    queue.start();
    await waitFor(() => queue.metrics().pendingRequests === 0);
    expect(queue.metrics()).toMatchObject({ failedSamples: 1, sentSamples: 0 });
    await queue.stop();
  });

  test('retries non-Error request failures and reports retries at the periodic threshold', async () => {
    const path = await directory('prometheus-ts-remote-request-error-');
    const queue = new RemoteWriteQueue(
      writeConfig('http://127.0.0.1:1/request-error', {
        queueConfig: {
          capacity: 10,
          maxSamplesPerSend: 10,
          minBackoffMs: 100,
          maxBackoffMs: 100,
        },
      }),
      {},
      path,
    );
    await queue.prepare();
    await queue.append({
      samples: [createSample({ labels, timestamp: 30, value: 3 })],
      exemplars: [],
      metadata: [],
    });
    const internal = queue as unknown as {
      settings: { client: HttpClient };
      retriedRequests: number;
    };
    const client = internal.settings.client;
    let calls = 0;
    let rejectSecond: ((reason: unknown) => void) | undefined;
    let rejectThird: ((reason: unknown) => void) | undefined;
    vi.spyOn(client, 'request').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('temporary socket failure');
      }
      if (calls === 2) {
        return new Promise<Response>((_resolve, reject) => {
          rejectSecond = reject;
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        rejectThird = reject;
      });
    });
    queue.start();
    await waitFor(() => calls === 2);
    internal.retriedRequests = 3;
    rejectSecond?.('socket unavailable');
    await waitFor(() => calls === 3);
    internal.retriedRequests = 99;
    rejectThird?.('socket unavailable');
    await waitFor(() => queue.metrics().retriedRequests === 100);
    await queue.stop();
    await queue.close();
  });

  test('stops immediately when a remote write request rejects after cancellation', async () => {
    const path = await directory('prometheus-ts-remote-abort-request-');
    const queue = new RemoteWriteQueue(
      writeConfig('http://127.0.0.1:1/abort-request'),
      {},
      path,
    );
    await queue.prepare();
    await queue.append({
      samples: [createSample({ labels, timestamp: 31, value: 3 })],
      exemplars: [],
      metadata: [],
    });
    const client = (queue as unknown as { settings: { client: HttpClient } })
      .settings.client;
    let requestStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    vi.spyOn(client, 'request').mockImplementation((_url, options) => {
      return new Promise<Response>((_resolve, reject) => {
        options?.signal?.addEventListener(
          'abort',
          () => reject(new Error('request aborted')),
          { once: true },
        );
        requestStarted?.();
      });
    });
    queue.start();
    await started;
    await queue.stop();
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 1,
      retriedRequests: 0,
    });
  });

  test('reports unknown minimum timestamps for recovered queue entries', async () => {
    const path = await directory('prometheus-ts-remote-unknown-time-');
    const url = 'http://127.0.0.1:1/unknown-time';
    const journalName =
      `${createHash('sha256').update(url).digest('hex').slice(0, 32)}` +
      '.jsonl';
    await appendFile(
      join(path, journalName),
      `${JSON.stringify({
        type: 'enqueue',
        id: 'recovered',
        body: journalBody(),
        samples: 1,
        histograms: 0,
        exemplars: 0,
      })}\n`,
    );
    const queue = new RemoteWriteQueue(writeConfig(url), {}, path);
    await queue.prepare();
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 1,
      pendingSamples: 1,
      highestSentTimestamp: 0,
    });
    await queue.stop();
  });

  test('spools queued requests when in-memory capacity is reached', async () => {
    const path = await directory('prometheus-ts-remote-capacity-');
    let requests = 0;
    let releaseFirst: (() => void) | undefined;
    const firstResponse = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstRequestStarted: (() => void) | undefined;
    const requestStarted = new Promise<void>((resolve) => {
      firstRequestStarted = resolve;
    });
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      requests += 1;
      if (requests === 1) {
        firstRequestStarted?.();
        await firstResponse;
      }
      response
        .writeHead(204, {
          'x-prometheus-remote-write-samples-written': '1',
          'x-prometheus-remote-write-histograms-written': '0',
          'x-prometheus-remote-write-exemplars-written': '0',
        })
        .end();
    });
    const queue = new RemoteWriteQueue(
      writeConfig(url, {
        queueConfig: {
          capacity: 1,
          maxSamplesPerSend: 1,
          minBackoffMs: 1,
          maxBackoffMs: 10,
        },
      }),
      {},
      path,
    );
    await queue.prepare();
    queue.start();
    await queue.append({
      samples: [createSample({ labels, timestamp: 1, value: 1 })],
      exemplars: [],
      metadata: [],
    });
    await requestStarted;
    await queue.append({
      samples: [createSample({ labels, timestamp: 2, value: 2 })],
      exemplars: [],
      metadata: [],
    });
    expect(queue.metrics()).toMatchObject({
      pendingRequests: 2,
      pendingSamples: 2,
    });
    expect(requests).toBe(1);

    releaseFirst?.();
    await waitFor(() => queue.metrics().pendingRequests === 0);
    expect(requests).toBe(2);
    expect(queue.metrics()).toMatchObject({
      sentSamples: 2,
      pendingSamples: 0,
    });
    await queue.stop();
  });

  test('validates duplicate queue identities and swaps active configurations', async () => {
    const path = await directory('prometheus-ts-remote-reload-');
    let deliveries = 0;
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      deliveries += 1;
      response
        .writeHead(204, {
          'x-prometheus-remote-write-samples-written': '0',
          'x-prometheus-remote-write-histograms-written': '0',
          'x-prometheus-remote-write-exemplars-written': '0',
        })
        .end();
    });
    const config = writeConfig(url);
    expect(() => new RemoteWriteManager([config, config], {}, path)).toThrow(
      'must be unique',
    );
    const manager = new RemoteWriteManager([config], {}, path);
    await manager.start();
    await manager.start();
    expect(manager.needsBootstrap()).toBe(true);
    await manager.bootstrap({ samples: [], exemplars: [], metadata: [] });
    await manager.bootstrap({ samples: [], exemplars: [], metadata: [] });
    expect(manager.needsBootstrap()).toBe(false);
    await manager.append({ samples: [], exemplars: [], metadata: [] });
    await manager.reload(
      [config],
      {},
      { samples: [], exemplars: [], metadata: [] },
    );
    const reloadWithoutReplay = manager.reload([config], {});
    expect(manager.lowestSentTimestamp()).toBe(0);
    await reloadWithoutReplay;
    await manager.reload(
      [],
      { cluster: 'west' },
      { samples: [], exemplars: [], metadata: [] },
    );
    expect(manager.getMetrics()).toMatchObject({ endpoints: 0 });
    expect(manager.lowestSentTimestamp()).toBe(0);
    await manager.stop();
    expect(deliveries).toBe(0);

    const unstarted = new RemoteWriteManager([config], {}, path);
    await unstarted.prepare();
    await unstarted.reload(
      [config],
      {},
      { samples: [], exemplars: [], metadata: [] },
    );
    await unstarted.stop();

    const lazyAppend = new RemoteWriteManager([], {}, path);
    await lazyAppend.append({ samples: [], exemplars: [], metadata: [] });
    await lazyAppend.stop();
  });

  test('stops prepared queues after a manager preparation failure', async () => {
    const path = await directory('prometheus-ts-remote-prepare-failure-');
    const url = 'http://127.0.0.1:1/invalid-auth';
    const invalid = writeConfig(url, {
      httpConfig: {
        basicAuth: { username: 'invalid:name' },
        followRedirects: true,
        proxyFromEnvironment: false,
        proxyConnectHeader: {},
        httpHeaders: {},
      },
    });
    const manager = new RemoteWriteManager([invalid], {}, path);
    const empty = { samples: [], exemplars: [], metadata: [] } as const;
    await expect(manager.append(empty)).rejects.toThrow(
      'must not contain a colon',
    );
    await expect(manager.bootstrap(empty)).rejects.toThrow(
      'must not contain a colon',
    );
    await expect(manager.prepare()).rejects.toThrow('must not contain a colon');
    await manager.stop();
  });

  test('counts permanently rejected samples and recovers timestamp reporting after a failed reload', async () => {
    const path = await directory('prometheus-ts-remote-reload-recovery-');
    const now = Date.now();
    const deliveries: number[] = [];
    const url = await listen(async (request, response) => {
      await bodyOf(request);
      if (request.url === '/reject') {
        response.writeHead(400).end('invalid series');
        return;
      }
      deliveries.push(Date.now());
      response
        .writeHead(204, {
          'x-prometheus-remote-write-samples-written': '1',
          'x-prometheus-remote-write-histograms-written': '0',
          'x-prometheus-remote-write-exemplars-written': '0',
        })
        .end();
    });
    const manager = new RemoteWriteManager([writeConfig(url)], {}, path);
    await manager.start();
    await manager.append({
      samples: [createSample({ labels, timestamp: now, value: 1 })],
      exemplars: [],
      metadata: [],
    });
    await waitFor(
      () =>
        manager.getMetrics().sentSamples === 1 &&
        manager.getMetrics().pendingRequests === 0,
    );
    expect(manager.lowestSentTimestamp()).toBe(now);

    const invalidConfig = writeConfig(`${url}/invalid`, {
      httpConfig: {
        basicAuth: { username: 'invalid:name' },
        followRedirects: true,
        proxyFromEnvironment: false,
        proxyConnectHeader: {},
        httpHeaders: {},
      },
    });
    await expect(manager.reload([invalidConfig], {})).rejects.toThrow(
      'must not contain a colon',
    );
    expect(manager.lowestSentTimestamp()).toBe(now);
    expect(manager.getMetrics()).toMatchObject({
      endpoints: 1,
      sentSamples: 1,
    });
    await manager.append({
      samples: [createSample({ labels, timestamp: now + 1, value: 2 })],
      exemplars: [],
      metadata: [],
    });
    await waitFor(
      () =>
        manager.getMetrics().sentSamples === 2 &&
        manager.getMetrics().pendingRequests === 0,
    );
    expect(manager.lowestSentTimestamp()).toBe(now + 1);
    await manager.stop();

    const rejecting = new RemoteWriteQueue(
      writeConfig(`${url}/reject`),
      {},
      path,
    );
    await rejecting.prepare();
    await rejecting.append({
      samples: [createSample({ labels, timestamp: now + 2, value: 3 })],
      exemplars: [],
      metadata: [],
    });
    rejecting.start();
    await waitFor(() => rejecting.metrics().pendingRequests === 0);
    expect(rejecting.metrics()).toMatchObject({
      failedSamples: 1,
      sentSamples: 0,
    });
    await rejecting.stop();
    expect(deliveries).toHaveLength(2);
  });
});
