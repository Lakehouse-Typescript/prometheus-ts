import { describe, expect, test, vi } from 'vitest';
import type { HttpSdConfig } from '../src/config/index.js';
import { readHttpTargetGroups } from '../src/discovery/http.js';
import type { HttpClient } from '../src/util/http-client.js';

describe('HTTP service discovery', () => {
  test('reports non-Error JSON decoding failures', async () => {
    const client = {
      request: vi.fn().mockResolvedValue({
        status: 200,
        headers: { get: () => 'application/json' },
        json: vi.fn().mockRejectedValue('malformed payload'),
      }),
    } as unknown as HttpClient;

    await expect(readHttpTargetGroups(
      { url: 'https://discovery.example/targets', refreshIntervalMs: 30_000 } satisfies HttpSdConfig,
      '/tmp',
      new AbortController().signal,
      client,
    )).rejects.toThrow('HTTP service discovery returned invalid JSON: malformed payload');
  });
});
