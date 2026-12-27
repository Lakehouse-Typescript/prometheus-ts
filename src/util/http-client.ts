import { createPrivateKey, createSign, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import type { Readable } from 'node:stream';
import type { SecureVersion } from 'node:tls';
import {
  Agent,
  EnvHttpProxyAgent,
  ProxyAgent,
  Socks5ProxyAgent,
  type Dispatcher,
  type Headers,
  type Response,
} from 'undici';
import type { HttpClientConfig, HttpHeaderConfig, HttpOAuth2Config, HttpTlsConfig } from '../config/index.js';

export type ProxySettings = Readonly<{
  proxyUrl?: string;
  noProxy?: string;
  proxyFromEnvironment: boolean;
  proxyConnectHeader: Readonly<Record<string, readonly string[]>>;
}>;

export type TransportSettings = ProxySettings & Readonly<{
  tlsConfig?: HttpTlsConfig;
  enableHttp2: boolean;
}>;

export type HttpClientOptions = Readonly<{
  defaultEnableHttp2?: boolean;
  socketPath?: string;
}>;

export type HttpClientRequestOptions = Readonly<{
  followRedirects?: boolean;
  preserveRequestHeaders?: readonly string[];
  skipConfiguredAuthorization?: boolean;
  skipConfiguredHeaders?: boolean;
}>;

export type HttpClientRawResponse = Readonly<{
  statusCode: number;
  statusText: string;
  headers: Headers;
  body: Readable;
}>;

export type CachedToken = Readonly<{
  authorization: string;
  expiresAt: number;
}>;

const tlsVersions: Readonly<Record<NonNullable<HttpTlsConfig['minVersion']>, SecureVersion>> = {
  TLS10: 'TLSv1',
  TLS11: 'TLSv1.1',
  TLS12: 'TLSv1.2',
  TLS13: 'TLSv1.3',
};

const redirectCredentialHeaderNames = Object.freeze([
  'authorization', 'cookie', 'cookie2', 'proxy-authorization', 'x-access-token', 'x-amz-content-sha256',
  'x-amz-date', 'x-amz-security-token', 'x-api-key', 'x-api-token', 'x-auth-token', 'x-aws-ec2-metadata-token',
  'x-consul-token', 'x-goog-api-key', 'x-identity-token', 'x-nomad-token', 'x-subject-token',
]);

export function isRedirectCredentialHeader(name: string): boolean {
  const normalized = name.toLowerCase();
  return redirectCredentialHeaderNames.includes(normalized)
    || /(?:^|[-_])(?:authorization|auth|token|session|signature|credential|credentials|secret|private[-_]?key|client[-_]?cert|api[-_]?key)(?:$|[-_])/u.test(normalized)
    || /^x-(?:amz|aws|goog|ms)-.*(?:auth|token|signature|credential|key|date|content-sha)/u.test(normalized);
}

export async function readConfiguredValue(value: string | undefined, path: string | undefined, baseDirectory: string): Promise<string | undefined> {
  if (value !== undefined) {return value;}
  if (path === undefined) {return undefined;}
  return (await readFile(resolve(baseDirectory, path), 'utf8')).replace(/\r?\n$/u, '');
}

export function assertHeaderSafe(value: string, context: string): void {
  if (/[\r\n]/u.test(value)) {throw new TypeError(`${context} must not contain a line break`);}
}

function ipv4Value(host: string): bigint {
  return BigInt(host.split('.').reduce((value, octet) => (value << 8n) | BigInt(octet), 0n));
}

function ipv6Value(host: string): bigint {
  let value = host.toLowerCase();
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    const ipv4 = ipv4Value(value.slice(lastColon + 1));
    value = `${value.slice(0, lastColon)}:${((ipv4 >> 16n) & 0xffffn).toString(16)}:${(ipv4 & 0xffffn).toString(16)}`;
  }
  const [leftText = '', rightText = ''] = value.split('::');
  const left = leftText.length === 0 ? [] : leftText.split(':');
  const right = rightText.length === 0 ? [] : rightText.split(':');
  const missing = 8 - left.length - right.length;
  const segments = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  return segments.reduce((result, segment) => (result << 16n) | BigInt(`0x${segment}`), 0n);
}

function ipCidrMatch(host: string, rule: string): boolean {
  const [networkText, bitsText] = rule.split('/');
  if (!networkText || !bitsText) {return false;}
  const hostVersion = isIP(host);
  if (hostVersion === 0 || isIP(networkText) !== hostVersion) {return false;}
  const bitCount = Number(bitsText);
  const width = hostVersion === 4 ? 32 : 128;
  if (!Number.isInteger(bitCount) || bitCount < 0 || bitCount > width) {return false;}
  const hostValue = hostVersion === 4 ? ipv4Value(host) : ipv6Value(host);
  const networkValue = hostVersion === 4 ? ipv4Value(networkText) : ipv6Value(networkText);
  if (bitCount === 0) {return true;}
  const shift = BigInt(width - bitCount);
  return (hostValue >> shift) === (networkValue >> shift);
}

function proxyRuleMatches(url: URL, ruleText: string): boolean {
  const rule = ruleText.trim().toLowerCase();
  if (!rule) {return false;}
  if (rule === '*') {return true;}
  let ruleHost = rule;
  let rulePort: string | undefined;
  if (rule.startsWith('[')) {
    const closing = rule.indexOf(']');
    if (closing < 0) {return false;}
    ruleHost = rule.slice(1, closing);
    if (rule[closing + 1] === ':') {rulePort = rule.slice(closing + 2);}
  } else if (!rule.includes('/') && (rule.match(/:/gu) ?? []).length === 1) {
    const colon = rule.lastIndexOf(':');
    ruleHost = rule.slice(0, colon);
    rulePort = rule.slice(colon + 1);
  }
  if (rulePort !== undefined && rulePort !== (url.port || (url.protocol === 'https:' ? '443' : '80'))) {return false;}
  if (ruleHost.includes('/')) {return ipCidrMatch(url.hostname.replace(/^\[|\]$/gu, ''), ruleHost);}
  ruleHost = ruleHost.replace(/^\*\./u, '').replace(/^\./u, '').replace(/\.$/u, '');
  const hostname = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLowerCase();
  return hostname === ruleHost || hostname.endsWith(`.${ruleHost}`);
}

export function bypassProxy(url: URL, rules: string | undefined): boolean {
  return rules?.split(',').some((rule) => proxyRuleMatches(url, rule)) ?? false;
}

export function shouldBypassHttpProxy(url: URL, rules: string | undefined): boolean {
  return bypassProxy(url, rules);
}

function proxyHeaders(settings: TransportSettings): Readonly<Record<string, string[]>> {
  return Object.freeze(Object.fromEntries(Object.entries(settings.proxyConnectHeader).map(([name, values]) => [name, [...values]])));
}

export function sanitizeHttpProxyUrl(proxyUrl: string): Readonly<{ url: URL; token?: string; username?: string; password?: string }> {
  const url = new URL(proxyUrl);
  const username = url.username ? decodeURIComponent(url.username) : undefined;
  const password = url.password ? decodeURIComponent(url.password) : undefined;
  url.username = '';
  url.password = '';
  return Object.freeze({
    url,
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    ...(username === undefined && password === undefined ? {} : {
      token: `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64')}`,
    }),
  });
}

export async function tlsConnectOptions(config: HttpTlsConfig | undefined, baseDirectory: string): Promise<Readonly<Record<string, unknown>>> {
  if (!config) {return Object.freeze({});}
  const ca = await readConfiguredValue(config.ca, config.caFile, baseDirectory);
  const cert = await readConfiguredValue(config.cert, config.certFile, baseDirectory);
  const key = await readConfiguredValue(config.key, config.keyFile, baseDirectory);
  return Object.freeze({
    ...(ca === undefined ? {} : { ca }),
    ...(cert === undefined ? {} : { cert }),
    ...(key === undefined ? {} : { key }),
    ...(config.serverName === undefined ? {} : { servername: config.serverName }),
    ...(config.minVersion === undefined ? {} : { minVersion: tlsVersions[config.minVersion] }),
    ...(config.maxVersion === undefined ? {} : { maxVersion: tlsVersions[config.maxVersion] }),
    rejectUnauthorized: !config.insecureSkipVerify,
  });
}

export async function createDispatcher(
  url: URL,
  settings: TransportSettings,
  baseDirectory: string,
): Promise<Dispatcher> {
  const tlsOptions = await tlsConnectOptions(settings.tlsConfig, baseDirectory);
  const headers = proxyHeaders(settings);
  const connect = { allowH2: settings.enableHttp2, ...tlsOptions };
  if (settings.proxyUrl !== undefined && !bypassProxy(url, settings.noProxy)) {
    const proxy = sanitizeHttpProxyUrl(settings.proxyUrl);
    if (proxy.url.protocol === 'socks5:' || proxy.url.protocol === 'socks5h:') {
      const socksProxyUrl = new URL(proxy.url);
      if (socksProxyUrl.protocol === 'socks5h:') {socksProxyUrl.protocol = 'socks5:';}
      return new Socks5ProxyAgent(socksProxyUrl, {
        allowH2: settings.enableHttp2,
        requestTls: tlsOptions,
        headers,
        ...(proxy.username === undefined ? {} : { username: proxy.username }),
        ...(proxy.password === undefined ? {} : { password: proxy.password }),
      });
    }
    return new ProxyAgent({
      uri: proxy.url.toString(),
      allowH2: settings.enableHttp2,
      requestTls: tlsOptions,
      headers,
      ...(proxy.token === undefined ? {} : { token: proxy.token }),
    });
  }
  if (settings.proxyUrl === undefined && settings.proxyFromEnvironment) {
    return new EnvHttpProxyAgent({
      allowH2: settings.enableHttp2,
      requestTls: tlsOptions,
      headers,
      ...(settings.noProxy === undefined ? {} : { noProxy: settings.noProxy }),
    });
  }
  return new Agent({ allowH2: settings.enableHttp2, connect });
}

export function transportSettings(
  config: HttpClientConfig | undefined,
  defaultEnableHttp2: boolean,
): TransportSettings {
  return Object.freeze({
    ...(config?.tlsConfig === undefined ? {} : { tlsConfig: config.tlsConfig }),
    ...(config?.proxyUrl === undefined ? {} : { proxyUrl: config.proxyUrl }),
    ...(config?.noProxy === undefined ? {} : { noProxy: config.noProxy }),
    proxyFromEnvironment: config?.proxyFromEnvironment ?? false,
    proxyConnectHeader: config?.proxyConnectHeader ?? Object.freeze({}),
    enableHttp2: config?.enableHttp2 ?? defaultEnableHttp2,
  });
}

export function oauthTransportSettings(config: HttpOAuth2Config, fallback: TransportSettings): TransportSettings {
  return Object.freeze({
    ...((config.tlsConfig ?? fallback.tlsConfig) === undefined ? {} : { tlsConfig: config.tlsConfig ?? fallback.tlsConfig }),
    ...((config.proxyUrl ?? fallback.proxyUrl) === undefined ? {} : { proxyUrl: config.proxyUrl ?? fallback.proxyUrl }),
    ...((config.noProxy ?? fallback.noProxy) === undefined ? {} : { noProxy: config.noProxy ?? fallback.noProxy }),
    proxyFromEnvironment: config.proxyFromEnvironment ?? fallback.proxyFromEnvironment,
    proxyConnectHeader: config.proxyConnectHeader ?? fallback.proxyConnectHeader,
    enableHttp2: fallback.enableHttp2,
  });
}

export function appendConfiguredHeaders(
  headers: Headers,
  configuration: Readonly<Record<string, HttpHeaderConfig>> | undefined,
  baseDirectory: string,
): Promise<void> {
  return (async () => {
    for (const [name, entry] of Object.entries(configuration ?? {})) {
      const values = [...entry.values, ...entry.secrets];
      for (const path of entry.files) {
        values.push((await readConfiguredValue(undefined, path, baseDirectory))!);
      }
      for (const value of values) {
        assertHeaderSafe(value, `http_config.http_headers.${name}`);
        headers.append(name, value);
      }
    }
  })();
}

export function jwtAssertion(config: HttpOAuth2Config, key: string): string {
  const algorithm = config.signatureAlgorithm;
  const header = {
    alg: algorithm,
    typ: 'JWT',
    ...(config.clientCertificateKeyId === undefined ? {} : { kid: config.clientCertificateKeyId }),
  };
  const now = Math.floor(Date.now() / 1_000);
  const claims = {
    ...config.claims,
    iss: config.issuer ?? config.clientId,
    sub: config.clientId,
    aud: config.audience ?? config.tokenUrl,
    iat: now,
    exp: now + 300,
    jti: randomUUID(),
  };
  const unsigned = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  let digest = 'RSA-SHA512';
  if (algorithm === 'RS256') {
    digest = 'RSA-SHA256';
  } else if (algorithm === 'RS384') {
    digest = 'RSA-SHA384';
  }
  const signer = createSign(digest);
  signer.update(unsigned);
  signer.end();
  return `${unsigned}.${signer.sign(createPrivateKey(key)).toString('base64url')}`;
}

export async function readHttpResponseText(response: Response, byteLimit: number): Promise<string> {
  if (!response.body) {return '';}
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let text = '';
  let remaining = Math.trunc(byteLimit);
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) {break;}
      const chunk = value.byteLength <= remaining ? value : value.subarray(0, remaining);
      text += decoder.decode(chunk, { stream: true });
      remaining -= chunk.byteLength;
    }
    return text + decoder.decode();
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export { HttpClient } from './http-client-class.js';
