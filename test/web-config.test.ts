import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from 'bcryptjs';
import { afterEach, describe, expect, test, vi } from 'vitest';

const webConfigMocks = vi.hoisted(() => ({
  stat: vi.fn(),
  compare: vi.fn(async (_password: string, _passwordHash: string) => false),
  getRounds: vi.fn((_passwordHash: string) => 4),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  webConfigMocks.stat.mockImplementation((...args: unknown[]) => (
    original.stat(...args as Parameters<typeof original.stat>)
  ));
  return {
    ...original,
    stat: (...args: Parameters<typeof original.stat>) => (
      webConfigMocks.stat(...args) as ReturnType<typeof original.stat>
    ),
  };
});

vi.mock('bcryptjs', async (importOriginal) => {
  const original = await importOriginal<typeof import('bcryptjs')>();
  webConfigMocks.compare.mockImplementation((password, passwordHash) => (
    original.compare(password, passwordHash) as Promise<boolean>
  ));
  webConfigMocks.getRounds.mockImplementation(original.getRounds);
  return { ...original, compare: webConfigMocks.compare, getRounds: webConfigMocks.getRounds };
});
import {
  authorizeBasicCredentials,
  clientCertificateAllowed,
  defaultPrometheusWebConfig,
  loadPrometheusWebConfig,
  PrometheusWebConfigManager,
  type ClientAuthType,
  type PrometheusWebConfig,
} from '../src/server/web-config.js';

const fixtureDirectory = fileURLToPath(new URL('./fixtures/', import.meta.url));
const certificatePath = join(fixtureDirectory, 'web-config-test-cert.pem');
const keyPath = join(fixtureDirectory, 'web-config-test-key.pem');
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  webConfigMocks.stat.mockClear();
  webConfigMocks.compare.mockClear();
  webConfigMocks.getRounds.mockClear();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-web-config-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function configFile(directory: string, content: string): Promise<string> {
  const path = join(directory, 'web.yml');
  await writeFile(path, content);
  return path;
}

function clientConfig(clientAuthType: ClientAuthType, clientAllowedSans: readonly string[] = []): PrometheusWebConfig {
  return { ...defaultPrometheusWebConfig, clientAuthType, clientAllowedSans };
}

describe('web configuration loading', () => {
  test('loads HTTP headers, basic auth hashes, rate limits, TLS settings, and watched files', async () => {
    const directory = await temporaryDirectory();
    const passwordHash = await hash('secret', 4);
    const path = await configFile(directory, [
      'tls_server_config:',
      `  cert_file: ${JSON.stringify(certificatePath)}`,
      `  key_file: ${JSON.stringify(keyPath)}`,
      `  client_ca_file: ${JSON.stringify(certificatePath)}`,
      '  client_auth_type: RequireAndVerifyClientCert',
      '  client_allowed_sans: [api.example.com]',
      '  min_version: TLS12',
      '  max_version: TLS13',
      '  cipher_suites: [TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256]',
      '  curve_preferences: [CurveP256, X25519]',
      '  prefer_server_cipher_suites: false',
      'http_server_config:',
      '  http2: false',
      '  headers:',
      '    Content-Security-Policy: "default-src self"',
      '    X-Frame-Options: sameorigin',
      '    X-Content-Type-Options: ""',
      'basic_auth_users:',
      `  prometheus: ${passwordHash}`,
      'rate_limit:',
      '  interval: 1m',
      '  burst: 12',
    ].join('\n'));

    const config = await loadPrometheusWebConfig(path);
    expect(config).toMatchObject({
      tlsEnabled: true,
      clientAuthType: 'RequireAndVerifyClientCert',
      clientAllowedSans: ['api.example.com'],
      http2: false,
      headers: { 'Content-Security-Policy': 'default-src self', 'X-Frame-Options': 'sameorigin' },
      basicAuthUsers: { prometheus: passwordHash },
      rateLimit: { intervalMs: 60_000, burst: 12 },
    });

    const manager = await PrometheusWebConfigManager.open(path);
    expect(manager.snapshot).toMatchObject({
      revision: 0,
      config,
      tlsOptions: {
        requestCert: true,
        rejectUnauthorized: false,
        honorCipherOrder: false,
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.3',
        ecdhCurve: 'P-256:X25519',
      },
      watchedFiles: [certificatePath, keyPath, certificatePath],
    });
    expect(manager.snapshot.tlsOptions?.ciphers).toContain('ECDHE-RSA-AES128-GCM-SHA256');
    expect(Object.isFrozen(manager.snapshot)).toBe(true);
    expect(Object.isFrozen(manager.snapshot.config.headers)).toBe(true);

    const unchanged = await manager.refreshIfChanged();
    expect(unchanged).toBe(manager.snapshot);
    expect(await manager.refreshIfChanged()).toBe(manager.snapshot);
  });

  test('uses defaults without a file and refreshes changed files atomically', async () => {
    const defaults = await PrometheusWebConfigManager.open(undefined);
    expect(defaults.path).toBeUndefined();
    expect(defaults.snapshot.config).toEqual(defaultPrometheusWebConfig);
    expect(await defaults.refreshIfChanged()).toBe(defaults.snapshot);

    const directory = await temporaryDirectory();
    const path = await configFile(directory, 'http_server_config:\n  http2: true\n');
    const manager = await PrometheusWebConfigManager.open(path);
    await writeFile(path, 'http_server_config:\n  http2: false\n');
    await new Promise((resolve) => setTimeout(resolve, 220));
    const [first, second] = await Promise.all([manager.refreshIfChanged(), manager.refreshIfChanged()]);
    expect(first).toBe(second);
    expect(first.revision).toBe(1);
    expect(first.config.http2).toBe(false);

    await writeFile(path, 'http_server_config:\n  http2: true\n');
    await new Promise((resolve) => setTimeout(resolve, 220));
    await expect(manager.refreshIfChanged((_previous, next) => {
      expect(next.revision).toBe(2);
      throw new Error('rejected by validation');
    })).rejects.toThrow('rejected by validation');
    expect(manager.snapshot.revision).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect((await manager.refreshIfChanged()).revision).toBe(2);
    await rm(path);
    await new Promise((resolve) => setTimeout(resolve, 220));
    await expect(manager.refreshIfChanged()).rejects.toThrow();
    expect(manager.snapshot.revision).toBe(2);
  });

  test('builds client-requesting TLS settings without a client CA', async () => {
    const directory = await temporaryDirectory();
    const path = await configFile(directory, [
      'tls_server_config:',
      `  cert_file: ${JSON.stringify(certificatePath)}`,
      `  key_file: ${JSON.stringify(keyPath)}`,
      '  client_auth_type: RequestClientCert',
    ].join('\n'));

    const manager = await PrometheusWebConfigManager.open(path);
    expect(manager.snapshot.tlsOptions).toMatchObject({ requestCert: true, rejectUnauthorized: false });
    expect(manager.snapshot.tlsOptions?.ca).toBeUndefined();
    expect(manager.snapshot.watchedFiles).toEqual([certificatePath, keyPath]);
  });

  test('loads inline TLS material and converts RSA and ChaCha cipher names', async () => {
    const directory = await temporaryDirectory();
    const cert = await readFile(certificatePath, 'utf8');
    const key = await readFile(keyPath, 'utf8');
    const path = await configFile(directory, [
      'tls_server_config:',
      `  cert: ${JSON.stringify(cert)}`,
      `  key: ${JSON.stringify(key)}`,
      `  client_ca: ${JSON.stringify(cert)}`,
      '  client_auth_type: NoClientCert',
      '  cipher_suites: [TLS_RSA_WITH_AES_128_GCM_SHA256, TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256]',
      '  curve_preferences: [P384]',
    ].join('\n'));
    const manager = await PrometheusWebConfigManager.open(path);
    expect(manager.snapshot.tlsOptions).toMatchObject({
      requestCert: false,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      ecdhCurve: 'P-384',
      ca: expect.any(Buffer),
    });
    expect(manager.snapshot.tlsOptions?.ciphers)
      .toBe('AES128-GCM-SHA256:ECDHE-RSA-CHACHA20-POLY1305');
    expect(manager.snapshot.watchedFiles).toEqual([]);
  });

  test('rejects unsupported and unavailable cipher suites and curves', async () => {
    const directory = await temporaryDirectory();
    const tlsPrefix = [
      'tls_server_config:',
      `  cert_file: ${JSON.stringify(certificatePath)}`,
      `  key_file: ${JSON.stringify(keyPath)}`,
    ];
    const invalidOptions: readonly [string, string][] = [
      ['  cipher_suites: [not-a-cipher]', 'Unsupported TLS cipher suite'],
      ['  cipher_suites: [TLS_ECDHE_RSA_WITH_FAKE_CIPHER]', 'is unavailable in this Node.js build'],
      ['  curve_preferences: [UnknownCurve]', 'Unsupported TLS curve'],
    ].map(([option, message]) => [[...tlsPrefix, option].join('\n'), message]);
    for (const [source, message] of invalidOptions) {
      const path = await configFile(directory, source);
      await expect(PrometheusWebConfigManager.open(path), source).rejects.toThrow(message);
    }
  });

  test('rethrows non-missing file signature errors', async () => {
    const directory = await temporaryDirectory();
    const path = await configFile(directory, 'http_server_config:\n  http2: true\n');
    webConfigMocks.stat.mockRejectedValueOnce(Object.assign(new Error('stat permission denied'), { code: 'EACCES' }));
    await expect(PrometheusWebConfigManager.open(path)).rejects.toThrow('stat permission denied');
  });

  test('rejects malformed schema, auth, TLS, HTTP headers, and rate-limit values', async () => {
    const directory = await temporaryDirectory();
    const invalidConfigurations: readonly [string, string][] = [
      ['extra: true', 'not a supported field'],
      ['tls_server_config: []', 'must be a mapping'],
      ['tls_server_config:\n  cert: 1', 'cert must be a string'],
      ['tls_server_config:\n  cert: cert\n  cert_file: file\n  key_file: key', 'not both'],
      ['tls_server_config:\n  cert: cert', 'configured together'],
      ['tls_server_config:\n  cert_file: file', 'configured together'],
      ['tls_server_config:\n  client_ca: ca', 'require a server certificate'],
      ['tls_server_config:\n  cert: cert\n  key: key\n  client_ca: ca\n  client_ca_file: ca.pem', 'must use client_ca or client_ca_file'],
      ['tls_server_config:\n  client_auth_type: Maybe', 'Unsupported tls_server_config.client_auth_type'],
      ['tls_server_config:\n  cert: cert\n  key: key\n  client_auth_type: RequireAndVerifyClientCert', 'client_ca_file is required'],
      ['tls_server_config:\n  cert: cert\n  key: key\n  client_allowed_sans: [api]', 'requires client authentication'],
      ['tls_server_config:\n  cert: cert\n  key: key\n  client_auth_type: RequestClientCert\n  client_allowed_sans: [api]', 'requires client_ca'],
      ['tls_server_config:\n  min_version: TLS20', 'must be one of TLS10'],
      ['tls_server_config:\n  min_version: TLS13\n  max_version: TLS12', 'must not be later'],
      ['tls_server_config:\n  prefer_server_cipher_suites: yes', 'must be a boolean'],
      ['tls_server_config:\n  cipher_suites: [""]', 'must be a non-empty string'],
      ['tls_server_config:\n  curve_preferences: X25519', 'curve_preferences must be a sequence'],
      ['tls_server_config:\n  unknown: 1', 'not a supported field'],
      ['http_server_config:\n  http2: yes', 'must be a boolean'],
      ['http_server_config:\n  headers:\n    X-Powered-By: app', 'cannot be configured'],
      ['http_server_config:\n  headers:\n    Content-Security-Policy: true', 'must be a string'],
      ['http_server_config:\n  headers:\n    X-Frame-Options: allowall', 'Invalid value for X-Frame-Options'],
      ['http_server_config:\n  headers:\n    Content-Security-Policy: "default-src\\nnone"', 'must not contain a line break'],
      ['http_server_config:\n  headers: []', 'must be a mapping'],
      ['basic_auth_users:\n  "bad:name": hash', 'invalid username'],
      ['basic_auth_users:\n  user: invalid', 'must be a bcrypt hash'],
      ['rate_limit:\n  interval: 1m', 'must define both interval and burst'],
      ['rate_limit:\n  interval: -1s\n  burst: 1', 'Invalid duration'],
      ['rate_limit:\n  interval: 1m\n  burst: -1', 'non-negative integer'],
      ['rate_limit:\n  interval: 1m\n  burst: 0', 'must be positive'],
      ['rate_limit:\n  interval: 1s\n  burst: 1\n  extra: true', 'not a supported field'],
    ];

    for (const [source, message] of invalidConfigurations) {
      const path = await configFile(directory, source);
      await expect(loadPrometheusWebConfig(path), source).rejects.toThrow(message);
    }
    const missingPath = join(directory, 'missing.yml');
    await expect(PrometheusWebConfigManager.open(missingPath)).rejects.toThrow();
  });
});

describe('basic web authentication', () => {
  test('shares concurrent checks for the same credentials', async () => {
    const users = { concurrent: await hash('secret', 4) };
    const credentials = { username: 'concurrent', password: 'secret' };
    webConfigMocks.compare.mockClear();
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      authorizeBasicCredentials(credentials, users)));
    expect(results).toEqual(Array(20).fill(true));
    expect(webConfigMocks.compare).toHaveBeenCalledTimes(1);
  });

  test('authorizes valid passwords and caches credential checks', async () => {
    const passwordHash = await hash('secret', 4);
    const users = Object.freeze({ user03: passwordHash });
    expect(await authorizeBasicCredentials(undefined, {})).toBe(true);
    expect(await authorizeBasicCredentials(undefined, users)).toBe(false);
    const credentials = { username: 'user03', password: 'secret' };
    expect(await authorizeBasicCredentials(credentials, users)).toBe(true);
    expect(await authorizeBasicCredentials(credentials, users)).toBe(true);
    const incorrectCredentials = { username: 'user03', password: 'wrong' };
    expect(
      await authorizeBasicCredentials(incorrectCredentials, users),
    ).toBe(false);
    const missingUserCredentials = { username: 'missing', password: 'secret' };
    expect(
      await authorizeBasicCredentials(missingUserCredentials, users),
    ).toBe(false);
    const longPasswordCredentials = {
      username: 'user03',
      password: 'x'.repeat(73),
    };
    const longPasswordUsers = { user03: await hash('x', 4) };
    expect(
      await authorizeBasicCredentials(
        longPasswordCredentials,
        longPasswordUsers,
      ),
    ).toBe(false);
  });

  test('handles bcrypt failures and expires cached credentials', async () => {
    const directory = await temporaryDirectory();
    const passwordHash = await hash('secret', 4);
    webConfigMocks.getRounds.mockImplementationOnce(() => { throw new Error('bcrypt parser failed'); });
    const malformedHashPath = await configFile(directory, [
      'basic_auth_users:', `  parser-user: ${passwordHash}`,
    ].join('\n'));
    await expect(loadPrometheusWebConfig(malformedHashPath)).rejects.toThrow('must be a valid bcrypt hash');

    const compareUser = 'compare-failure-user';
    webConfigMocks.compare.mockRejectedValueOnce(new Error('bcrypt worker failed'));
    await expect(authorizeBasicCredentials(
      { username: compareUser, password: 'secret' }, { [compareUser]: passwordHash },
    )).resolves.toBe(false);

    const expiringCredentials = { username: 'expiring-user', password: 'secret' };
    const expiringUsers = { [expiringCredentials.username]: passwordHash };
    webConfigMocks.compare.mockClear();
    await expect(authorizeBasicCredentials(expiringCredentials, expiringUsers)).resolves.toBe(true);
    expect(webConfigMocks.compare).toHaveBeenCalledTimes(1);
    const now = Date.now();
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
    const refreshed = authorizeBasicCredentials(expiringCredentials, expiringUsers);
    dateNow.mockRestore();
    await expect(refreshed).resolves.toBe(true);
    expect(webConfigMocks.compare).toHaveBeenCalledTimes(2);
  });

  test('bounds the cache of successful basic-auth checks', async () => {
    const passwordHash = await hash('secret', 4);
    const users = Object.fromEntries(Array.from({ length: 2_052 }, (_, index) => ['user-' + index, passwordHash]));
    const compare = webConfigMocks.compare.getMockImplementation();
    webConfigMocks.compare.mockResolvedValue(true);
    const authenticate = (username: string) => authorizeBasicCredentials(
      { username, password: 'secret' },
      users,
    );
    try {
      for (let index = 0; index < 2_052; index += 1) {
        expect(await authenticate('user-' + index)).toBe(true);
      }
      expect(webConfigMocks.compare).toHaveBeenCalledTimes(2_052);
      await expect(authenticate('user-0')).resolves.toBe(true);
      expect(webConfigMocks.compare).toHaveBeenCalledTimes(2_053);
    } finally {
      if (compare) {webConfigMocks.compare.mockImplementation(compare);}
    }
  }, 30_000);
});

describe('client certificate policy', () => {
  const certificate = { raw: Buffer.from('certificate'), subjectaltname: 'DNS:api.example.com, URI:spiffe://cluster/service' };
  const noCertificate = {};

  test('enforces all certificate request and verification modes', () => {
    expect(clientCertificateAllowed(clientConfig('NoClientCert'), noCertificate, false)).toBe(true);
    expect(clientCertificateAllowed(clientConfig('RequestClientCert'), noCertificate, false)).toBe(true);
    expect(clientCertificateAllowed(clientConfig('RequestClientCert'), certificate, false)).toBe(true);
    expect(clientCertificateAllowed(clientConfig('RequireAnyClientCert'), noCertificate, true)).toBe(false);
    expect(clientCertificateAllowed(clientConfig('RequireAnyClientCert'), certificate, false)).toBe(true);
    expect(clientCertificateAllowed(clientConfig('VerifyClientCertIfGiven'), noCertificate, false)).toBe(true);
    expect(clientCertificateAllowed(clientConfig('VerifyClientCertIfGiven'), certificate, false)).toBe(false);
    expect(clientCertificateAllowed(clientConfig('VerifyClientCertIfGiven'), certificate, true)).toBe(true);
    expect(clientCertificateAllowed(clientConfig('RequireAndVerifyClientCert'), noCertificate, true)).toBe(false);
    expect(clientCertificateAllowed(clientConfig('RequireAndVerifyClientCert'), certificate, false)).toBe(false);
    expect(clientCertificateAllowed(clientConfig('RequireAndVerifyClientCert'), certificate, true)).toBe(true);
  });

  test('matches allowed subject alternative names across comma-delimited SANs', () => {
    const config = clientConfig('RequireAndVerifyClientCert', ['api.example.com', 'spiffe://cluster/service']);
    expect(clientCertificateAllowed(config, certificate, true)).toBe(true);
    expect(clientCertificateAllowed(clientConfig('RequireAndVerifyClientCert', ['other.example.com']), certificate, true))
      .toBe(false);
    expect(clientCertificateAllowed(clientConfig('NoClientCert', ['api.example.com']), noCertificate, true)).toBe(false);
    expect(clientCertificateAllowed(clientConfig('NoClientCert', ['other.example.com']), certificate, true)).toBe(false);
    expect(clientCertificateAllowed(clientConfig('NoClientCert', ['api.example.com']), certificate, true)).toBe(true);
    expect(clientCertificateAllowed(clientConfig('RequireAndVerifyClientCert', ['api.example.com']), {
      raw: Buffer.from('certificate'),
    }, true)).toBe(false);
  });
});

