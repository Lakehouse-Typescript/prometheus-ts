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
  test('swallows a response-body cancellation failure after truncation', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(Uint8Array.from([97, 98])); },
      cancel() { throw new Error('stream cancellation failed'); },
    });

    await expect(readHttpResponseText(new Response(body), 1)).resolves.toBe('a');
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
