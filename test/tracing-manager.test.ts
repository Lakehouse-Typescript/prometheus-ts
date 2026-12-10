import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { context, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { credentials, Metadata } from '@grpc/grpc-js';
import { parsePrometheusConfig } from '../src/config/index.js';
import { PrometheusTracingManager } from '../src/tracing/manager.js';

const servers: Server[] = [];

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function traceCollector(): Promise<{ endpoint: string; requests: Array<{ url: string | undefined; authorization: string | undefined; bytes: number }> }> {
  const requests: Array<{ url: string | undefined; authorization: string | undefined; bytes: number }> = [];
  const server = createServer(async (request, response) => {
    let bytes = 0;
    for await (const chunk of request) {bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);}
    requests.push({ url: request.url, authorization: request.headers.authorization, bytes });
    response.writeHead(200).end();
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {throw new Error('Expected a TCP address');}
  return { endpoint: `http://127.0.0.1:${address.port}/custom`, requests };
}

describe('tracing manager', () => {
  test('runs unconfigured work without spans and rejects promises from synchronous callbacks', async () => {
    const manager = new PrometheusTracingManager();
    expect(manager.enabled).toBe(false);
    await expect(manager.withSpan('disabled', {}, (span) => span)).resolves.toBeUndefined();
    expect(manager.withSpanSync('disabled', {}, () => 42)).toBe(42);
    expect(manager.getActiveSpanContext()).toBeUndefined();
    expect(() => manager.withSpanSync('invalid', {}, () => Promise.resolve(1))).toThrow('returned a Promise');
    await expect(manager.withServerSpan('server', {}, undefined, () => 'done')).resolves.toBe('done');
    await manager.shutdown();
  });

  test('exports HTTP spans, propagates a parent context, records callback errors, and supports reconfiguration', async () => {
    const collector = await traceCollector();
    const config = parsePrometheusConfig({ tracing: {
      client_type: 'http', endpoint: collector.endpoint, insecure: true, sampling_fraction: 1,
      timeout: '2s', compression: 'gzip', headers: { authorization: 'Bearer trace-test' },
    } }).tracing;
    const errors: Error[] = [];
    const manager = new PrometheusTracingManager((error) => errors.push(error));
    await manager.configure(config);
    expect(manager.enabled).toBe(true);
    const context = await manager.withServerSpan('incoming', {
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    }, { 'http.method': 'GET' }, (span) => {
      expect(span).toBeDefined();
      const active = manager.getActiveSpanContext();
      expect(active).toEqual({ traceID: '0123456789abcdef0123456789abcdef', spanID: expect.any(String) });
      return active;
    });
    expect(context?.traceID).toBe('0123456789abcdef0123456789abcdef');
    await expect(manager.withSpan('failed', {}, () => { throw new Error('callback failed'); })).rejects.toThrow('callback failed');
    await expect(manager.withSpan('failed-string', {}, () => { throw 'callback string failed'; })).rejects.toBe('callback string failed');
    expect(() => manager.withSpanSync('failed-sync', {}, () => { throw 'sync failed'; })).toThrow('sync failed');
    expect(() => manager.withSpanSync('failed-sync-error', {}, () => { throw new Error('sync error'); })).toThrow('sync error');
    expect(manager.withSpanSync('sync-success', {}, () => 42)).toBe(42);
    expect(() => manager.withSpanSync('sync-promise', {}, () => Promise.resolve(42))).toThrow('returned a Promise');
    await manager.shutdown();
    expect(manager.enabled).toBe(false);
    expect(collector.requests.length).toBeGreaterThan(0);
    expect(collector.requests[0]).toMatchObject({ url: '/custom/v1/traces', authorization: 'Bearer trace-test' });
    expect(collector.requests[0]?.bytes).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    await manager.shutdown();
  });

  test('constructs a secure gRPC exporter and closes it without requiring an export', async () => {
    const metadataAdd = vi.spyOn(Metadata.prototype, 'add');
    const config = parsePrometheusConfig({ tracing: {
      client_type: 'grpc', endpoint: 'localhost:4317', sampling_fraction: 0, timeout: '1s',
      tls_config: { server_name: 'collector.example', min_version: 'TLS12', max_version: 'TLS13', insecure_skip_verify: true },
      headers: { authorization: 'Bearer grpc-test', 'x-cluster': 'metrics' },
    } }).tracing;
    const manager = new PrometheusTracingManager();
    await manager.configure(config);
    expect(manager.enabled).toBe(true);
    expect(metadataAdd).toHaveBeenCalledWith('authorization', 'Bearer grpc-test');
    expect(metadataAdd).toHaveBeenCalledWith('x-cluster', 'metrics');
    await manager.shutdown();
    expect(manager.enabled).toBe(false);
    metadataAdd.mockRestore();
  });

  test('loads file-based TLS material and maps TLS 1.0 and 1.1 for both exporters', async () => {
    const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const certificate = await readFile(`${fixtures}web-config-test-cert.pem`, 'utf8');
    const secureCredentials = vi.spyOn(credentials, 'createFromSecureContext');
    for (const clientType of ['grpc', 'http'] as const) {
      const config = parsePrometheusConfig({ tracing: {
        client_type: clientType,
        endpoint: clientType === 'grpc' ? 'localhost:4317' : 'https://collector.example:4318',
        sampling_fraction: 0,
        timeout: '1s',
        tls_config: {
          ca_file: `${fixtures}web-config-test-cert.pem`,
          cert_file: `${fixtures}web-config-test-cert.pem`,
          key_file: `${fixtures}web-config-test-key.pem`,
          server_name: 'collector.example',
          min_version: 'TLS10',
          max_version: 'TLS11',
        },
      } }).tracing;
      const manager = new PrometheusTracingManager();

      await manager.configure(config);

      expect(manager.enabled).toBe(true);
      await manager.shutdown();
    }

    const inlineGrpc = parsePrometheusConfig({ tracing: {
      client_type: 'grpc', endpoint: 'https://localhost:4317', sampling_fraction: 0, timeout: '1s', compression: 'gzip',
      tls_config: { ca: certificate, min_version: 'TLS12', max_version: 'TLS13' },
    } }).tracing;
    const inlineManager = new PrometheusTracingManager();
    await inlineManager.configure(inlineGrpc);
    await inlineManager.shutdown();

    const insecureGrpc = parsePrometheusConfig({ tracing: {
      client_type: 'grpc', endpoint: 'http://localhost:4317', insecure: true, sampling_fraction: 0,
    } }).tracing;
    const insecureGrpcManager = new PrometheusTracingManager();
    await insecureGrpcManager.configure(insecureGrpc);
    await insecureGrpcManager.shutdown();

    for (const endpointConfig of [
      { endpoint: 'https://collector.example:4318/v1/traces', insecure: false },
      { endpoint: 'collector.example:4318', insecure: true },
    ]) {
      const httpConfig = parsePrometheusConfig({ tracing: {
        client_type: 'http', ...endpointConfig, sampling_fraction: 0,
      } }).tracing;
      const httpManager = new PrometheusTracingManager();
      await httpManager.configure(httpConfig);
      await httpManager.shutdown();
    }

    const identityCheck = secureCredentials.mock.calls[0]?.[1]?.checkServerIdentity;
    expect(identityCheck).toBeTypeOf('function');
    expect(identityCheck?.('ignored', { subject: { CN: 'collector.example' } } as never)).toBeUndefined();
    expect(identityCheck?.('ignored', { subject: { CN: 'other.example' } } as never)).toBeInstanceOf(Error);
    secureCredentials.mockRestore();
  });

  test('builds exporters from scheme-less endpoints with default TLS settings', async () => {
    const configurations = [
      { client_type: 'grpc', endpoint: 'collector.example:4317' },
      { client_type: 'grpc', endpoint: 'collector.example:4317', insecure: true },
      { client_type: 'http', endpoint: 'collector.example:4318' },
    ] as const;

    for (const tracing of configurations) {
      const config = parsePrometheusConfig({ tracing: { ...tracing, sampling_fraction: 0 } }).tracing;
      const manager = new PrometheusTracingManager();
      await manager.configure(config);
      expect(manager.enabled).toBe(true);
      await manager.shutdown();
    }
  });

  test('reports exporter shutdown errors during replacement and final shutdown', async () => {
    const errors: Error[] = [];
    const manager = new PrometheusTracingManager((error) => errors.push(error));
    const config = parsePrometheusConfig({ tracing: {
      client_type: 'http', endpoint: 'http://127.0.0.1:4318', insecure: true, sampling_fraction: 0,
    } }).tracing;

    await manager.configure(config);
    const firstProvider = (manager as unknown as { provider: { shutdown: () => Promise<void> } }).provider;
    const firstShutdown = firstProvider.shutdown.bind(firstProvider);
    firstProvider.shutdown = async () => { await firstShutdown(); throw 'replacement shutdown failed'; };
    await manager.configure(parsePrometheusConfig({ tracing: {} }).tracing);
    expect(errors[0]?.message).toBe('replacement shutdown failed');

    await manager.configure(config);
    const secondProvider = (manager as unknown as { provider: { shutdown: () => Promise<void> } }).provider;
    secondProvider.shutdown = async () => { throw new Error('replacement shutdown error'); };
    await manager.configure(parsePrometheusConfig({ tracing: {} }).tracing);
    expect(errors[1]?.message).toBe('replacement shutdown error');

    await manager.configure(config);
    const finalProvider = (manager as unknown as { provider: { shutdown: () => Promise<void> } }).provider;
    const finalShutdown = finalProvider.shutdown.bind(finalProvider);
    finalProvider.shutdown = async () => { await finalShutdown(); throw new Error('final shutdown failed'); };
    await manager.shutdown();
    expect(errors.map(({ message }) => message)).toEqual([
      'replacement shutdown failed',
      'replacement shutdown error',
      'final shutdown failed',
    ]);
  });

  test('ignores invalid active span contexts', async () => {
    const manager = new PrometheusTracingManager();
    await manager.configure(parsePrometheusConfig({ tracing: {
      client_type: 'http', endpoint: 'http://127.0.0.1:4318', insecure: true, sampling_fraction: 0,
    } }).tracing);
    const invalidSpan = { spanContext: () => ({ traceId: 'invalid', spanId: '', traceFlags: 0 }) };
    const invalidContext = trace.setSpan(context.active(), invalidSpan as never);

    expect(context.with(invalidContext, () => manager.getActiveSpanContext())).toBeUndefined();
    await manager.shutdown();
  });

  test('reads array-valued server headers through the propagation getter', async () => {
    const extraction = vi.spyOn(W3CTraceContextPropagator.prototype, 'extract');
    const manager = new PrometheusTracingManager();
    const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    const headers = { traceparent: [traceparent], tracestate: ['vendor=value'] };

    await expect(manager.withServerSpan('incoming', headers, undefined, () => 'ok')).resolves.toBe('ok');

    const getter = extraction.mock.calls[0]?.[2];
    expect(getter).toBeDefined();
    expect(getter?.get(headers, 'traceparent')).toEqual([traceparent]);
    expect(getter?.keys(headers)).toEqual(['traceparent', 'tracestate']);
    extraction.mockRestore();
  });

  test('uses the default error handler when exporter shutdown fails', async () => {
    const manager = new PrometheusTracingManager();
    await manager.configure(parsePrometheusConfig({ tracing: {
      client_type: 'http', endpoint: 'http://127.0.0.1:4318', insecure: true, sampling_fraction: 0,
    } }).tracing);
    const provider = (manager as unknown as { provider: { shutdown: () => Promise<void> } }).provider;
    const shutdown = provider.shutdown.bind(provider);
    provider.shutdown = async () => { await shutdown(); throw 'ignored exporter shutdown failure'; };

    await expect(manager.shutdown()).resolves.toBeUndefined();
    expect(manager.enabled).toBe(false);
  });

  test('keeps an existing global context manager when tracing is configured', async () => {
    vi.resetModules();
    const { PrometheusTracingManager: FreshTracingManager } = await import('../src/tracing/manager.js');
    const manager = new FreshTracingManager();
    await manager.configure(parsePrometheusConfig({ tracing: {
      client_type: 'http', endpoint: 'http://127.0.0.1:4318', insecure: true, sampling_fraction: 0,
    } }).tracing);

    expect(manager.enabled).toBe(true);
    await manager.shutdown();
  });
});
