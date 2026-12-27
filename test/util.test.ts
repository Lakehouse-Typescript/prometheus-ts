import { createServer, type Server } from 'node:http';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { afterEach, describe, expect, test } from 'vitest';
import {
  formatDuration,
  parseDuration,
  parseTimestamp,
} from '../src/util/duration.js';
import { resolveFilePatterns } from '../src/util/glob.js';
import {
  HttpClient,
  readHttpResponseText,
  sanitizeHttpProxyUrl,
  shouldBypassHttpProxy,
} from '../src/util/http-client.js';
import {
  readField,
  readLengthDelimited,
  readSafeInt64,
  readString,
  readVarint,
  requireWireType,
  skipField,
  type ProtobufCursor,
} from '../src/util/protobuf.js';
import { compilePrometheusRegex, matchesPrometheusRegex, replacePrometheusRegex } from '../src/util/prometheus-regex.js';
import type { HttpClientConfig } from '../src/config/index.js';

const temporaryDirectories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolveClose, reject) => {
    server.close((error) => error ? reject(error) : resolveClose());
  })));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('durations and timestamps', () => {
  test('parses compound units like model.ParseDuration and rejects invalid inputs', () => {
    expect(parseDuration('1y2w3d4h5m6s7ms')).toBe(33_019_506_007);
    expect(parseDuration('1h30m')).toBe(5_400_000);
    expect(parseDuration('5ms')).toBe(5);
    expect(parseDuration('0')).toBe(0);
    expect(parseDuration('0s')).toBe(0);
    for (const invalid of [
      '', '1', '1S', '1s ', '-1s', '1xs', '9007199254740992y',
      '1.25s500ms', '0.0001s', '1.5h', '1m1h', '5s5s', '1ms1s', '00',
    ]) {
      expect(() => parseDuration(invalid)).toThrow('Invalid duration');
    }
  });

  test('formats exact units and parses numeric, ISO and fallback timestamps', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(31_536_000_000)).toBe('1y');
    expect(formatDuration(604_800_000)).toBe('1w');
    expect(formatDuration(86_400_000)).toBe('1d');
    expect(formatDuration(3_600_000)).toBe('1h');
    expect(formatDuration(60_000)).toBe('1m');
    expect(formatDuration(-1_000)).toBe('-1s');
    expect(formatDuration(999)).toBe('999ms');
    expect(formatDuration(0.5)).toBe('0.5ms');
    expect(parseTimestamp('1.25')).toBe(1_250);
    expect(parseTimestamp('-1.5')).toBe(-1_500);
    expect(parseTimestamp('1e3')).toBe(1_000_000);
    expect(parseTimestamp('1970-01-01T00:00:02.000Z')).toBe(2_000);
    expect(parseTimestamp('1970-01-01T00:00:02.123456789Z')).toBe(2_123);
    expect(parseTimestamp('1970-01-01T01:00:00+01:00')).toBe(0);
    expect(parseTimestamp('1969-12-31T19:00:00.5-05:00')).toBe(500);
    expect(parseTimestamp('-292273086-05-16T16:47:06Z')).toBe(Number.MIN_SAFE_INTEGER);
    expect(parseTimestamp('292277025-08-18T07:12:54.999999999Z')).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseTimestamp('', 42)).toBe(42);
    for (const invalid of [
      'not a timestamp', '9007199254740992', ' ', ' 1', '0x10', 'Infinity',
      // RFC3339 requires an explicit offset; local time would depend on the server's timezone.
      '2024-01-01T00:00:00', '2024-01-01', '2024-02-30T00:00:00Z', '2024-01-01T24:00:00Z', '2024-01-01 00:00:00Z',
    ]) {
      expect(() => parseTimestamp(invalid)).toThrow('Invalid timestamp');
    }
  });
});

describe('file patterns', () => {
  test('expands braces, wildcards and recursive directory segments deterministically', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-glob-'));
    temporaryDirectories.push(directory);
    await mkdir(join(directory, 'rules', 'nested'), { recursive: true });
    await writeFile(join(directory, 'rules', 'a.yml'), 'a');
    await writeFile(join(directory, 'rules', 'b.yaml'), 'b');
    await writeFile(join(directory, 'rules', 'nested', 'c.yml'), 'c');
    await writeFile(join(directory, 'ignore.txt'), 'd');

    expect(await resolveFilePatterns(directory, ['rules/*.{yml,yaml}', 'rules/**/*.yml', 'rules/n*/c*']))
      .toEqual([
        join(directory, 'rules', 'a.yml'),
        join(directory, 'rules', 'b.yaml'),
        join(directory, 'rules', 'nested', 'c.yml'),
      ]);
    expect(await resolveFilePatterns(directory, ['missing/*.yml', 'missing/**/*.yml', 'missing.yml', 'ignore*.txt']))
      .toEqual([join(directory, 'ignore.txt')]);
    expect(await resolveFilePatterns(directory, [
      'rules/a.yml', 'rules', 'rules/n*', 'rules/*/c*',
    ])).toEqual([
      join(directory, 'rules', 'a.yml'),
      join(directory, 'rules', 'nested', 'c.yml'),
    ]);
  });
});

describe('protobuf primitives', () => {
  test('reads varints, fields, strings and safe signed integers', () => {
    const cursor: ProtobufCursor = { offset: 0 };
    expect(readVarint(Buffer.from([0xac, 0x02]), cursor, 'count')).toBe(300n);
    const fieldCursor: ProtobufCursor = { offset: 0 };
    expect(readField(Buffer.from([0x12]), fieldCursor)).toEqual({ number: 2, wireType: 2 });
    const stringCursor: ProtobufCursor = { offset: 0 };
    const field = Buffer.from([4, 0xef, 0xbb, 0xbf, 0x61]);
    expect(readString(field, { offset: 0 }, 'label')).toBe('\uFEFFa');

    expect(readString(Buffer.from([3, 0x68, 0x69, 0x21]), stringCursor, 'name')).toBe('hi!');
    const numberCursor: ProtobufCursor = { offset: 0 };
    expect(readSafeInt64(Buffer.from([0x2a]), numberCursor, 'time')).toBe(42);
    const negativeCursor: ProtobufCursor = { offset: 0 };
    expect(readSafeInt64(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]), negativeCursor, 'time'))
      .toBe(-1);
    expect(readLengthDelimited(Buffer.from([2, 9, 8]), { offset: 0 }, 'payload')).toEqual(Buffer.from([9, 8]));
  });

  test('rejects malformed fields, truncation and unsupported wire types', () => {
    expect(() => readVarint(Buffer.from([]), { offset: 0 }, 'tag')).toThrow('Truncated tag varint');
    expect(() => readVarint(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]), { offset: 0 }, 'tag'))
      .toThrow('Invalid tag varint');
    expect(() => readVarint(Buffer.alloc(10, 0x80), { offset: 0 }, 'tag'))
      .toThrow('Invalid tag varint');
    expect(() => readLengthDelimited(Buffer.from([4, 1]), { offset: 0 }, 'payload')).toThrow('Truncated payload field');
    expect(() => readField(Buffer.from([0]), { offset: 0 })).toThrow('Invalid protobuf tag');
    expect(() => readField(Buffer.from([1]), { offset: 0 })).toThrow('Invalid protobuf field number');
    expect(() => requireWireType({ number: 1, wireType: 2 }, 0)).toThrow('expected 0');
    expect(() => skipField(Buffer.from([]), { offset: 0 }, 3)).toThrow('Unsupported protobuf wire type');
    expect(() => skipField(Buffer.from([0]), { offset: 0 }, 1)).toThrow('Truncated unknown protobuf field');
    expect(() => readString(Buffer.from([1, 0xff]), { offset: 0 }, 'text')).toThrow();
    expect(() => readSafeInt64(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x20]), { offset: 0 }, 'time'))
      .toThrow('safe integer');
  });

  test('skips each supported unknown field wire type', () => {
    for (const [wireType, bytes] of [[0, [0]], [1, Array(8).fill(0)], [2, [1, 0]], [5, Array(4).fill(0)]] as const) {
      const cursor = { offset: 0 };
      skipField(Buffer.from(bytes), cursor, wireType);
      expect(cursor.offset).toBe(bytes.length);
    }
  });
});

describe('Prometheus regular expressions', () => {
  test('matches whole strings and expands named and numbered captures', () => {
    expect(matchesPrometheusRegex('api-.*', 'api-west')).toBe(true);
    expect(matchesPrometheusRegex('api-.*', 'xapi-west')).toBe(false);
    expect(compilePrometheusRegex('a.b').testExact('a\nb')).toBe(true);
    expect(replacePrometheusRegex('node-42', 'node-(?P<id>[0-9]+)', '${id}/$1/$$/$0/$missing')).toBe('42/42/$/node-42/');
    expect(replacePrometheusRegex('no match', 'yes', 'value')).toBeUndefined();
    expect(replacePrometheusRegex('a', '(a)', '$')).toBe('$');
    expect(replacePrometheusRegex('a', '(a)', '${broken')).toBe('${broken');
    expect(replacePrometheusRegex('a', '(a)', '$99')).toBe('');
    expect(replacePrometheusRegex('a', '(a)', '$9007199254740992')).toBe('');
    expect(replacePrometheusRegex('b', '(a)?b', '$1/${1}')).toBe('/');
    expect(replacePrometheusRegex('b', '(?P<maybe>a)?b', '${maybe}')).toBe('');

    const first = compilePrometheusRegex('cache-eviction-0');
    for (let index = 1; index <= 256; index += 1) {compilePrometheusRegex(`cache-eviction-${index}`);}
    expect(compilePrometheusRegex('cache-eviction-0')).not.toBe(first);
  });
});

async function startServer(handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void): Promise<URL> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (!address || typeof address === 'string') {throw new Error('Test HTTP server did not bind');}
  return new URL(`http://127.0.0.1:${address.port}`);
}

describe('HTTP client configuration and requests', () => {
  test('matches proxy bypass host, port, CIDR and IPv6 rules', () => {
    expect(shouldBypassHttpProxy(new URL('http://api.example.com'), 'example.com')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('http://example.com:8080'), 'example.com:8080')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('https://example.com'), 'example.com:80')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://10.2.3.4'), '10.0.0.0/8')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('http://10.2.3.4'), '10.2.4.0/24')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://[2001:db8::1]'), '2001:db8::/32')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('http://[2001:db8::1]'), '2001:db9::/32')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://[::ffff:192.0.2.1]'), '::ffff:192.0.2.0/120')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('http://[2001:db8::1]'), '::/0')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('http://[::1]'), '::2')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://[::1]'), '[::1]')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('http://elsewhere.invalid'), '*')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('http://elsewhere.invalid'), undefined)).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://example.com'), '')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://10.2.3.4'), '/24')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://10.2.3.4'), '10.2.3.0/')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://example.com'), '10.0.0.0/8')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://10.2.3.4'), 'invalid/8')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://10.2.3.4'), '10.2.3.0/not-a-prefix')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://10.2.3.4'), '10.2.3.0/33')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://[::1]'), '[::1')).toBe(false);
    expect(shouldBypassHttpProxy(new URL('http://[::1]:80'), '[::1]:80')).toBe(true);
    expect(shouldBypassHttpProxy(new URL('https://example.com'), 'example.com:443')).toBe(true);
  });

  test('sanitizes proxy credentials and reads bounded response bodies', async () => {
    const proxy = sanitizeHttpProxyUrl('http://user:pass@proxy.example:8080');
    expect(proxy.url.username).toBe('');
    expect(proxy.url.password).toBe('');
    expect(proxy.username).toBe('user');
    expect(proxy.password).toBe('pass');
    expect(proxy.token).toBe('Basic dXNlcjpwYXNz');
    expect(sanitizeHttpProxyUrl('http://proxy.example').token).toBeUndefined();
    expect(sanitizeHttpProxyUrl('http://user@proxy.example')).toMatchObject({ username: 'user', token: 'Basic dXNlcjo=' });
    expect(sanitizeHttpProxyUrl('http://:pass@proxy.example')).toMatchObject({ password: 'pass', token: 'Basic OnBhc3M=' });
    expect(await readHttpResponseText(new Response('abcdef'), 3)).toBe('abc');
    expect(await readHttpResponseText(new Response(null), 10)).toBe('');
    expect(await readHttpResponseText(new Response('abcdef'), 0)).toBe('');
  });

  test('sends configured authorization and headers, follows redirects, and closes cleanly', async () => {
    const seen: string[] = [];
    const origin = await startServer((request, response) => {
      seen.push(`${request.method} ${request.url} ${request.headers.authorization ?? ''} ${request.headers['x-test'] ?? ''}`);
      if (request.url === '/redirect') {
        response.writeHead(302, { location: '/ok' }).end();
      } else if (request.url === '/bad-redirect') {
        response.writeHead(302, { location: 'http://user:pass@elsewhere.invalid/' }).end();
      } else if (request.url === '/loop') {
        response.writeHead(302, { location: '/loop' }).end();
      } else {
        response.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      }
    });
    const config = {
      basicAuth: { username: 'service', password: 'secret' },
      httpHeaders: { 'x-test': { values: ['configured'], secrets: [], files: [] } },
    } as unknown as HttpClientConfig;
    const client = new HttpClient(config);
    const response = await client.request(new URL('/redirect', origin), { headers: { 'x-test': 'request' } }, {
      preserveRequestHeaders: ['x-test'],
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(seen).toEqual([
      'GET /redirect Basic c2VydmljZTpzZWNyZXQ= request',
      'GET /ok Basic c2VydmljZTpzZWNyZXQ= request',
    ]);
    const skippedHeaders = await client.request(new URL('/skip-headers', origin), {}, { skipConfiguredHeaders: true });
    expect(await skippedHeaders.text()).toBe('ok');
    expect(seen.at(-1)).toBe('GET /skip-headers  ');
    const skippedAuthorization = await client.request(new URL('/skip-authorization', origin), {}, { skipConfiguredAuthorization: true });
    expect(await skippedAuthorization.text()).toBe('ok');
    expect(seen.at(-1)).toBe('GET /skip-authorization  configured');
    const preservedMissing = await client.request(new URL('/preserve-missing', origin), {}, { preserveRequestHeaders: ['x-test'] });
    expect(await preservedMissing.text()).toBe('ok');
    expect(seen.at(-1)).toBe('GET /preserve-missing Basic c2VydmljZTpzZWNyZXQ= configured');
    await expect(client.request(new URL('/bad-redirect', origin))).rejects.toThrow('without URL credentials');
    await expect(client.request(new URL('/loop', origin))).rejects.toThrow('exceeded 10 redirects');
    await client.close();
    await client.close();
    await expect(client.request(origin)).rejects.toThrow('HTTP client is closed');
  });

  test('supports raw responses and disables redirect following on request', async () => {
    const origin = await startServer((request, response) => {
      if (request.url === '/headers') {
        response.writeHead(200, { 'set-cookie': ['first=1', 'second=2'] }).end('headers');
      } else {
        response.writeHead(307, { location: '/final' }).end('redirect');
      }
    });
    const client = new HttpClient(undefined);
    const redirect = await client.requestRaw(new URL('/start', origin), {}, { followRedirects: false });
    expect(redirect.statusCode).toBe(307);
    expect(redirect.headers.get('location')).toBe('/final');
    redirect.body.destroy();
    const headers = await client.requestRaw(new URL('/headers', origin), { signal: new AbortController().signal });
    expect(headers.headers.getSetCookie()).toEqual(['first=1', 'second=2']);
    expect(await new Promise<string>((resolveBody, reject) => {
      const chunks: Buffer[] = [];
      headers.body.on('data', (chunk: Buffer) => chunks.push(chunk));
      headers.body.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
      headers.body.on('error', reject);
    })).toBe('headers');
    await client.close();
  });

  test('rewrites POST redirects and removes credentials before following cross-origin redirects', async () => {
    const destinationRequests: string[] = [];
    const destination = await startServer((request, response) => {
      destinationRequests.push([
        request.method,
        request.headers.authorization ?? '',
        request.headers.cookie ?? '',
        request.headers['x-auth-token'] ?? '',
        request.headers['content-type'] ?? '',
        request.headers['content-length'] ?? '',
      ].join('|'));
      response.writeHead(200, { 'content-type': 'text/plain' }).end('destination');
    });
    const origin = await startServer((request, response) => {
      if (request.url === '/post') {
        response.writeHead(302, { location: new URL('/converted', destination).toString() }).end();
      } else if (request.url === '/get') {
        response.writeHead(302, { location: new URL('/converted-get', destination).toString() }).end();
      } else if (request.url === '/head') {
        response.writeHead(302, { location: new URL('/converted-head', destination).toString() }).end();
      } else if (request.url === '/post-303') {
        response.writeHead(303, { location: new URL('/converted-303', destination).toString() }).end();
      } else if (request.url === '/raw') {
        response.writeHead(307, { location: new URL('/raw-final', destination).toString() }).end();
      } else if (request.url === '/raw-bad') {
        response.writeHead(302, { location: 'http://user:secret@elsewhere.invalid/' }).end();
      } else if (request.url === '/raw-scheme') {
        response.writeHead(302, { location: 'mailto:metrics@example.invalid' }).end();
      } else if (request.url === '/raw-https') {
        response.writeHead(302, { location: `https://${request.headers.host}/secure` }).end();
      } else if (request.url === '/raw-loop') {
        response.writeHead(302, { location: '/raw-loop' }).end();
      } else {
        response.writeHead(404).end();
      }
    });
    const client = new HttpClient({
      basicAuth: { username: 'service', password: 'secret' },
    } as unknown as HttpClientConfig);

    const converted = await client.request(new URL('/post', origin), {
      method: 'POST',
      headers: {
        cookie: 'session=private',
        'x-auth-token': 'private-token',
        'content-type': 'application/custom',
        'content-length': '4',
      },
      body: 'data',
    });
    expect(await converted.text()).toBe('destination');
    expect(destinationRequests[0]).toBe('GET|||||');

    const getRedirect = await client.request(new URL('/get', origin));
    expect(await getRedirect.text()).toBe('destination');
    expect(destinationRequests[1]).toBe('GET|||||');
    const seeOther = await client.request(new URL('/post-303', origin), { method: 'POST', body: 'payload' });
    expect(await seeOther.text()).toBe('destination');
    expect(destinationRequests[2]).toBe('GET|||||');
    await expect(client.request(new URL('/raw-https', origin))).rejects.toThrow();

    const raw = await client.requestRaw(new URL('/raw', origin), {
      headers: { cookie: 'session=private', 'x-auth-token': 'private-token' },
    });
    expect(raw.statusCode).toBe(200);
    expect(await new Promise<string>((resolveBody, reject) => {
      const chunks: Buffer[] = [];
      raw.body.on('data', (chunk: Buffer) => chunks.push(chunk));
      raw.body.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
      raw.body.on('error', reject);
    })).toBe('destination');
    expect(destinationRequests[3]).toBe('GET|||||');
    await expect(client.requestRaw(new URL('/raw-bad', origin))).rejects.toThrow('without URL credentials');
    await expect(client.requestRaw(new URL('/raw-scheme', origin))).rejects.toThrow('HTTP or HTTPS');
    await expect(client.requestRaw(new URL('/raw-https', origin))).rejects.toThrow();
    await expect(client.requestRaw(new URL('/raw-loop', origin))).rejects.toThrow('exceeded 10 redirects');
    const headRedirect = await client.request(new URL('/head', origin), { method: 'HEAD' });
    expect(headRedirect.status).toBe(200);
    expect(destinationRequests[4]).toBe('HEAD|||||');
    await client.close();
    await expect(client.requestRaw(new URL('/raw', origin))).rejects.toThrow('HTTP client is closed');
  });

  test('loads file-backed authorization and rejects unsafe credentials and headers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-http-auth-'));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, 'token.txt'), 'file-token\r\n');
    await writeFile(join(directory, 'header.txt'), 'file-header\n');

    const bearer = new HttpClient({ bearerTokenFile: 'token.txt' } as unknown as HttpClientConfig, directory);
    expect(await bearer.authorizationHeader()).toBe('Bearer file-token');
    await bearer.close();

    const authorization = new HttpClient({ authorization: { type: 'Token', credentialsFile: 'token.txt' } } as unknown as HttpClientConfig, directory);
    expect(await authorization.authorizationHeader()).toBe('Token file-token');
    await authorization.close();

    const emptyBasic = new HttpClient({ basicAuth: {} } as unknown as HttpClientConfig);
    expect(await emptyBasic.authorizationHeader()).toBe('Basic Og==');
    await emptyBasic.close();
    const emptyAuthorization = new HttpClient({ authorization: { type: 'Token' } } as unknown as HttpClientConfig);
    expect(await emptyAuthorization.authorizationHeader()).toBe('Token ');
    await emptyAuthorization.close();

    const headers = new HttpClient({
      httpHeaders: { 'x-file': { values: [], secrets: [], files: ['header.txt'] } },
    } as unknown as HttpClientConfig, directory);
    expect((await headers.configuredHeaders()).get('x-file')).toBe('file-header');
    await headers.close();

    await expect(new HttpClient({ basicAuth: { username: 'bad:name', password: 'secret' } } as unknown as HttpClientConfig)
      .authorizationHeader()).rejects.toThrow('must not contain a colon');
    await expect(new HttpClient({ bearerToken: 'bad\ntoken' } as unknown as HttpClientConfig)
      .authorizationHeader()).rejects.toThrow('must not contain a line break');
    await expect(new HttpClient({
      authorization: { type: 'Bearer\n', credentials: 'token' },
    } as unknown as HttpClientConfig).authorizationHeader()).rejects.toThrow('must not contain a line break');
    await expect(new HttpClient({
      httpHeaders: { 'x-unsafe': { values: ['bad\rvalue'], secrets: [], files: [] } },
    } as unknown as HttpClientConfig).configuredHeaders()).rejects.toThrow('must not contain a line break');

    const closed = new HttpClient(undefined);
    await closed.close();
    await expect(closed.validate()).rejects.toThrow('HTTP client is closed');
  });

  test('fetches and caches OAuth client-credentials tokens and applies configured parameters', async () => {
    const tokenBodies: string[] = [];
    const tokenAuthorizations: string[] = [];
    const resourceAuthorizations: string[] = [];
    let tokenRequests = 0;
    const origin = await startServer((request, response) => {
      if (request.url === '/token') {
        tokenRequests += 1;
        tokenAuthorizations.push(request.headers.authorization ?? '');
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => { body += chunk; });
        request.on('end', () => {
          tokenBodies.push(body);
          response.writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ access_token: 'cached-token', token_type: 'MAC', expires_in: 3_600 }));
        });
        return;
      }
      resourceAuthorizations.push(request.headers.authorization ?? '');
      response.writeHead(200).end('ok');
    });
    const client = new HttpClient({
      oauth2: {
        clientId: 'metrics-client',
        clientSecret: 'secret',
        grantType: 'client_credentials',
        signatureAlgorithm: 'RS256',
        claims: {},
        scopes: ['read', 'write'],
        tokenUrl: new URL('/token', origin).toString(),
        endpointParams: { audience: 'metrics-api' },
      },
      httpHeaders: { 'x-client-label': { values: ['prometheus-ts'], secrets: [], files: [] } },
    } as unknown as HttpClientConfig);

    const tokens = await Promise.all([client.authorizationHeader(), client.authorizationHeader()]);
    expect(tokens).toEqual(['MAC cached-token', 'MAC cached-token']);
    const resource = await client.request(new URL('/metrics', origin));
    expect(await resource.text()).toBe('ok');
    expect(tokenRequests).toBe(1);
    expect(tokenAuthorizations).toEqual(['Basic bWV0cmljcy1jbGllbnQ6c2VjcmV0']);
    expect(resourceAuthorizations).toEqual(['MAC cached-token']);
    expect(new URLSearchParams(tokenBodies[0]).get('grant_type')).toBe('client_credentials');
    expect(new URLSearchParams(tokenBodies[0]).get('scope')).toBe('read write');
    expect(new URLSearchParams(tokenBodies[0]).get('audience')).toBe('metrics-api');
    await client.close();
  });

  test('supports endpoint-provided OAuth client IDs and reports token endpoint failures', async () => {
    const received: string[] = [];
    const origin = await startServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        const params = new URLSearchParams(body);
        received.push(`${request.headers.authorization ?? ''}|${body}`);
        switch (params.get('scenario')) {
          case 'json-error':
            response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"invalid_client"}');
            break;
          case 'plain-error':
            response.writeHead(503).end('unavailable');
            break;
          case 'invalid-json':
            response.writeHead(200).end('not json');
            break;
          case 'missing-token':
            response.writeHead(200).end('{}');
            break;
          default:
            response.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"endpoint-token"}');
        }
      });
    });
    const client = new HttpClient({ oauth2: {
      clientId: 'fallback-client',
      clientSecret: 'ignored-secret',
      grantType: 'client_credentials',
      signatureAlgorithm: 'RS256',
      claims: {},
      scopes: ['default-scope'],
      tokenUrl: new URL('/token', origin).toString(),
      endpointParams: { client_id: 'endpoint-client', grant_type: 'custom_grant', scope: 'custom-scope' },
    } } as unknown as HttpClientConfig);

    expect(await client.authorizationHeader()).toBe('Bearer endpoint-token');
    expect(received[0]?.startsWith('|')).toBe(true);
    const params = new URLSearchParams(received[0]?.slice(1));
    expect(params.get('client_id')).toBe('endpoint-client');
    expect(params.get('grant_type')).toBe('custom_grant');
    expect(params.get('scope')).toBe('custom-scope');
    await client.close();

    const failingClient = (scenario: string) => new HttpClient({ oauth2: {
      clientId: 'client',
      grantType: 'client_credentials',
      signatureAlgorithm: 'RS256',
      claims: {},
      scopes: [],
      tokenUrl: new URL('/token', origin).toString(),
      endpointParams: { scenario },
    } } as unknown as HttpClientConfig);
    for (const [scenario, message] of [
      ['json-error', 'HTTP 401 (invalid_client)'],
      ['plain-error', 'HTTP 503'],
      ['invalid-json', 'returned invalid JSON'],
      ['missing-token', 'non-empty access_token'],
    ] as const) {
      const failing = failingClient(scenario);
      await expect(failing.authorizationHeader()).rejects.toThrow(message);
      await failing.close();
    }

    const failingBasicClient = (scenario: string) => new HttpClient({ oauth2: {
      clientId: 'client',
      clientSecret: 'secret',
      grantType: 'client_credentials',
      signatureAlgorithm: 'RS256',
      claims: {},
      scopes: [],
      tokenUrl: new URL('/token', origin).toString(),
      endpointParams: { scenario },
    } } as unknown as HttpClientConfig);
    const jsonFailure = failingBasicClient('json-error');
    await jsonFailure.validate();
    await expect(jsonFailure.authorizationHeader()).rejects.toThrow('HTTP 401 (invalid_client)');
    await jsonFailure.close();
    const plainFailure = failingBasicClient('plain-error');
    await expect(plainFailure.authorizationHeader()).rejects.toThrow('HTTP 503');
    await plainFailure.close();
  });

  test('creates and verifies OAuth JWT bearer assertions', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
    let assertion = '';
    const origin = await startServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        assertion = new URLSearchParams(body).get('assertion') ?? '';
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"jwt-token"}');
      });
    });
    const client = new HttpClient({ oauth2: {
      clientId: 'jwt-client',
      grantType: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      clientCertificateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      clientCertificateKeyId: 'key-1',
      signatureAlgorithm: 'RS256',
      issuer: 'metrics-issuer',
      audience: 'metrics-audience',
      claims: { tenant: 'test' },
      scopes: [],
      tokenUrl: new URL('/token', origin).toString(),
      endpointParams: {},
    } } as unknown as HttpClientConfig);

    await client.validate();
    expect(await client.authorizationHeader()).toBe('Bearer jwt-token');
    const [encodedHeader, encodedClaims, encodedSignature] = assertion.split('.');
    expect(JSON.parse(Buffer.from(encodedHeader ?? '', 'base64url').toString('utf8'))).toMatchObject({ alg: 'RS256', typ: 'JWT', kid: 'key-1' });
    expect(JSON.parse(Buffer.from(encodedClaims ?? '', 'base64url').toString('utf8'))).toMatchObject({
      iss: 'metrics-issuer', sub: 'jwt-client', aud: 'metrics-audience', tenant: 'test',
    });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${encodedHeader}.${encodedClaims}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(encodedSignature ?? '', 'base64url'))).toBe(true);
    await client.close();

    for (const algorithm of ['RS384', 'RS512'] as const) {
      assertion = '';
      const alternate = new HttpClient({
        followRedirects: false,
        oauth2: {
          clientId: 'jwt-client',
          grantType: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          clientCertificateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          signatureAlgorithm: algorithm,
          claims: {},
          scopes: [],
          tokenUrl: new URL('/token', origin).toString(),
          endpointParams: {},
        },
      } as unknown as HttpClientConfig);
      await alternate.validate();
      await expect(alternate.authorizationHeader(new AbortController().signal)).resolves.toBe('Bearer jwt-token');
      const [alternateHeader, alternateClaims, alternateSignature] = assertion.split('.');
      const decodedHeader = JSON.parse(Buffer.from(alternateHeader ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
      const decodedClaims = JSON.parse(Buffer.from(alternateClaims ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
      expect(decodedHeader).toMatchObject({ alg: algorithm, typ: 'JWT' });
      expect(decodedHeader).not.toHaveProperty('kid');
      expect(decodedClaims).toMatchObject({ iss: 'jwt-client', sub: 'jwt-client', aud: new URL('/token', origin).toString() });
      const alternateVerifier = createVerify('RSA-SHA' + algorithm.slice(2));
      alternateVerifier.update(`${alternateHeader}.${alternateClaims}`);
      alternateVerifier.end();
      expect(alternateVerifier.verify(publicKey, Buffer.from(alternateSignature ?? '', 'base64url'))).toBe(true);
      await alternate.close();
    }

    const missingKey = new HttpClient({ oauth2: {
      clientId: 'jwt-client',
      grantType: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      signatureAlgorithm: 'RS256',
      claims: {},
      scopes: [],
      tokenUrl: new URL('/token', origin).toString(),
      endpointParams: {},
    } } as unknown as HttpClientConfig);
    await missingKey.validate();
    await expect(missingKey.authorizationHeader()).rejects.toThrow('requires a signing key');
    await missingKey.close();
  });

  test('inherits TLS and proxy settings for OAuth validation', async () => {
    const root = rootCertificates[0];
    if (!root) {throw new Error('Node did not provide a root certificate');}
    const client = new HttpClient({
      tlsConfig: { ca: root, insecureSkipVerify: false },
      proxyUrl: 'http://proxy.example:8080',
      noProxy: 'oauth-validation.invalid',
      oauth2: {
        clientId: 'oauth-client',
        grantType: 'client_credentials',
        signatureAlgorithm: 'RS256',
        claims: {},
        scopes: [],
        tokenUrl: 'https://oauth-validation.invalid/token',
        endpointParams: {},
      },
    } as unknown as HttpClientConfig);
    await expect(client.validate()).resolves.toBeUndefined();
    await client.close();
  });

  test('serves HTTP over a configured Unix domain socket', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-http-socket-'));
    temporaryDirectories.push(directory);
    const socketPath = join(directory, 'metrics.sock');
    const server = createServer((_request, response) => response.writeHead(200).end('socket'));
    servers.push(server);
    await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
    const client = new HttpClient(undefined, process.cwd(), { socketPath });
    const response = await client.request('http://prometheus-ts.invalid/metrics');
    expect(await response.text()).toBe('socket');
    await expect(client.request('https://prometheus-ts.invalid/metrics')).rejects.toThrow();
    await client.close();
  });

  test('closes cleanly when a cached dispatcher promise rejected', async () => {
    const client = new HttpClient(undefined);
    const dispatchers = (client as unknown as { dispatchers: Map<string, Promise<{ close(): Promise<void> }>> }).dispatchers;
    const failedDispatcher = Promise.reject(new Error('dispatcher construction failed'));
    void failedDispatcher.catch(() => undefined);
    dispatchers.set('failed', failedDispatcher);
    await expect(client.close()).resolves.toBeUndefined();
  });

  test('validates TLS files and direct, HTTP, SOCKS5, and environment proxy transports', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-http-transport-'));
    temporaryDirectories.push(directory);
    const root = rootCertificates[0];
    if (!root) {throw new Error('Node did not provide a root certificate');}
    await writeFile(join(directory, 'ca.pem'), root);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 1_024 });
    await writeFile(join(directory, 'client-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());

    const clients = [
      new HttpClient({ tlsConfig: {
        caFile: 'ca.pem', certFile: 'ca.pem', serverName: 'metrics.example',
        minVersion: 'TLS12', maxVersion: 'TLS13', insecureSkipVerify: true,
      } } as unknown as HttpClientConfig, directory),
      new HttpClient({ tlsConfig: { ca: root, keyFile: 'client-key.pem' } } as unknown as HttpClientConfig, directory),
      new HttpClient({ tlsConfig: { serverName: 'metrics.example', insecureSkipVerify: false } } as unknown as HttpClientConfig),
      new HttpClient({
        proxyUrl: 'http://user:pass@127.0.0.1:8080',
        proxyConnectHeader: { 'x-proxy-auth': ['first', 'second'] },
      } as unknown as HttpClientConfig),
      new HttpClient({ proxyUrl: 'http://127.0.0.1:8080' } as unknown as HttpClientConfig),
      new HttpClient({ proxyUrl: 'socks5://127.0.0.1:1080' } as unknown as HttpClientConfig),
      new HttpClient({ proxyUrl: 'socks5h://127.0.0.1:1080' } as unknown as HttpClientConfig),
      new HttpClient({ proxyUrl: 'socks5://user:pass@127.0.0.1:1080' } as unknown as HttpClientConfig),
      new HttpClient({
        proxyUrl: 'http://127.0.0.1:8080',
        noProxy: 'http-client-validation.invalid',
      } as unknown as HttpClientConfig),
      new HttpClient({ proxyFromEnvironment: true } as unknown as HttpClientConfig),
      new HttpClient({ proxyFromEnvironment: true, noProxy: 'http-client-validation.invalid' } as unknown as HttpClientConfig),
    ];
    for (const client of clients) {
      await client.validate();
      await client.close();
    }
  });
});
