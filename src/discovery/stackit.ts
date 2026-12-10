import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Headers } from 'undici';
import type { HttpClientConfig, HttpOAuth2Config, StackitSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';

const requestTimeoutMs = 30_000;
const metaPrefix = '__meta_stackit_';
const tokenUrlDefault = 'https://service-account.api.stackit.cloud/token';
const jwtBearerGrant = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
type JsonRecord = Record<string, unknown>;

type ServiceAccountCredentials = Readonly<{
  keyId: string;
  issuer: string;
  subject: string;
  audience: string;
  privateKey?: string;
  tokenUrl?: string;
}>;

function record(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(context + ' must be an object');
  }
  return value as JsonRecord;
}

function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined || value === null) {return undefined;}
  if (typeof value !== 'string') {throw new TypeError(context + ' must be a string');}
  return value;
}

function records(value: unknown, context: string): readonly JsonRecord[] {
  if (value === undefined || value === null) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(context + ' must be an array');}
  return Object.freeze(value.map((entry, index) => record(entry, context + '[' + index + ']')));
}

function parseJson(text: string, context: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new TypeError(context + ' contains invalid JSON: '
      + (error instanceof Error ? error.message : String(error)));
  }
}

function credentialValue(
  source: JsonRecord | undefined,
  envName: string,
  fieldName: string,
): string | undefined {
  if (source === undefined) {return undefined;}
  const value = source[envName] ?? source[fieldName];
  return optionalString(value, 'STACKIT credentials file.' + envName);
}

function serviceAccountCredentials(value: string): ServiceAccountCredentials {
  const serviceAccountKey = record(parseJson(value, 'STACKIT service_account_key'), 'STACKIT service_account_key');
  const credentials = record(serviceAccountKey.credentials, 'STACKIT service_account_key.credentials');
  const required = (field: string): string => {
    const result = optionalString(credentials[field], 'STACKIT service_account_key.credentials.' + field);
    if (result === undefined || result.trim().length === 0) {
      throw new TypeError('STACKIT service_account_key.credentials.' + field + ' must be a non-empty string');
    }
    return result;
  };
  const privateKey = optionalString(credentials.privateKey, 'STACKIT service_account_key.credentials.privateKey');
  const tokenUrl = optionalString(credentials.tokenEndpoint, 'STACKIT service_account_key.credentials.tokenEndpoint');
  if (tokenUrl !== undefined) {
    let parsedTokenUrl: URL;
    try {
      parsedTokenUrl = new URL(tokenUrl);
    } catch {
      throw new TypeError('STACKIT service_account_key.credentials.tokenEndpoint must be an absolute HTTP or HTTPS URL');
    }
    if ((parsedTokenUrl.protocol !== 'http:' && parsedTokenUrl.protocol !== 'https:')
      || !parsedTokenUrl.hostname
      || parsedTokenUrl.username.length > 0
      || parsedTokenUrl.password.length > 0
      || parsedTokenUrl.hash.length > 0) {
      throw new TypeError('STACKIT service_account_key.credentials.tokenEndpoint must be an absolute HTTP or HTTPS URL without credentials or a fragment');
    }
  }
  return Object.freeze({
    keyId: required('kid'),
    issuer: required('iss'),
    subject: required('sub'),
    audience: required('aud'),
    ...(privateKey === undefined ? {} : { privateKey }),
    ...(tokenUrl === undefined ? {} : { tokenUrl }),
  });
}

function httpAuthenticationConfigured(config: HttpClientConfig | undefined): boolean {
  return config?.basicAuth !== undefined
    || config?.authorization !== undefined
    || config?.bearerToken !== undefined
    || config?.bearerTokenFile !== undefined
    || config?.oauth2 !== undefined;
}

function authorizedHttpConfig(
  base: HttpClientConfig | undefined,
  authorization: Readonly<{ oauth2?: HttpOAuth2Config; bearerToken?: string }>,
): HttpClientConfig {
  return Object.freeze({
    ...base,
    ...authorization,
    followRedirects: base?.followRedirects ?? true,
    proxyFromEnvironment: base?.proxyFromEnvironment ?? false,
    proxyConnectHeader: base?.proxyConnectHeader ?? Object.freeze({}),
    httpHeaders: base?.httpHeaders ?? Object.freeze({}),
  });
}

function hostPort(host: string, port: number): string {
  const unwrappedHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return unwrappedHost.includes(':')
    ? '[' + unwrappedHost + ']:' + port
    : unwrappedHost + ':' + port;
}

function sanitizeLabelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function targetGroup(serverValue: unknown, project: string, port: number): FileTargetGroup | undefined {
  const server = record(serverValue, 'STACKIT server');
  const labels: Record<string, string> = {
    [metaPrefix + 'project']: project,
    [metaPrefix + 'id']: optionalString(server.id, 'STACKIT server.id') ?? '',
    [metaPrefix + 'name']: optionalString(server.name, 'STACKIT server.name') ?? '',
    [metaPrefix + 'availability_zone']: optionalString(server.availabilityZone, 'STACKIT server.availabilityZone') ?? '',
    [metaPrefix + 'status']: optionalString(server.status, 'STACKIT server.status') ?? '',
    [metaPrefix + 'power_status']: optionalString(server.powerStatus, 'STACKIT server.powerStatus') ?? '',
    [metaPrefix + 'type']: optionalString(server.machineType, 'STACKIT server.machineType') ?? '',
  };

  let address: string | undefined;
  let publicIp: string | undefined;
  for (const [index, nic] of records(server.nics, 'STACKIT server.nics').entries()) {
    const nicContext = 'STACKIT server.nics[' + index + ']';
    const networkName = optionalString(nic.networkName, nicContext + '.networkName') ?? '';
    const privateIp = optionalString(nic.ipv4, nicContext + '.ipv4');
    const nicPublicIp = optionalString(nic.publicIp, nicContext + '.publicIp');
    if (nicPublicIp !== undefined && nicPublicIp.length > 0 && publicIp === undefined) {
      publicIp = nicPublicIp;
      address = nicPublicIp;
    }
    if (privateIp !== undefined && privateIp.length > 0) {
      labels[metaPrefix + 'private_ipv4_' + sanitizeLabelName(networkName)] = privateIp;
      if (address === undefined) {address = privateIp;}
    }
  }
  if (address === undefined) {return undefined;}
  if (publicIp !== undefined) {labels[metaPrefix + 'public_ipv4'] = publicIp;}

  if (server.labels !== undefined && server.labels !== null) {
    const serverLabels = record(server.labels, 'STACKIT server.labels');
    for (const [key, value] of Object.entries(serverLabels)) {
      if (typeof value !== 'string') {continue;}
      const safeKey = sanitizeLabelName(key);
      labels[metaPrefix + 'labelpresent_' + safeKey] = 'true';
      labels[metaPrefix + 'label_' + safeKey] = value;
    }
  }

  const targetAddress = hostPort(address, port);
  labels.__address__ = targetAddress;
  return Object.freeze({
    targets: Object.freeze([targetAddress]),
    labels: Object.freeze(labels),
  });
}

export class StackitDiscovery {
  private clientPromise: Promise<HttpClient> | undefined;

  constructor(
    private readonly config: StackitSdConfig,
    private readonly baseDirectory = process.cwd(),
  ) {}

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const client = await this.client();
    const endpoint = new URL(this.config.endpoint);
    const basePath = endpoint.pathname.replace(/\/+$/u, '');
    endpoint.pathname = basePath + '/v1/projects/' + encodeURIComponent(this.config.project) + '/servers';
    endpoint.searchParams.set('details', 'true');

    const response = await client.request(endpoint, {
      method: 'GET',
      headers: new Headers({
        accept: 'application/json',
        'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error('STACKIT IaaS API returned HTTP ' + response.status
        + (body ? ': ' + body.slice(0, 512) : ''));
    }

    const payload = record(parseJson(body, 'STACKIT IaaS API response'), 'STACKIT IaaS API response');
    const servers = payload.items === undefined || payload.items === null
      ? Object.freeze([])
      : records(payload.items, 'STACKIT IaaS API response.items');
    return Object.freeze(servers.flatMap((server) => {
      const group = targetGroup(server, this.config.project, this.config.port);
      return group === undefined ? [] : [group];
    }));
  }

  async validate(): Promise<void> {
    await (await this.client()).validate();
  }

  async close(): Promise<void> {
    const client = await this.clientPromise?.catch(() => undefined);
    await client?.close();
  }

  private async client(): Promise<HttpClient> {
    if (this.clientPromise === undefined) {this.clientPromise = this.createClient();}
    return this.clientPromise;
  }

  private async createClient(): Promise<HttpClient> {
    let credentialsFile: JsonRecord | undefined;
    if (this.config.credentialsFilePath !== undefined) {
      const contents = await readFile(resolve(this.baseDirectory, this.config.credentialsFilePath), 'utf8');
      credentialsFile = record(parseJson(contents, 'STACKIT credentials_file_path'), 'STACKIT credentials_file_path');
    }

    const keyFromFile = credentialValue(credentialsFile, 'STACKIT_SERVICE_ACCOUNT_KEY', 'service_account_key');
    const keyPathFromFile = credentialValue(credentialsFile, 'STACKIT_SERVICE_ACCOUNT_KEY_PATH', 'service_account_key_path');
    let keyText = this.config.serviceAccountKey ?? keyFromFile;
    const keyPath = this.config.serviceAccountKeyFile ?? keyPathFromFile;
    if (keyText === undefined && keyPath !== undefined) {
      keyText = await readFile(resolve(this.baseDirectory, keyPath), 'utf8');
    }

    const privateKeyFromFile = credentialValue(credentialsFile, 'STACKIT_PRIVATE_KEY', 'private_key');
    const privateKeyPathFromFile = credentialValue(credentialsFile, 'STACKIT_PRIVATE_KEY_PATH', 'private_key_path');
    let privateKey = this.config.privateKey ?? privateKeyFromFile;
    const privateKeyPath = this.config.privateKeyFile ?? privateKeyPathFromFile;
    if (privateKey === undefined && privateKeyPath !== undefined) {
      privateKey = await readFile(resolve(this.baseDirectory, privateKeyPath), 'utf8');
    }

    if (keyText !== undefined) {
      const credentials = serviceAccountCredentials(keyText);
      const signingKey = privateKey ?? credentials.privateKey;
      if (signingKey === undefined || signingKey.trim().length === 0) {
        throw new TypeError('STACKIT key-flow authentication requires a private key in the service-account key or private_key settings');
      }
      if (httpAuthenticationConfigured(this.config.httpConfig)) {
        throw new TypeError('STACKIT service-account-key authentication cannot be combined with HTTP authentication');
      }
      const oauth2: HttpOAuth2Config = Object.freeze({
        clientId: credentials.subject,
        grantType: jwtBearerGrant,
        clientCertificateKey: signingKey,
        clientCertificateKeyId: credentials.keyId,
        signatureAlgorithm: 'RS512',
        issuer: credentials.issuer,
        audience: credentials.audience,
        claims: Object.freeze({}),
        scopes: Object.freeze([]),
        tokenUrl: credentials.tokenUrl ?? tokenUrlDefault,
        endpointParams: Object.freeze({}),
      });
      return new HttpClient(authorizedHttpConfig(this.config.httpConfig, { oauth2 }), this.baseDirectory);
    }

    const accessToken = credentialValue(credentialsFile, 'STACKIT_SERVICE_ACCOUNT_TOKEN', 'service_account_token');
    if (accessToken !== undefined) {
      if (httpAuthenticationConfigured(this.config.httpConfig)) {
        throw new TypeError('STACKIT service-account token authentication cannot be combined with HTTP authentication');
      }
      return new HttpClient(authorizedHttpConfig(this.config.httpConfig, { bearerToken: accessToken }), this.baseDirectory);
    }

    if (privateKey !== undefined) {
      throw new TypeError('STACKIT private_key settings require service-account key credentials');
    }
    return new HttpClient(this.config.httpConfig, this.baseDirectory);
  }
}

export async function validateStackitSdConfig(config: StackitSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new StackitDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
