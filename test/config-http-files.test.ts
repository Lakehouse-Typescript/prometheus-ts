import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { loadPrometheusConfig } from '../src/config/index.js';
import { resolveHttpClientFiles } from '../src/config/config-http-files.js';
import type { HttpClientConfig } from '../src/config/config-runtime-types.js';

const base: HttpClientConfig = {
  followRedirects: true, proxyFromEnvironment: false,
  proxyConnectHeader: {}, httpHeaders: {},
};

test('resolves configured file paths relative to the configuration', () => {
  const directory = resolve('/config');
  const tlsConfig = {
    caFile: 'tls/ca.pem', certFile: 'tls/cert.pem', keyFile: 'tls/key.pem',
    insecureSkipVerify: false,
  } as const;
  const config: HttpClientConfig = {
    ...base,
    basicAuth: { usernameFile: 'user', passwordFile: 'password' },
    authorization: { type: 'Bearer', credentialsFile: 'credentials' },
    bearerTokenFile: 'token', tlsConfig,
    oauth2: {
      clientId: 'client', grantType: 'client_credentials',
      clientSecretFile: 'client-secret',
      clientCertificateKeyFile: 'signing-key',
      signatureAlgorithm: 'RS256', claims: {}, scopes: [],
      tokenUrl: 'https://example.com/token', endpointParams: {}, tlsConfig,
    },
    httpHeaders: {
      'X-Example': {
        values: ['value'], secrets: [], files: ['header', '/abs'],
      },
    },
  };
  const resolved = resolveHttpClientFiles(config, directory);
  const expectedTls = {
    ...tlsConfig, caFile: resolve(directory, 'tls/ca.pem'),
    certFile: resolve(directory, 'tls/cert.pem'),
    keyFile: resolve(directory, 'tls/key.pem'),
  };
  expect(resolved).toMatchObject({
    basicAuth: {
      usernameFile: resolve(directory, 'user'),
      passwordFile: resolve(directory, 'password'),
    },
    authorization: { credentialsFile: resolve(directory, 'credentials') },
    bearerTokenFile: resolve(directory, 'token'), tlsConfig: expectedTls,
    oauth2: {
      clientSecretFile: resolve(directory, 'client-secret'),
      clientCertificateKeyFile: resolve(directory, 'signing-key'),
      tlsConfig: expectedTls,
    },
    httpHeaders: {
      'X-Example': { files: [resolve(directory, 'header'), '/abs'] },
    },
  });
  expect(config.tlsConfig?.caFile).toBe('tls/ca.pem');
  expect(Object.isFrozen(resolved.httpHeaders['X-Example']?.files)).toBe(true);
});

test('preserves inline configuration and optional fields', () => {
  const config: HttpClientConfig = {
    ...base, basicAuth: { username: 'user' },
    authorization: { type: 'Bearer' },
    tlsConfig: { ca: 'inline', insecureSkipVerify: false },
  };
  expect(resolveHttpClientFiles(config, '/config')).toEqual(config);
  expect(resolveHttpClientFiles(base, '/config')).toEqual(base);
});

test('keeps inline OAuth credentials and TLS settings unchanged', () => {
  const config: HttpClientConfig = {
    ...base,
    oauth2: {
      clientId: 'client', clientSecret: 'secret',
      grantType: 'client_credentials',
      signatureAlgorithm: 'RS256', claims: {}, scopes: [],
      tokenUrl: 'https://example.com/token',
      endpointParams: {},
    },
  };
  const resolved = resolveHttpClientFiles(config, '/config');
  expect(resolved).toEqual(config);
  expect(Object.isFrozen(resolved.oauth2)).toBe(true);
});

test('resolves remote client files alongside clients without files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-config-files-'));
  try {
    const path = join(directory, 'prometheus.yml');
    await writeFile(path, [
      'remote_write:', '  - url: https://write.example',
      '    bearer_token_file: write-token',
      '  - url: https://other-write.example',
      'remote_read:', '  - url: https://read.example',
      '    bearer_token_file: read-token',
      '  - url: https://other-read.example', '',
    ].join('\n'));
    const config = await loadPrometheusConfig(path);
    expect(config.remoteWriteConfigs[0]?.httpConfig?.bearerTokenFile)
      .toBe(join(directory, 'write-token'));
    expect(config.remoteReadConfigs[0]?.httpConfig?.bearerTokenFile)
      .toBe(join(directory, 'read-token'));
    expect(config.remoteWriteConfigs[1]?.httpConfig).toBeUndefined();
    expect(config.remoteReadConfigs[1]?.httpConfig).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
