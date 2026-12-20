import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { OtlpMetricsReceiver } from '../src/otlp/receiver.js';
import { MAX_OTLP_REQUEST_BYTES } from '../src/otlp/index.js';
import { PromQLQueryEngine } from '../src/promql/engine.js';
import { MAX_REMOTE_WRITE_REQUEST_BYTES } from '../src/remote/index.js';
import { closeHttpServer, createPrometheusHttpServer, listen, type PrometheusHttpServer } from '../src/server/http.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

async function postWithHeaders(
  url: string,
  headers: Readonly<Record<string, string>>,
): Promise<Readonly<{ statusCode: number; body: string }>> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST', headers: { ...headers, connection: 'close' } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.once('end', () => resolve({ statusCode: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.once('error', reject);
    request.end();
  });
}

async function postBodyWithHeaders(
  url: string,
  headers: Readonly<Record<string, string>>,
  body: Buffer | string,
): Promise<Readonly<{ statusCode: number; body: string; headers: Readonly<Record<string, string | string[] | undefined>> }>> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST', headers: { ...headers, connection: 'close' } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.once('end', () => resolve({
        statusCode: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: response.headers,
      }));
    });
    request.once('error', reject);
    request.end(body);
  });
}

describe('HTTP protocol validation edges', () => {
  let directory: string;
  let database: TimeSeriesDatabase;
  let server: PrometheusHttpServer | undefined;
  let baseUrl: string;
  let receiver: OtlpMetricsReceiver;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-http-protocol-'));
    database = await TimeSeriesDatabase.open({ directory });
    receiver = new OtlpMetricsReceiver(database);
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableQueryCost: true }),
      config: parsePrometheusConfig({}),
      enableRemoteWriteReceiver: true,
      enableAdminApi: true,
      enableOtlpReceiver: true,
      otlpReceiver: receiver,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('HTTP server did not bind a TCP address');}
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {await closeHttpServer(server);}
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  test('validates remote-write versions, modes, duplicate parameters and error accounting', async () => {
    const write = (contentType: string, version = '0.1.0', body = '') => fetch(`${baseUrl}/api/v1/write`, {
      method: 'POST',
      headers: {
        'content-encoding': 'snappy',
        'content-type': contentType,
        'x-prometheus-remote-write-version': version,
      },
      body,
    });

    const duplicateProto = await write('application/x-protobuf; proto=prometheus.WriteRequest; proto=other');
    expect(duplicateProto.status).toBe(415);
    expect(duplicateProto.headers.get('accept')).toContain('io.prometheus.write.v2.Request');
    expect(duplicateProto.headers.get('accept-encoding')).toBe('snappy');
    expect(await duplicateProto.text()).toContain('one proto parameter');

    expect((await write('application/x-protobuf; proto=prometheus.WriteRequest; mode=stateless')).status).toBe(415);
    expect((await write('application/x-protobuf; proto=io.prometheus.write.v2.Request', '1.0.0')).status).toBe(415);
    expect((await write('application/x-protobuf; proto=io.prometheus.write.v2.Request; mode=unknown', '2.0.0')).status).toBe(415);
    expect((await write('application/x-protobuf', '0.2.0')).status).toBe(415);

    const brokenV2 = await write('application/x-protobuf; proto=io.prometheus.write.v2.Request; mode=none', '2.0.0');
    expect(brokenV2.status).toBe(400);
    expect(brokenV2.headers.get('x-prometheus-remote-write-samples-written')).toBe('0');
    expect(brokenV2.headers.get('x-prometheus-remote-write-histograms-written')).toBe('0');
    expect(brokenV2.headers.get('x-prometheus-remote-write-exemplars-written')).toBe('0');
  });

  test('checks remote-read headers and method before decoding a request', async () => {
    const wrongMethod = await fetch(`${baseUrl}/api/v1/read`, { method: 'GET' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');

    const wrongEncoding = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST', headers: { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' }, body: '',
    });
    expect(wrongEncoding.status).toBe(415);
    expect(await wrongEncoding.text()).toContain('Content-Encoding must be snappy');

    const wrongType = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST', headers: { 'content-type': 'text/plain', 'content-encoding': 'snappy' }, body: '',
    });
    expect(wrongType.status).toBe(415);

    const wrongVersion = await fetch(`${baseUrl}/api/v1/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-protobuf', 'content-encoding': 'snappy',
        'x-prometheus-remote-read-version': '0.2.0',
      },
      body: '',
    });
    expect(wrongVersion.status).toBe(415);
    expect(await wrongVersion.text()).toContain('Unsupported remote read version');
  });

  test('returns OTLP protocol errors and negotiates compressed JSON success responses', async () => {
    const missingWriteType = await postWithHeaders(`${baseUrl}/api/v1/write`, { 'content-encoding': 'snappy' });
    expect(missingWriteType.statusCode).toBe(415);
    expect(missingWriteType.body).toContain('Content-Type must be application/x-protobuf');

    const wrongType = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}',
    });
    expect(wrongType.status).toBe(415);

    const wrongEncoding = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'br' }, body: '{}',
    });
    expect(wrongEncoding.status).toBe(415);
    expect(await wrongEncoding.text()).toContain('Unsupported OTLP Content-Encoding');

    const invalidGzip = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: 'not-gzip',
    });
    expect(invalidGzip.status).toBe(400);
    expect(await invalidGzip.text()).toContain('could not be decompressed');

    const success = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip, identity;q=0' },
      body: JSON.stringify({ resourceMetrics: [] }),
    });
    expect(success.status).toBe(200);
    expect(success.headers.get('content-encoding')).toBe('gzip');
    expect(success.headers.get('content-type')).toBe('application/json');
  });

  test('returns a retry response while OTLP request slots are occupied', async () => {
    const first = receiver.tryAcquireRequest();
    const second = receiver.tryAcquireRequest();
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    try {
      const response = await postBodyWithHeaders(
        `${baseUrl}/api/v1/otlp/v1/metrics`,
        { 'content-type': 'application/json' }, '{}',
      );
      expect(response.statusCode).toBe(503);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body).toContain('OTLP receiver is busy');
      first!();
      first!();
      const retried = await postBodyWithHeaders(
        `${baseUrl}/api/v1/otlp/v1/metrics`,
        { 'content-type': 'application/json' }, '{}',
      );
      expect(retried.statusCode).toBe(200);
    } finally {
      first?.();
      second?.();
    }
  });

  test('rejects a malformed OTLP content length after the HTTP parser accepts the request', async () => {
    const httpServer = server!;
    const listeners = httpServer.listeners('request');
    const forwardingListener = (request: IncomingMessage, response: ServerResponse): void => {
      if (request.url === '/api/v1/otlp/v1/metrics') {request.headers['content-length'] = 'not-a-number';}
      for (const listener of listeners) {(listener as typeof forwardingListener)(request, response);}
    };
    httpServer.removeAllListeners('request');
    httpServer.on('request', forwardingListener);
    try {
      const response = await postBodyWithHeaders(`${baseUrl}/api/v1/otlp/v1/metrics`, {
        'content-type': 'application/json', 'transfer-encoding': 'chunked',
      }, '{}');
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain('OTLP Content-Length must be a non-negative integer');
    } finally {
      httpServer.removeAllListeners('request');
      for (const listener of listeners) {httpServer.on('request', listener as typeof forwardingListener);}
    }
  });

  test('encodes OTLP partial success and honors explicit gzip quality values', async () => {
    vi.spyOn(receiver, 'ingest').mockResolvedValue({
      samples: [], exemplars: [], metadata: [], rejectedDataPoints: 300, warnings: ['one point was rejected'],
    });
    const request = (contentType: string, acceptEncoding: string, contentEncoding?: string) => fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      method: 'POST',
      headers: {
        'content-type': contentType,
        'accept-encoding': acceptEncoding,
        ...(contentEncoding === undefined ? {} : { 'content-encoding': contentEncoding }),
      },
      body: '{}',
    });

    const wildcard = await request('application/json', '*;q=0.5', 'identity');
    expect(wildcard.status).toBe(200);
    expect(wildcard.headers.get('content-encoding')).toBe('gzip');
    expect(await wildcard.json()).toEqual({ partialSuccess: {
      rejectedDataPoints: '300', errorMessage: 'one point was rejected',
    } });

    const disabled = await request('application/json', 'gzip;q=0, *;q=1');
    expect(disabled.headers.get('content-encoding')).toBeNull();
    expect(await disabled.json()).toMatchObject({ partialSuccess: { rejectedDataPoints: '300' } });

    const malformedQuality = await request('application/json', 'gzip;q=invalid');
    expect(malformedQuality.headers.get('content-encoding')).toBeNull();
    expect(await malformedQuality.json()).toMatchObject({ partialSuccess: { errorMessage: 'one point was rejected' } });

    const protobuf = await request('application/x-protobuf', 'br');
    expect(protobuf.status).toBe(200);
    expect(protobuf.headers.get('content-type')).toBe('application/x-protobuf');
    expect(Buffer.from(await protobuf.arrayBuffer()).length).toBeGreaterThan(0);

    const noAcceptEncoding = await postBodyWithHeaders(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      'content-type': 'application/json',
    }, '{}');
    expect(noAcceptEncoding.statusCode).toBe(200);
    expect(noAcceptEncoding.headers['content-encoding']).toBeUndefined();
    const codingList = await postBodyWithHeaders(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      'content-type': 'application/json', 'accept-encoding': ', br;level=1, gzip;q=0.5',
    }, '{}');
    expect(codingList.headers['content-encoding']).toBe('gzip');
    const absentQuality = await postBodyWithHeaders(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      'content-type': 'application/json', 'accept-encoding': 'gzip;q, *;q=0',
    }, '{}');
    expect(absentQuality.headers['content-encoding']).toBeUndefined();

    const method = await fetch(`${baseUrl}/api/v1/otlp/v1/metrics`, { method: 'GET' });
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('POST');
  });

  test('rejects oversized streamed write, read, and OTLP requests before decoding', async () => {
    const requestWithBody = (path: string, headers: Record<string, string>, size: number) => new Promise<number>((resolve, reject) => {
      const body = Buffer.alloc(size);
      let responseReceived = false;
      const outgoing = httpRequest(new URL(path, baseUrl), {
        method: 'POST', headers: { ...headers, 'transfer-encoding': 'chunked' },
      }, (incoming) => {
        responseReceived = true;
        incoming.resume();
        incoming.once('end', () => resolve(incoming.statusCode ?? 0));
        incoming.once('error', reject);
      });
      outgoing.once('error', (error) => {
        if (!responseReceived) {reject(error);}
      });
      outgoing.end(body);
    });

    await expect(requestWithBody('/api/v1/write', {
      'content-encoding': 'snappy',
      'content-type': 'application/x-protobuf; proto=prometheus.WriteRequest',
      'x-prometheus-remote-write-version': '0.1.0',
    }, MAX_REMOTE_WRITE_REQUEST_BYTES + 1)).resolves.toBe(413);
    await expect(requestWithBody('/api/v1/read', {
      'content-encoding': 'snappy',
      'content-type': 'application/x-protobuf',
    }, MAX_REMOTE_WRITE_REQUEST_BYTES + 1)).resolves.toBe(413);
    await expect(requestWithBody('/api/v1/otlp/v1/metrics', {
      'content-type': 'application/json',
    }, MAX_OTLP_REQUEST_BYTES + 1)).resolves.toBe(413);
  });

  test('rejects declared oversized request bodies and empty selector sets', async () => {
    const oversizedWrite = await postWithHeaders(`${baseUrl}/api/v1/write`, {
      'content-encoding': 'snappy',
      'content-type': 'application/x-protobuf; proto=prometheus.WriteRequest',
      'x-prometheus-remote-write-version': '0.1.0',
      'content-length': String(MAX_REMOTE_WRITE_REQUEST_BYTES + 1),
    });
    expect(oversizedWrite.statusCode).toBe(413);

    const oversizedRead = await postWithHeaders(`${baseUrl}/api/v1/read`, {
      'content-encoding': 'snappy',
      'content-type': 'application/x-protobuf',
      'content-length': String(MAX_REMOTE_WRITE_REQUEST_BYTES + 1),
    });
    expect(oversizedRead.statusCode).toBe(413);

    const oversizedOtlp = await postWithHeaders(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      'content-type': 'application/json',
      'content-length': String(MAX_OTLP_REQUEST_BYTES + 1),
    });
    expect(oversizedOtlp.statusCode).toBe(413);

    const oversizedInflatedOtlp = await postBodyWithHeaders(`${baseUrl}/api/v1/otlp/v1/metrics`, {
      'content-type': 'application/json', 'content-encoding': 'gzip',
    }, gzipSync(Buffer.alloc(MAX_OTLP_REQUEST_BYTES + 1)));
    expect(oversizedInflatedOtlp.statusCode).toBe(413);

    const bareWriteParameter = await postBodyWithHeaders(`${baseUrl}/api/v1/write`, {
      'content-encoding': 'snappy', 'content-type': 'application/x-protobuf; proto',
    }, Buffer.from([0]));
    expect(bareWriteParameter.statusCode).toBe(200);

    const emptyDelete = await fetch(`${baseUrl}/api/v1/admin/tsdb/delete_series?match%5B%5D=%7B%7D`, { method: 'POST' });
    expect(emptyDelete.status).toBe(400);
    expect(await emptyDelete.text()).toContain('selector');
    const missingDeleteSelector = await fetch(`${baseUrl}/api/v1/admin/tsdb/delete_series`, { method: 'POST' });
    expect(missingDeleteSelector.status).toBe(400);
    expect(await missingDeleteSelector.text()).toContain('match[] parameter is required');

    const invalidFederation = await fetch(`${baseUrl}/federate?match%5B%5D=1%2B2`);
    expect(invalidFederation.status).toBe(400);
  });

  test('serializes scalar and string instant results and validates query options', async () => {
    const scalar = await fetch(`${baseUrl}/api/v1/query?query=scalar%28vector%281%29%29&time=1`);
    expect(await scalar.json()).toMatchObject({ data: { resultType: 'scalar', result: [1, '1'] } });
    const string = await fetch(`${baseUrl}/api/v1/query?query=%22hello%22&time=1`);
    expect(await string.json()).toMatchObject({ data: { resultType: 'string', result: [1, 'hello'] } });

    for (const query of [
      'query=up&timeout=0s',
      'query=up&cost=maybe',
      'query=up&max_series=-1',
      'query=up&max_query_duration=0s',
    ]) {
      expect((await fetch(`${baseUrl}/api/v1/query?${query}`)).status, query).toBe(400);
    }
    expect((await fetch(`${baseUrl}/api/v1/query_range?query=up&start=2&end=1&step=1`)).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/v1/series?match%5B%5D=%7B%7D`)).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/v1/series`)).status).toBe(400);
  });

  test('rejects an invalid configured search limit before processing a search request', async () => {
    if (server) {await closeHttpServer(server);}
    server = createPrometheusHttpServer({
      database,
      queryEngine: new PromQLQueryEngine(database, { enableSearchApi: true }),
      config: parsePrometheusConfig({}),
      webSearchMaxLimit: -1,
    });
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('HTTP server did not bind a TCP address');}
    baseUrl = `http://127.0.0.1:${address.port}`;

    const response = await fetch(`${baseUrl}/api/v1/search/metric_names`);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('web.search.max-limit');
  });
});
