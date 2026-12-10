import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const awsMocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  fetchFallback: undefined as ((...args: any[]) => Promise<unknown>) | undefined,
  fromIni: vi.fn(),
  fromNodeProviderChain: vi.fn(),
  fromTemporaryCredentials: vi.fn(),
}));

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  awsMocks.fetchFallback = (...args: any[]) => actual.fetch(...args) as Promise<unknown>;
  awsMocks.fetch.mockImplementation((...args: any[]) => awsMocks.fetchFallback!(...args));
  return { ...actual, fetch: awsMocks.fetch };
});

vi.mock('@aws-sdk/credential-providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/credential-providers')>();
  awsMocks.fromIni.mockImplementation((...args: any[]) => actual.fromIni(...args));
  awsMocks.fromNodeProviderChain.mockImplementation((...args: any[]) => actual.fromNodeProviderChain(...args));
  awsMocks.fromTemporaryCredentials.mockImplementation((...args: any[]) => actual.fromTemporaryCredentials(...args));
  return {
    ...actual,
    fromIni: awsMocks.fromIni,
    fromNodeProviderChain: awsMocks.fromNodeProviderChain,
    fromTemporaryCredentials: awsMocks.fromTemporaryCredentials,
  };
});

import { createAwsRuntime,validateAwsSdConfig } from '../src/discovery/aws.js';
import { HttpClient } from '../src/util/http-client.js';

const directories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  awsMocks.fetch.mockReset();
  awsMocks.fetch.mockImplementation((...args: any[]) => awsMocks.fetchFallback!(...args));
  awsMocks.fromIni.mockClear();
  awsMocks.fromNodeProviderChain.mockClear();
  awsMocks.fromTemporaryCredentials.mockClear();
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {throw new Error('Expected a TCP listener');}
  return address.port;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));}
  return Buffer.concat(chunks).toString('utf8');
}

describe('AWS discovery runtime', () => {
  test('builds an HTTP request handler with signed headers, repeated query values, and idempotent close', async () => {
    const requests: Array<{ url: string; body: string; headers: IncomingMessage['headers'] }> = [];
    const server = createServer(async (request, response) => {
      requests.push({ url: request.url ?? '', body: await readBody(request), headers: request.headers });
      response.writeHead(202, { 'x-request-id': 'request-1' }).end('accepted');
    });
    servers.push(server);
    const port = await listen(server);
    const runtime = await createAwsRuntime({
      region: 'us-east-1', accessKey: 'access', secretKey: 'secret',
      httpConfig: { followRedirects: false, proxyFromEnvironment: false, proxyConnectHeader: {}, httpHeaders: {} },
    } as any, process.cwd());

    const result = await runtime.requestHandler.handle({
      protocol: 'http:', hostname: '127.0.0.1', port, method: 'POST', path: '/query?existing=1',
      headers: { host: 'discarded.example', authorization: 'AWS4-HMAC-SHA256 signature', 'x-amz-date': '20261205T000000Z' },
      query: { repeat: ['one', 'two'], ignored: null }, body: 'signed body',
    } as any);
    const body: Buffer[] = [];
    for await (const chunk of result.response.body as AsyncIterable<Buffer>) {body.push(Buffer.from(chunk));}

    expect(runtime.region).toBe('us-east-1');
    expect(result.response.statusCode).toBe(202);
    expect(result.response.headers).toMatchObject({ 'x-request-id': 'request-1' });
    expect(Buffer.concat(body).toString()).toBe('accepted');
    expect(requests[0]).toMatchObject({
      url: '/query?existing=1&repeat=one&repeat=two', body: 'signed body',
      headers: { authorization: 'AWS4-HMAC-SHA256 signature', 'x-amz-date': '20261205T000000Z' },
    });
    expect(requests[0]?.headers.host).toBe(`127.0.0.1:${port}`);
    await runtime.close();
    await runtime.close();
  });

  test('formats IPv6 handler requests with optional request fields', async () => {
    const runtime = await createAwsRuntime({ region: 'us-east-1', accessKey: 'access', secretKey: 'secret' } as any, process.cwd());
    const request = vi.spyOn(runtime.httpClient, 'request').mockResolvedValue({
      status: 200, statusText: 'OK', headers: new Headers({ 'x-result': 'empty' }), body: null,
    } as any);
    const handler = runtime.requestHandler;
    const abortSignal = new AbortController().signal;

    const result = await handler.handle({
      protocol: 'https', hostname: '2001:db8::5', method: 'GET', path: 'action',
      headers: { host: 'discarded.example', authorization: 'signed' },
      query: { single: 'value', repeated: ['one', 'two'], omitted: null },
    } as any, { requestTimeout: 5_000, abortSignal } as any);
    expect(result.response.statusCode).toBe(200);
    expect(result.response.body).toBeUndefined();
    expect(request.mock.calls[0]?.[0].toString()).toBe('https://[2001:db8::5]/action?single=value&repeated=one&repeated=two');
    expect(request.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' });
    expect(request.mock.calls[0]?.[1]).not.toHaveProperty('body');
    expect(request.mock.calls[0]?.[2]).toMatchObject({ skipConfiguredAuthorization: true });
    expect((request.mock.calls[0]![1] as any).headers.get('host')).toBeNull();

    await handler.handle({
      protocol: 'http:', hostname: '[2001:db8::6]', port: 80, method: 'GET', path: '/root',
    } as any);
    expect(request.mock.calls[1]?.[0].toString()).toBe('http://[2001:db8::6]/root');
    await runtime.close();
    handler.destroy();
  });

  test('selects AWS credential providers and closes runtime resources on setup failures', async () => {
    const { fromIni, fromNodeProviderChain, fromTemporaryCredentials } = awsMocks;
    const profileRuntime = await createAwsRuntime({ region: 'us-east-1', profile: 'metrics' } as any, process.cwd());
    expect(fromIni).toHaveBeenCalledWith({ profile: 'metrics' });
    await profileRuntime.close();

    const chainRuntime = await createAwsRuntime({ region: 'us-east-1' } as any, process.cwd());
    expect(fromNodeProviderChain).toHaveBeenCalledOnce();
    await chainRuntime.close();

    const roleRuntime = await createAwsRuntime({
      region: 'us-east-1', accessKey: 'access', secretKey: 'secret',
      roleArn: 'arn:aws:iam::123456789012:role/metrics', externalId: 'external',
    } as any, process.cwd());
    expect(fromTemporaryCredentials).toHaveBeenCalledWith(expect.objectContaining({
      params: { RoleArn: 'arn:aws:iam::123456789012:role/metrics', ExternalId: 'external' },
    }));
    await roleRuntime.close();

    const missingExternalIdRuntime = await createAwsRuntime({
      region: 'us-east-1', accessKey: 'access', secretKey: 'secret', roleArn: 'arn:aws:iam::123456789012:role/metrics',
    } as any, process.cwd());
    expect(fromTemporaryCredentials).toHaveBeenLastCalledWith(expect.objectContaining({
      params: { RoleArn: 'arn:aws:iam::123456789012:role/metrics' },
    }));
    await missingExternalIdRuntime.close();

    const close = vi.spyOn(HttpClient.prototype, 'close');
    const failure = new Error('credential provider setup failed');
    fromTemporaryCredentials.mockImplementationOnce(() => { throw failure; });
    await expect(createAwsRuntime({
      region: 'us-east-1', accessKey: 'access', secretKey: 'secret', roleArn: 'arn:aws:iam::123456789012:role/metrics',
    } as any, process.cwd())).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  });

  test('validates AWS HTTP configuration and closes the client after either outcome', async () => {
    const config = { region: 'us-east-1' } as any;
    const validate = vi.spyOn(HttpClient.prototype, 'validate').mockResolvedValue(undefined);
    const close = vi.spyOn(HttpClient.prototype, 'close').mockResolvedValue(undefined);

    await expect(validateAwsSdConfig(config, '/tmp')).resolves.toBeUndefined();
    expect(validate).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    const failure = new Error('invalid AWS HTTP configuration');
    validate.mockRejectedValueOnce(failure);
    await expect(validateAwsSdConfig(config, '/tmp')).rejects.toBe(failure);
    expect(validate).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  test('resolves explicit, environment, and shared-profile regions and reports missing or invalid metadata configuration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-aws-runtime-'));
    directories.push(directory);
    const profiles = join(directory, 'config');
    await writeFile(profiles, '[profile metrics]\nregion = "eu-west-1"\n[default]\nregion = us-east-2\n[profile no-region]\noutput = json\n');
    vi.stubEnv('AWS_CONFIG_FILE', profiles);
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');

    const profileRuntime = await createAwsRuntime({ profile: 'metrics', accessKey: 'access', secretKey: 'secret' } as any, directory);
    expect(profileRuntime.region).toBe('eu-west-1');
    await profileRuntime.close();

    vi.stubEnv('AWS_PROFILE', 'metrics');
    const environmentProfileRuntime = await createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory);
    expect(environmentProfileRuntime.region).toBe('eu-west-1');
    await environmentProfileRuntime.close();

    const defaultProfileRuntime = await createAwsRuntime({ profile: 'default', accessKey: 'access', secretKey: 'secret' } as any, directory);
    expect(defaultProfileRuntime.region).toBe('us-east-2');
    await defaultProfileRuntime.close();

    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
    await expect(createAwsRuntime({ profile: 'no-region', accessKey: 'access', secretKey: 'secret' } as any, directory))
      .rejects.toThrow('AWS region is not configured');

    vi.stubEnv('AWS_REGION', 'ap-southeast-2');
    const environmentRuntime = await createAwsRuntime({ secretKey: 'secret', accessKey: 'access' } as any, directory);
    expect(environmentRuntime.region).toBe('ap-southeast-2');
    await environmentRuntime.close();

    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    vi.stubEnv('AWS_CONFIG_FILE', join(directory, 'missing-config'));
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
    await expect(createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory))
      .rejects.toThrow('AWS region is not configured');

    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'false');
    vi.stubEnv('AWS_EC2_METADATA_SERVICE_ENDPOINT', 'not a url');
    await expect(createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory))
      .rejects.toThrow('must be an absolute URL');

    vi.stubEnv('AWS_EC2_METADATA_SERVICE_ENDPOINT', 'ftp://metadata.example');
    await expect(createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory))
      .rejects.toThrow('must use HTTP or HTTPS');
  });

  test('does not hide non-missing AWS shared-profile read errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-aws-profile-error-'));
    directories.push(directory);
    vi.stubEnv('AWS_CONFIG_FILE', directory);
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');

    await expect(createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory))
      .rejects.toMatchObject({ code: 'EISDIR' });
  });

  test('uses an IMDSv2 token and derives region from the availability-zone fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-aws-metadata-'));
    directories.push(directory);
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url ?? '');
      if (request.method === 'PUT' && request.url === '/latest/api/token') {response.writeHead(200).end('metadata-token');}
      else if (request.url === '/latest/meta-data/placement/region') {response.writeHead(404).end();}
      else {response.writeHead(200).end('eu-north-1b');}
    });
    servers.push(server);
    const port = await listen(server);
    vi.stubEnv('AWS_CONFIG_FILE', join(directory, 'missing-config'));
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'false');
    vi.stubEnv('AWS_EC2_METADATA_SERVICE_ENDPOINT', `http://127.0.0.1:${port}`);
    const runtime = await createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory);
    expect(runtime.region).toBe('eu-north-1');
    expect(paths).toEqual([
      '/latest/api/token', '/latest/meta-data/placement/region', '/latest/meta-data/placement/availability-zone',
    ]);
    await runtime.close();
  });

  test('uses IPv6 and IPv4 metadata endpoint defaults and handles incomplete metadata', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-aws-default-metadata-'));
    directories.push(directory);
    vi.stubEnv('HOME', directory);
    vi.stubEnv('AWS_CONFIG_FILE', '');
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'false');
    const previousEndpoint = process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT;
    delete process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT;
    const fetch = awsMocks.fetch;
    const metadataResponse = (ok: boolean, status: number, text: string, body: unknown = null): any => ({
      ok, status, body, text: async () => text,
    });

    try {
      vi.stubEnv('AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE', 'ipv6');
      fetch.mockResolvedValueOnce(metadataResponse(false, 403, '', {
        cancel: async () => { throw new Error('token body already closed'); },
      })).mockResolvedValueOnce(metadataResponse(true, 200, ' eu-west-1\n'));
      const ipv6Runtime = await createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory);
      expect(ipv6Runtime.region).toBe('eu-west-1');
      expect(fetch.mock.calls[0]?.[0].toString()).toBe('http://[fd00:ec2::254]/latest/api/token');
      expect(fetch.mock.calls[1]?.[1]?.headers).toBeUndefined();
      await ipv6Runtime.close();

      vi.stubEnv('AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE', '');
      fetch.mockReset();
      fetch.mockResolvedValueOnce(metadataResponse(true, 200, 'token'))
        .mockResolvedValueOnce(metadataResponse(false, 404, '', {
          cancel: async () => { throw new Error('region body already closed'); },
        }))
        .mockResolvedValueOnce(metadataResponse(true, 200, 'invalid-zone'));
      await expect(createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory))
        .rejects.toThrow('AWS region is not configured');
      expect(fetch.mock.calls.map(([url]) => url.toString())).toEqual([
        'http://169.254.169.254/latest/api/token',
        'http://169.254.169.254/latest/meta-data/placement/region',
        'http://169.254.169.254/latest/meta-data/placement/availability-zone',
      ]);
      expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({ 'x-aws-ec2-metadata-token': 'token' });

      fetch.mockReset();
      fetch.mockResolvedValueOnce(metadataResponse(false, 403, '', null))
        .mockResolvedValueOnce(metadataResponse(false, 404, '', null))
        .mockResolvedValueOnce(metadataResponse(false, 404, '', null));
      await expect(createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory))
        .rejects.toThrow('AWS region is not configured');

      fetch.mockReset();
      fetch.mockResolvedValueOnce(metadataResponse(false, 403, '', null))
        .mockResolvedValueOnce(metadataResponse(true, 200, '  '))
        .mockResolvedValueOnce(metadataResponse(true, 200, 'ap-southeast-1a'));
      const zoneRuntime = await createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory);
      expect(zoneRuntime.region).toBe('ap-southeast-1');
      await zoneRuntime.close();
    } finally {
      if (previousEndpoint === undefined) {delete process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT;}
      else {process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT = previousEndpoint;}
    }
  });

  test('suppresses metadata transport errors but propagates caller aborts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-aws-metadata-error-'));
    directories.push(directory);
    vi.stubEnv('AWS_CONFIG_FILE', join(directory, 'missing-config'));
    vi.stubEnv('AWS_REGION', '');
    vi.stubEnv('AWS_DEFAULT_REGION', '');
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'false');
    vi.stubEnv('AWS_EC2_METADATA_SERVICE_ENDPOINT', 'http://metadata.example');
    const fetch = awsMocks.fetch;
    fetch.mockRejectedValueOnce(new Error('metadata network unavailable'));
    await expect(createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory))
      .rejects.toThrow('AWS region is not configured');

    const controller = new AbortController();
    const abortReason = new Error('metadata lookup cancelled');
    fetch.mockImplementationOnce(async () => {
      controller.abort(abortReason);
      throw abortReason;
    });
    await expect(createAwsRuntime({ accessKey: 'access', secretKey: 'secret' } as any, directory, controller.signal))
      .rejects.toBe(abortReason);
  });
});
