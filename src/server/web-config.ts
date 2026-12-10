import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createSecureContext, getCiphers, type SecureContextOptions, type TlsOptions } from 'node:tls';
import { compare, getRounds, truncates } from 'bcryptjs';
import { parse as parseYaml } from 'yaml';
import { parseDuration } from '../util/duration.js';

export type ClientAuthType =
  | 'NoClientCert'
  | 'RequestClientCert'
  | 'RequireAnyClientCert'
  | 'VerifyClientCertIfGiven'
  | 'RequireAndVerifyClientCert';

export type PrometheusWebConfig = Readonly<{
  tlsEnabled: boolean;
  clientAuthType: ClientAuthType;
  clientAllowedSans: readonly string[];
  http2: boolean;
  headers: Readonly<Record<string, string>>;
  basicAuthUsers: Readonly<Record<string, string>>;
  rateLimit: Readonly<{ intervalMs: number; burst: number }>;
}>;

export const defaultPrometheusWebConfig: PrometheusWebConfig = Object.freeze({
  tlsEnabled: false,
  clientAuthType: 'NoClientCert',
  clientAllowedSans: Object.freeze([]),
  http2: true,
  headers: Object.freeze({}),
  basicAuthUsers: Object.freeze({}),
  rateLimit: Object.freeze({ intervalMs: 0, burst: 0 }),
});

export type PrometheusWebServerTlsOptions = SecureContextOptions & Pick<
  TlsOptions,
  'requestCert' | 'rejectUnauthorized' | 'honorCipherOrder'
>;

export type PrometheusWebConfigSnapshot = Readonly<{
  revision: number;
  config: PrometheusWebConfig;
  tlsOptions: PrometheusWebServerTlsOptions | undefined;
  watchedFiles: readonly string[];
}>;

const headerValues: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'Content-Security-Policy': Object.freeze([]),
  'X-Frame-Options': Object.freeze(['deny', 'sameorigin']),
  'X-Content-Type-Options': Object.freeze(['nosniff']),
  'X-XSS-Protection': Object.freeze([]),
  'Strict-Transport-Security': Object.freeze([]),
});

const dummyBcryptHash = '$2y$10$QOauhQNbBCuQDKes6eFzPeMqBSjb7Mr5DUmpZ/VcEd00UAV/LDeSi';
const bcryptHashPattern = /^\$2[aby]\$(?:0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{53}$/u;

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function assertKeys(record: Readonly<Record<string, unknown>>, allowed: readonly string[], context: string): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(record).find((key) => !allowedSet.has(key));
  if (unknown) {throw new TypeError(`${context}.${unknown} is not a supported field`);}
}

function optionalString(record: Readonly<Record<string, unknown>>, key: string, context: string): string | undefined {
  const value = record[key];
  if (value === undefined) {return undefined;}
  if (typeof value !== 'string') {throw new TypeError(`${context}.${key} must be a string`);}
  return value;
}

function optionalBoolean(record: Readonly<Record<string, unknown>>, key: string, fallback: boolean, context: string): boolean {
  const value = record[key];
  if (value === undefined) {return fallback;}
  if (typeof value !== 'boolean') {throw new TypeError(`${context}.${key} must be a boolean`);}
  return value;
}

function stringSequence(value: unknown, context: string): readonly string[] {
  if (!Array.isArray(value)) {throw new TypeError(`${context} must be a sequence`);}
  return Object.freeze(value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.length === 0) {throw new TypeError(`${context}[${index}] must be a non-empty string`);}
    return entry;
  }));
}

function parseClientAuthType(value: string | undefined): ClientAuthType {
  const type = value ?? 'NoClientCert';
  if (type === 'NoClientCert' || type === 'RequestClientCert' || type === 'RequireAnyClientCert'
    || type === 'VerifyClientCertIfGiven' || type === 'RequireAndVerifyClientCert') {return type;}
  throw new TypeError(`Unsupported tls_server_config.client_auth_type ${JSON.stringify(type)}`);
}

function parseHeaders(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) {return Object.freeze({});}
  const source = asRecord(value, 'http_server_config.headers');
  const result: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(source)) {
    const accepted = headerValues[name];
    if (!accepted) {throw new TypeError(`HTTP header ${JSON.stringify(name)} cannot be configured`);}
    if (typeof headerValue !== 'string') {throw new TypeError(`http_server_config.headers.${name} must be a string`);}
    if (accepted.length > 0 && headerValue !== '' && !accepted.includes(headerValue)) {
      throw new TypeError(`Invalid value for ${name}; expected ${accepted.map((entry) => JSON.stringify(entry)).join(' or ')}`);
    }
    if (/[\r\n]/u.test(headerValue)) {throw new TypeError(`http_server_config.headers.${name} must not contain a line break`);}
    if (headerValue !== '') {result[name] = headerValue;}
  }
  return Object.freeze(result);
}

function parseUsers(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) {return Object.freeze({});}
  const source = asRecord(value, 'basic_auth_users');
  const users = Object.create(null) as Record<string, string>;
  for (const [username, hashValue] of Object.entries(source)) {
    if (username.length === 0 || username.includes(':') || /[\r\n]/u.test(username)) {
      throw new TypeError(`basic_auth_users contains an invalid username ${JSON.stringify(username)}`);
    }
    if (typeof hashValue !== 'string' || !bcryptHashPattern.test(hashValue)) {
      throw new TypeError(`basic_auth_users.${username} must be a bcrypt hash`);
    }
    try {
      getRounds(hashValue);
    } catch (error) {
      throw new TypeError(`basic_auth_users.${username} must be a valid bcrypt hash`, { cause: error });
    }
    users[username] = hashValue;
  }
  return Object.freeze(users);
}

function parseRateLimit(value: unknown): Readonly<{ intervalMs: number; burst: number }> {
  if (value === undefined) {return Object.freeze({ intervalMs: 0, burst: 0 });}
  const source = asRecord(value, 'rate_limit');
  assertKeys(source, ['interval', 'burst'], 'rate_limit');
  const interval = optionalString(source, 'interval', 'rate_limit');
  const burstValue = source.burst;
  if (interval === undefined || burstValue === undefined) {
    throw new TypeError('rate_limit must define both interval and burst');
  }
  const intervalMs = parseDuration(interval);
  if (typeof burstValue !== 'number' || !Number.isSafeInteger(burstValue) || burstValue < 0) {
    throw new TypeError('rate_limit.burst must be a non-negative integer');
  }
  if (intervalMs > 0 && burstValue === 0) {throw new TypeError('rate_limit.burst must be positive when rate limiting is enabled');}
  return Object.freeze({ intervalMs, burst: burstValue });
}

type ParsedTlsConfiguration = Readonly<{
  enabled: boolean;
  clientAuthType: ClientAuthType;
  clientAllowedSans: readonly string[];
  source: Readonly<Record<string, unknown>> | undefined;
}>;

const tlsServerConfigKeys = [
  'cert', 'key', 'cert_file', 'key_file', 'client_auth_type', 'client_ca', 'client_ca_file',
  'client_allowed_sans', 'min_version', 'max_version', 'cipher_suites',
  'prefer_server_cipher_suites', 'curve_preferences',
];

function validateTlsServerMaterial(tls: Readonly<Record<string, unknown>>): boolean {
  const cert = optionalString(tls, 'cert', 'tls_server_config');
  const key = optionalString(tls, 'key', 'tls_server_config');
  const certFile = optionalString(tls, 'cert_file', 'tls_server_config');
  const keyFile = optionalString(tls, 'key_file', 'tls_server_config');
  const hasInlineMaterial = cert !== undefined || key !== undefined;
  const hasFileMaterial = certFile !== undefined || keyFile !== undefined;
  if (hasInlineMaterial && hasFileMaterial) {
    throw new TypeError('tls_server_config must use cert/key or cert_file/key_file, not both');
  }
  if (hasInlineMaterial && (cert === undefined || key === undefined)) {
    throw new TypeError('tls_server_config.cert and key must be configured together');
  }
  if (hasFileMaterial && (certFile === undefined || keyFile === undefined)) {
    throw new TypeError('tls_server_config.cert_file and key_file must be configured together');
  }
  return hasInlineMaterial || hasFileMaterial;
}

function parseTlsClientPolicy(
  tls: Readonly<Record<string, unknown>>,
  tlsEnabled: boolean,
): Readonly<{ clientAuthType: ClientAuthType; clientAllowedSans: readonly string[] }> {
  const clientCa = optionalString(tls, 'client_ca', 'tls_server_config');
  const clientCaFile = optionalString(tls, 'client_ca_file', 'tls_server_config');
  if (clientCa !== undefined && clientCaFile !== undefined) {
    throw new TypeError('tls_server_config must use client_ca or client_ca_file, not both');
  }
  if ((clientCa !== undefined || clientCaFile !== undefined) && !tlsEnabled) {
    throw new TypeError('tls_server_config client CA settings require a server certificate and key');
  }
  const clientAuthType = parseClientAuthType(optionalString(tls, 'client_auth_type', 'tls_server_config'));
  const requiresCa = clientAuthType === 'RequireAndVerifyClientCert' || clientAuthType === 'VerifyClientCertIfGiven';
  if (requiresCa && clientCa === undefined && clientCaFile === undefined) {
    throw new TypeError(`tls_server_config.client_ca_file is required for ${clientAuthType}`);
  }
  const clientAllowedSans = tls.client_allowed_sans === undefined
    ? Object.freeze([])
    : stringSequence(tls.client_allowed_sans, 'tls_server_config.client_allowed_sans');
  if (clientAllowedSans.length > 0 && clientAuthType === 'NoClientCert') {
    throw new TypeError('tls_server_config.client_allowed_sans requires client authentication');
  }
  if (clientAllowedSans.length > 0 && clientCa === undefined && clientCaFile === undefined) {
    throw new TypeError('tls_server_config.client_allowed_sans requires client_ca or client_ca_file');
  }
  return { clientAuthType, clientAllowedSans };
}

function validateTlsVersionSettings(tls: Readonly<Record<string, unknown>>): void {
  const minVersion = optionalString(tls, 'min_version', 'tls_server_config');
  const maxVersion = optionalString(tls, 'max_version', 'tls_server_config');
  const supportedVersions = new Set(['TLS10', 'TLS11', 'TLS12', 'TLS13']);
  for (const [name, version] of [['min_version', minVersion], ['max_version', maxVersion]] as const) {
    if (version !== undefined && !supportedVersions.has(version)) {
      throw new TypeError(`tls_server_config.${name} must be one of TLS10, TLS11, TLS12, or TLS13`);
    }
  }
  const versionOrder = ['TLS10', 'TLS11', 'TLS12', 'TLS13'];
  if (minVersion && maxVersion && versionOrder.indexOf(minVersion) > versionOrder.indexOf(maxVersion)) {
    throw new TypeError('tls_server_config.min_version must not be later than max_version');
  }
}

function parseTlsConfiguration(value: unknown): ParsedTlsConfiguration {
  if (value === undefined) {
    return { enabled: false, clientAuthType: 'NoClientCert', clientAllowedSans: Object.freeze([]), source: undefined };
  }
  const tls = asRecord(value, 'tls_server_config');
  assertKeys(tls, tlsServerConfigKeys, 'tls_server_config');
  const enabled = validateTlsServerMaterial(tls);
  const clientPolicy = parseTlsClientPolicy(tls, enabled);
  validateTlsVersionSettings(tls);
  if (tls.prefer_server_cipher_suites !== undefined && typeof tls.prefer_server_cipher_suites !== 'boolean') {
    throw new TypeError('tls_server_config.prefer_server_cipher_suites must be a boolean');
  }
  if (tls.cipher_suites !== undefined) {stringSequence(tls.cipher_suites, 'tls_server_config.cipher_suites');}
  if (tls.curve_preferences !== undefined) {stringSequence(tls.curve_preferences, 'tls_server_config.curve_preferences');}
  return { ...clientPolicy, enabled, source: tls };
}

function parseHttpServerConfiguration(value: unknown): Readonly<{
  http2: boolean;
  headers: Readonly<Record<string, string>>;
}> {
  if (value === undefined) {
    return { http2: true, headers: Object.freeze({}) };
  }
  const http = asRecord(value, 'http_server_config');
  assertKeys(http, ['http2', 'headers'], 'http_server_config');
  return {
    http2: optionalBoolean(http, 'http2', true, 'http_server_config'),
    headers: parseHeaders(http.headers),
  };
}

function parseConfig(value: unknown): Readonly<{
  config: PrometheusWebConfig;
  tlsSource: Readonly<Record<string, unknown>> | undefined;
}> {
  const root = value === undefined || value === null ? {} : asRecord(value, 'web configuration');
  assertKeys(root, ['tls_server_config', 'http_server_config', 'basic_auth_users', 'rate_limit'], 'web configuration');
  const tls = parseTlsConfiguration(root.tls_server_config);
  const http = parseHttpServerConfiguration(root.http_server_config);
  return Object.freeze({
    config: Object.freeze({
      tlsEnabled: tls.enabled,
      clientAuthType: tls.clientAuthType,
      clientAllowedSans: tls.clientAllowedSans,
      http2: http.http2,
      headers: http.headers,
      basicAuthUsers: parseUsers(root.basic_auth_users),
      rateLimit: parseRateLimit(root.rate_limit),
    }),
    tlsSource: tls.source,
  });
}

function cipherName(value: string): string {
  const suite = value.replace(/^TLS_/u, '');
  const matched = suite.match(/^(ECDHE_(?:RSA|ECDSA)|RSA)_WITH_(.+)$/u);
  if (!matched?.[1] || !matched[2]) {throw new TypeError(`Unsupported TLS cipher suite ${JSON.stringify(value)}`);}
  const keyExchange = matched[1] === 'RSA' ? '' : `${matched[1].replace('_', '-')}-`;
  let cipher = matched[2];
  if (cipher === 'CHACHA20_POLY1305_SHA256') {cipher = 'CHACHA20-POLY1305';}
  else {cipher = cipher.replace(/^AES_(\d+)_/u, 'AES$1-').replaceAll('_', '-');}
  const name = `${keyExchange}${cipher}`;
  if (!getCiphers().includes(name.toLowerCase())) {throw new TypeError(`TLS cipher suite ${JSON.stringify(value)} is unavailable in this Node.js build`);}
  return name;
}

function curveName(value: string): string {
  const names: Readonly<Record<string, string>> = {
    CurveP256: 'P-256',
    CurveP384: 'P-384',
    CurveP521: 'P-521',
    X25519: 'X25519',
    P256: 'P-256',
    P384: 'P-384',
    P521: 'P-521',
  };
  const name = names[value];
  if (!name) {throw new TypeError(`Unsupported TLS curve ${JSON.stringify(value)}`);}
  return name;
}

async function readMaterial(inline: string | undefined, file: string | undefined): Promise<Buffer | undefined> {
  if (inline !== undefined) {return Buffer.from(inline);}
  if (file !== undefined) {return readFile(resolve(file));}
  return undefined;
}

async function buildTlsOptions(
  config: PrometheusWebConfig,
  source: Readonly<Record<string, unknown>> | undefined,
): Promise<PrometheusWebServerTlsOptions | undefined> {
  if (!config.tlsEnabled || !source) {return undefined;}
  const cert = await readMaterial(optionalString(source, 'cert', 'tls_server_config'), optionalString(source, 'cert_file', 'tls_server_config'));
  const key = await readMaterial(optionalString(source, 'key', 'tls_server_config'), optionalString(source, 'key_file', 'tls_server_config'));
  const ca = await readMaterial(optionalString(source, 'client_ca', 'tls_server_config'), optionalString(source, 'client_ca_file', 'tls_server_config'));
  const cipherSuites = source.cipher_suites === undefined ? [] : stringSequence(source.cipher_suites, 'tls_server_config.cipher_suites');
  const curves = source.curve_preferences === undefined ? [] : stringSequence(source.curve_preferences, 'tls_server_config.curve_preferences');
  const versions: Readonly<Record<string, string>> = {
    TLS10: 'TLSv1',
    TLS11: 'TLSv1.1',
    TLS12: 'TLSv1.2',
    TLS13: 'TLSv1.3',
  };
  const minVersion = optionalString(source, 'min_version', 'tls_server_config') ?? 'TLS12';
  const maxVersion = optionalString(source, 'max_version', 'tls_server_config') ?? 'TLS13';
  const requestCert = config.clientAuthType !== 'NoClientCert' || config.clientAllowedSans.length > 0;
  const options: PrometheusWebServerTlsOptions = {
    cert,
    key,
    ...(ca === undefined ? {} : { ca }),
    minVersion: versions[minVersion] as TlsOptions['minVersion'],
    maxVersion: versions[maxVersion] as TlsOptions['maxVersion'],
    ...(cipherSuites.length === 0 ? {} : { ciphers: cipherSuites.map(cipherName).join(':') }),
    ...(curves.length === 0 ? {} : { ecdhCurve: curves.map(curveName).join(':') }),
    requestCert,
    // Client policies are enforced after the handshake so all five Go policy
    // modes retain their distinct optional/required certificate behavior.
    rejectUnauthorized: false,
    honorCipherOrder: source.prefer_server_cipher_suites !== false,
  };
  const { requestCert: _requestCert, rejectUnauthorized: _rejectUnauthorized, honorCipherOrder: _honorCipherOrder, ...secureContextOptions } = options;
  createSecureContext(secureContextOptions);
  return Object.freeze(options);
}

async function loadSnapshot(path: string | undefined, revision: number): Promise<PrometheusWebConfigSnapshot> {
  let parsed: ReturnType<typeof parseConfig>;
  if (path === undefined) {parsed = parseConfig(undefined);}
  else {
    const source = await readFile(path, 'utf8');
    parsed = parseConfig(parseYaml(source));
  }
  const tlsOptions = await buildTlsOptions(parsed.config, parsed.tlsSource);
  const watchedFiles = parsed.tlsSource ? [
    parsed.tlsSource.cert_file,
    parsed.tlsSource.key_file,
    parsed.tlsSource.client_ca_file,
  ].filter((file): file is string => typeof file === 'string').map((file) => resolve(file)) : [];
  return Object.freeze({ revision, config: parsed.config, tlsOptions, watchedFiles: Object.freeze(watchedFiles) });
}

async function fileSignature(path: string): Promise<string> {
  try {
    const metadata = await stat(path, { bigint: true });
    return `${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {return 'missing';}
    throw error;
  }
}

function configFiles(path: string | undefined, snapshot: PrometheusWebConfigSnapshot): readonly string[] {
  const files = new Set<string>();
  if (path) {files.add(path);}
  snapshot.watchedFiles.forEach((file) => files.add(file));
  return [...files].sort();
}

async function signature(paths: readonly string[]): Promise<string> {
  const parts = await Promise.all(paths.map(async (path) => `${path}\u0000${await fileSignature(path)}`));
  return parts.join('\u0001');
}

export async function loadPrometheusWebConfig(path: string): Promise<PrometheusWebConfig> {
  const snapshot = await loadSnapshot(resolve(path), 0);
  return snapshot.config;
}

export class PrometheusWebConfigManager {
  readonly path: string | undefined;
  private currentSnapshot: PrometheusWebConfigSnapshot;
  private currentSignature: string;
  private refreshOperation: Promise<PrometheusWebConfigSnapshot> | undefined;
  private lastCheckAt = 0;

  private constructor(path: string | undefined, snapshot: PrometheusWebConfigSnapshot, fileState: string) {
    this.path = path;
    this.currentSnapshot = snapshot;
    this.currentSignature = fileState;
  }

  static async open(path: string | undefined): Promise<PrometheusWebConfigManager> {
    const resolvedPath = path ? resolve(path) : undefined;
    const snapshot = await loadSnapshot(resolvedPath, 0);
    const fileState = await signature(configFiles(resolvedPath, snapshot));
    return new PrometheusWebConfigManager(resolvedPath, snapshot, fileState);
  }

  get snapshot(): PrometheusWebConfigSnapshot {
    return this.currentSnapshot;
  }

  async refreshIfChanged(
    validate?: (previous: PrometheusWebConfigSnapshot, next: PrometheusWebConfigSnapshot) => void,
  ): Promise<PrometheusWebConfigSnapshot> {
    if (this.refreshOperation) {return this.refreshOperation;}
    const operation = (async (): Promise<PrometheusWebConfigSnapshot> => {
      if (!this.path) {return this.currentSnapshot;}
      const now = Date.now();
      if (now - this.lastCheckAt < 200) {return this.currentSnapshot;}
      this.lastCheckAt = now;
      const currentFiles = configFiles(this.path, this.currentSnapshot);
      const currentSignature = await signature(currentFiles);
      if (currentSignature === this.currentSignature) {return this.currentSnapshot;}
      const nextSnapshot = await loadSnapshot(this.path, this.currentSnapshot.revision + 1);
      const nextSignature = await signature(configFiles(this.path, nextSnapshot));
      validate?.(this.currentSnapshot, nextSnapshot);
      this.currentSignature = nextSignature;
      this.currentSnapshot = nextSnapshot;
      return nextSnapshot;
    })();
    this.refreshOperation = operation;
    try {
      return await operation;
    } finally {
      this.refreshOperation = undefined;
    }
  }
}

export type WebBasicAuthCredentials = Readonly<{ username: string; password: string }>;

const authCache = new Map<string, Readonly<{ authorized: boolean; expiresAt: number }>>();
let bcryptQueue: Promise<void> = Promise.resolve();

async function compareBcrypt(password: string, hash: string): Promise<boolean> {
  const previous = bcryptQueue;
  let release!: () => void;
  bcryptQueue = new Promise<void>((resolvePromise) => { release = resolvePromise; });
  await previous;
  try {
    return await compare(password, hash);
  } finally {
    release();
  }
}

export async function authorizeBasicCredentials(
  credentials: WebBasicAuthCredentials | undefined,
  users: Readonly<Record<string, string>>,
): Promise<boolean> {
  if (Object.keys(users).length === 0) {return true;}
  if (!credentials) {return false;}
  const hash = users[credentials.username] ?? dummyBcryptHash;
  const cacheKey = createHash('sha256')
    .update(JSON.stringify([credentials.username, hash, credentials.password]))
    .digest('hex');
  const now = Date.now();
  const cached = authCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    authCache.delete(cacheKey);
    authCache.set(cacheKey, cached);
    return cached.authorized && Object.hasOwn(users, credentials.username);
  }
  if (cached) {authCache.delete(cacheKey);}
  const matches = await compareBcrypt(credentials.password, hash).catch(() => false);
  const authorized = matches && !truncates(credentials.password) && Object.hasOwn(users, credentials.username);
  authCache.set(cacheKey, Object.freeze({ authorized, expiresAt: now + 30_000 }));
  while (authCache.size > 2_048) {
    const oldest = authCache.keys().next().value;
    authCache.delete(oldest!);
  }
  return authorized;
}

export function clientCertificateAllowed(
  config: PrometheusWebConfig,
  certificate: Readonly<{
    raw?: Buffer;
    subjectaltname?: string;
  }>,
  authorized: boolean,
): boolean {
  const hasCertificate = certificate.raw !== undefined;
  switch (config.clientAuthType) {
    case 'NoClientCert':
      if (config.clientAllowedSans.length === 0) {return true;}
      break;
    case 'RequestClientCert':
      if (!hasCertificate) {return true;}
      break;
    case 'RequireAnyClientCert':
      if (!hasCertificate) {return false;}
      break;
    case 'VerifyClientCertIfGiven':
      if (!hasCertificate) {return true;}
      if (!authorized) {return false;}
      break;
    case 'RequireAndVerifyClientCert':
      if (!hasCertificate || !authorized) {return false;}
      break;
  }
  if (!hasCertificate && config.clientAllowedSans.length > 0) {return false;}
  if (config.clientAllowedSans.length === 0) {return true;}
  const sans = new Set((certificate.subjectaltname ?? '').split(/,\s*/u)
    .map((value) => value.replace(/^[^:]+:/u, '').trim())
    .filter(Boolean));
  return config.clientAllowedSans.some((allowed) => sans.has(allowed));
}
