import { afterEach, describe, expect, test, vi } from 'vitest';

const undiciMock = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock('undici', async (importOriginal) => {
  const undici = await importOriginal<typeof import('undici')>();
  return { ...undici, fetch: undiciMock.fetch };
});

import { HttpClient, readHttpResponseText } from '../src/util/http-client.js';
import type { HttpClientConfig } from '../src/config/index.js';

afterEach(() => undiciMock.fetch.mockReset());

function redirect(location: string): Response {
  const response = new Response('redirect', { status: 302, headers: { location } });
  Object.defineProperty(response.body, 'cancel', {
    configurable: true,
    value: () => Promise.reject(new Error('stream cancellation failed')),
  });
  return response;
}

describe('HTTP client cleanup paths', () => {
  test('follows redirects with the appropriate method and body', async () => {
    const client = new HttpClient(undefined);
    const calls: Array<{ method: string; body: unknown }> = [];
    undiciMock.fetch.mockImplementation(async (_url, init) => {
      calls.push({ method: init.method, body: init.body });
      if (calls.length === 1) {
        return new Response(null, {
          status: 307, headers: { location: '/next' },
        });
      }
      if (calls.length === 2) {
        return new Response(null, {
          status: 303, headers: { location: '/done' },
        });
      }
      return new Response('done');
    });
    try {
      const response = await client.request('http://example.test/start', {
        method: 'POST', body: 'sample',
      });
      expect(await response.text()).toBe('done');
      expect(calls).toEqual([
        { method: 'POST', body: 'sample' },
        { method: 'POST', body: 'sample' },
        { method: 'GET', body: undefined },
      ]);
    } finally {
      await client.close();
    }
  });

  test('respects redirect and header options', async () => {
    const client = new HttpClient({
      followRedirects: true,
      proxyFromEnvironment: false,
      proxyConnectHeader: {},
      httpHeaders: {
        'x-region': { values: ['west'], secrets: [], files: [] },
      },
    });
    const headers: Array<string | null> = [];
    undiciMock.fetch.mockImplementation(async (_url, init) => {
      headers.push(init.headers.get('x-region'));
      return new Response(null, {
        status: 302, headers: { location: '/next' },
      });
    });
    try {
      const request = { headers: { 'x-region': 'east' } };
      const options = { followRedirects: false };
      expect((await client.request('http://example.test/', request, options))
        .status).toBe(302);
      await client.request('http://example.test/', request, {
        ...options, preserveRequestHeaders: ['x-region'],
      });
      await client.request('http://example.test/', request, {
        ...options, skipConfiguredHeaders: true,
      });
      expect(headers).toEqual(['west', 'east', 'east']);
    } finally {
      await client.close();
    }
  });

  test('swallows a response-body cancellation failure after truncation', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(Uint8Array.from([97, 98])); },
      cancel() { throw new Error('stream cancellation failed'); },
    });

    await expect(readHttpResponseText(new Response(body), 1)).resolves.toBe('a');
    expect(body.locked).toBe(false);
  });

  test('releases the reader after decoding a partially consumed UTF-8 response', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0xe2));
        controller.enqueue(Uint8Array.of(0x82, 0xac, 97));
      },
      cancel: () => new Promise<void>(() => {}),
    });
    await expect(readHttpResponseText(new Response(body), 3)).resolves.toBe('€');
    expect(body.locked).toBe(false);
  });

  test('decodes each buffer before a transport reuses it and preserves the BOM', async () => {
    const chunk = new Uint8Array(1);
    const bytes = Buffer.from('\uFEFFabc€');
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunk[0] = bytes[offset++]!;
        controller.enqueue(chunk);
      },
    }, { highWaterMark: 0 });
    const limit = bytes.length - 1;
    await expect(readHttpResponseText(new Response(body), limit)).resolves.toBe('\uFEFFabc�');
    expect(offset).toBe(limit);
    expect(body.locked).toBe(false);
  });

  test('preserves redirect validation and limit errors when body cancellation fails', async () => {
    const invalid = new HttpClient(undefined);
    undiciMock.fetch.mockResolvedValueOnce(redirect('ftp://example.invalid/'));
    await expect(invalid.request('http://origin.example/')).rejects.toThrow('redirects must use HTTP or HTTPS');
    await invalid.close();

    undiciMock.fetch.mockClear();
    const looping = new HttpClient(undefined);
    undiciMock.fetch.mockImplementation(async () => redirect('/again'));
    await expect(looping.request('http://origin.example/')).rejects.toThrow('exceeded 10 redirects');
    expect(undiciMock.fetch).toHaveBeenCalledTimes(11);
    await looping.close();
  });

  test('follows token endpoint redirects with the right request method', async () => {
    const client = new HttpClient({
      followRedirects: true, proxyFromEnvironment: false,
      proxyConnectHeader: {}, httpHeaders: {},
      oauth2: {
        clientId: 'metrics', grantType: 'client_credentials',
        signatureAlgorithm: 'RS256', claims: {}, scopes: [],
        tokenUrl: 'http://auth.example/token', endpointParams: {},
      },
    });
    const calls: Array<{ method: string; body: unknown }> = [];
    undiciMock.fetch.mockImplementation(async (_url, init) => {
      calls.push({ method: init.method, body: init.body });
      if (calls.length === 1) {
        return new Response(null, {
          status: 307, headers: { location: '/next' },
        });
      }
      if (calls.length === 2) {
        return new Response(null, {
          status: 303, headers: { location: '/complete' },
        });
      }
      return new Response(JSON.stringify({ access_token: 'sample' }));
    });
    try {
      await expect(client.authorizationHeader()).resolves.toBe('Bearer sample');
      expect(calls.map(({ method }) => method))
        .toEqual(['POST', 'POST', 'GET']);
      expect(calls[0]?.body).toBe(calls[1]?.body);
      expect(calls[2]?.body).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  test('removes failed dispatcher creations so later requests can retry setup', async () => {
    const client = new HttpClient({
      tlsConfig: { caFile: 'missing-ca.pem' },
    } as unknown as HttpClientConfig, '/directory/that/does/not/exist');

    await expect(client.request('https://metrics.example/')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(client.request('https://metrics.example/')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(undiciMock.fetch).not.toHaveBeenCalled();
    await client.close();
  });
});
