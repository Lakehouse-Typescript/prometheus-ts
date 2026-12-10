import { homedir } from 'node:os';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Agent, fetch as undiciFetch, Headers, type RequestInit as UndiciRequestInit } from 'undici';
import type { AwsSdCommonConfig, HttpClientConfig } from '../config/index.js';
import { HttpClient, type HttpClientRequestOptions } from '../util/http-client.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;
const metadataTimeoutMs = 1_000;

export type AwsCredentialIdentity = Readonly<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}>;

export type AwsCredentialIdentityProvider = () => Promise<AwsCredentialIdentity>;
export type AwsCredentialValue = AwsCredentialIdentity | AwsCredentialIdentityProvider;

type AwsHttpRequest = Readonly<{
  protocol: string;
  hostname: string;
  port?: number;
  path: string;
  method: string;
  headers: Readonly<Record<string, string | undefined>>;
  query?: Readonly<Record<string, string | readonly string[] | null>>;
  body?: unknown;
}>;

type AwsHttpHandlerOptions = Readonly<{
  requestTimeout?: number;
  abortSignal?: AbortSignal;
}>;

type AwsHttpResponse = Readonly<{
  statusCode: number;
  reason?: string;
  headers: Readonly<Record<string, string | undefined>>;
  body?: Readable;
}>;

export type AwsRequestHandler = Readonly<{
  metadata: Readonly<{ handlerProtocol: string }>;
  handle(request: AwsHttpRequest, options?: AwsHttpHandlerOptions): Promise<{ response: AwsHttpResponse }>;
  destroy(): void;
}>;

type AwsCredentialProviders = Readonly<{
  fromIni(options: Readonly<{ profile: string }>): AwsCredentialValue;
  fromNodeProviderChain(): AwsCredentialValue;
  fromTemporaryCredentials(options: Readonly<{
    masterCredentials: AwsCredentialValue;
    params: Readonly<{ RoleArn: string; ExternalId?: string }>;
    clientConfig: Readonly<{ region: string; requestHandler: AwsRequestHandler }>;
  }>): AwsCredentialValue;
}>;

class UndiciAwsRequestHandler implements AwsRequestHandler {
  readonly metadata = Object.freeze({ handlerProtocol: 'http/1.1' });

  constructor(private readonly httpClient: HttpClient) {}

  async handle(request: AwsHttpRequest, options: AwsHttpHandlerOptions = {}): Promise<{ response: AwsHttpResponse }> {
    const timeoutSignal = AbortSignal.timeout(options.requestTimeout ?? requestTimeoutMs);
    const handlerSignal = options.abortSignal as AbortSignal | undefined;
    const signal = handlerSignal === undefined
      ? timeoutSignal
      : AbortSignal.any([handlerSignal, timeoutSignal]);
    const protocol = request.protocol.endsWith(':') ? request.protocol : `${request.protocol}:`;
    const hostname = request.hostname.includes(':') && !request.hostname.startsWith('[')
      ? `[${request.hostname}]`
      : request.hostname;
    const authority = request.port === undefined ? hostname : `${hostname}:${request.port}`;
    const path = request.path.startsWith('/') ? request.path : `/${request.path}`;
    const url = new URL(`${protocol}//${authority}${path}`);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value === null) {continue;}
      for (const item of Array.isArray(value) ? value : [value]) {url.searchParams.append(name, item);}
    }
    const headers = new Headers(request.headers);
    headers.delete('host');
    const response = await this.httpClient.request(url, {
      method: request.method,
      headers,
      ...(request.body === undefined
        ? {}
        : { body: request.body as Exclude<UndiciRequestInit['body'], undefined> }),
      signal,
    } satisfies UndiciRequestInit, {
      preserveRequestHeaders: ['authorization', 'x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256'],
      skipConfiguredAuthorization: true,
    } satisfies HttpClientRequestOptions);
    return {
      response: {
        statusCode: response.status,
        reason: response.statusText,
        headers: Object.fromEntries(response.headers.entries()),
        ...(response.body === null
          ? {}
          : { body: Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>) }),
      },
    };
  }

  destroy(): void {
    // The discovery owner closes the shared HTTP client after the SDK client stops.
  }
}

function sharedProfileName(profile: string): string {
  return profile === 'default' ? 'default' : `profile ${profile}`;
}

async function sharedProfileRegion(profile: string): Promise<string | undefined> {
  const configPath = process.env.AWS_CONFIG_FILE || resolve(homedir(), '.aws', 'config');
  let source: string;
  try {
    source = await readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return undefined;}
    throw error;
  }
  const selectedSection = sharedProfileName(profile);
  let section: string | undefined;
  for (const line of source.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const sectionMatch = /^\[([^\]]+)\]$/u.exec(trimmed);
    if (sectionMatch) {
      section = sectionMatch[1]?.trim();
      continue;
    }
    if (section !== selectedSection) {continue;}
    const regionMatch = /^region\s*=\s*(.*?)\s*(?:[;#].*)?$/iu.exec(trimmed);
    if (regionMatch?.[1]) {return regionMatch[1].replace(/^(?:"([^"]*)"|'([^']*)')$/u, '$1$2').trim();}
  }
  return undefined;
}

async function metadataRegion(signal?: AbortSignal): Promise<string | undefined> {
  if (process.env.AWS_EC2_METADATA_DISABLED?.toLowerCase() === 'true') {return undefined;}
  const endpointText = process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT
    ?? (process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE?.toLowerCase() === 'ipv6'
      ? 'http://[fd00:ec2::254]'
      : 'http://169.254.169.254');
  let endpoint: URL;
  try {
    endpoint = new URL(endpointText);
  } catch {
    throw new TypeError('AWS_EC2_METADATA_SERVICE_ENDPOINT must be an absolute URL');
  }
  if ((endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') || !endpoint.hostname) {
    throw new TypeError('AWS_EC2_METADATA_SERVICE_ENDPOINT must use HTTP or HTTPS');
  }

  const dispatcher = new Agent();
  const requestSignal = (): AbortSignal => signal === undefined
    ? AbortSignal.timeout(metadataTimeoutMs)
    : AbortSignal.any([signal, AbortSignal.timeout(metadataTimeoutMs)]);
  try {
    const tokenResponse = await undiciFetch(new URL('/latest/api/token', endpoint), {
      method: 'PUT',
      headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '21600' },
      signal: requestSignal(),
      dispatcher,
    });
    const token = tokenResponse.ok ? await tokenResponse.text() : undefined;
    if (!tokenResponse.ok) {await tokenResponse.body?.cancel().catch(() => undefined);}
    const headers = token ? { 'x-aws-ec2-metadata-token': token } : undefined;
    for (const path of ['/latest/meta-data/placement/region', '/latest/meta-data/placement/availability-zone']) {
      const response = await undiciFetch(new URL(path, endpoint), {
        ...(headers === undefined ? {} : { headers }),
        signal: requestSignal(),
        dispatcher,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      const value = (await response.text()).trim();
      if (!value) {continue;}
      if (path.endsWith('/availability-zone')) {
        const regionFromZone = value.match(/^(.+\d)[a-z]$/u)?.[1];
        if (regionFromZone) {return regionFromZone;}
      } else {
        return value;
      }
    }
  } catch (error) {
    if (signal?.aborted) {throw error;}
  } finally {
    await dispatcher.close();
  }
  return undefined;
}

async function resolveRegion(config: AwsSdCommonConfig, signal?: AbortSignal): Promise<string> {
  if (config.region) {return config.region;}
  const environmentRegion = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (environmentRegion) {return environmentRegion;}

  const profile = config.profile ?? process.env.AWS_PROFILE ?? 'default';
  const profileRegion = await sharedProfileRegion(profile);
  if (profileRegion) {return profileRegion;}

  const instanceRegion = await metadataRegion(signal);
  if (instanceRegion) {return instanceRegion;}
  throw new Error(
    'AWS region is not configured; set region, AWS_REGION, a region in the selected AWS profile, or run on an EC2 instance with metadata enabled',
  );
}

function httpClientConfig(config: AwsSdCommonConfig): HttpClientConfig {
  return config.httpConfig ?? Object.freeze({
    followRedirects: true,
    proxyFromEnvironment: true,
    proxyConnectHeader: Object.freeze({}),
    httpHeaders: Object.freeze({}),
  });
}

export type AwsRuntime = Readonly<{
  region: string;
  credentials: AwsCredentialIdentity | AwsCredentialIdentityProvider;
  httpClient: HttpClient;
  requestHandler: AwsRequestHandler;
  close(): Promise<void>;
}>;

export async function createAwsRuntime(
  config: AwsSdCommonConfig,
  baseDirectory: string,
  signal?: AbortSignal,
): Promise<AwsRuntime> {
  const region = await resolveRegion(config, signal);
  const httpClient = new HttpClient(httpClientConfig(config), baseDirectory);
  const requestHandler = new UndiciAwsRequestHandler(httpClient);
  try {
    const { fromIni, fromNodeProviderChain, fromTemporaryCredentials } = await loadProviderPackage<AwsCredentialProviders>(
      '@aws-sdk/credential-providers',
      'AWS',
    );
    let masterCredentials: AwsCredentialIdentity | AwsCredentialIdentityProvider;
    if (config.accessKey && config.secretKey) {
      masterCredentials = { accessKeyId: config.accessKey, secretAccessKey: config.secretKey };
    } else if (config.profile) {
      masterCredentials = fromIni({ profile: config.profile });
    } else {
      masterCredentials = fromNodeProviderChain();
    }
    const credentials = config.roleArn
      ? fromTemporaryCredentials({
        masterCredentials,
        params: {
          RoleArn: config.roleArn,
          ...(config.externalId === undefined ? {} : { ExternalId: config.externalId }),
        },
        clientConfig: { region, requestHandler },
      })
      : masterCredentials;
    let closed = false;
    return Object.freeze({
      region,
      credentials,
      httpClient,
      requestHandler,
      async close(): Promise<void> {
        if (closed) {return;}
        closed = true;
        await httpClient.close();
      },
    });
  } catch (error) {
    await httpClient.close();
    throw error;
  }
}

export async function validateAwsSdConfig(config: AwsSdCommonConfig, baseDirectory: string): Promise<void> {
  const client = new HttpClient(httpClientConfig(config), baseDirectory);
  try {
    await client.validate();
  } finally {
    await client.close();
  }
}
