import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  cachedDecodedChunkSamples,
  rememberDecodedChunkSamples,
} from '../src/tsdb/prometheus-block/decoded-chunk-cache.js';

test('evicts old chunks and preserves entries on oversized replacements',
  () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    const samples = Array.from({ length: 65_535 }, (_, timestamp) =>
      createSample({ labels, timestamp, value: timestamp }));
    const key = (index: number) => `cache-eviction-${index}`;
    for (let index = 0; index < 9; index += 1) {
      rememberDecodedChunkSamples(key(index), samples);
    }
    expect(cachedDecodedChunkSamples(key(0))).toBe(samples);
    rememberDecodedChunkSamples(key(9), samples);
    expect(cachedDecodedChunkSamples(key(1))).toBeUndefined();
    expect(cachedDecodedChunkSamples(key(0))).toBe(samples);

    const replacement: typeof samples = [];
    rememberDecodedChunkSamples(key(0), replacement);
    rememberDecodedChunkSamples(key(10), samples);
    expect(cachedDecodedChunkSamples(key(2))).toBe(samples);
    const oversized = Array(600_000).fill(samples[0]);
    rememberDecodedChunkSamples(key(0), oversized);
    expect(cachedDecodedChunkSamples(key(0))).toBe(replacement);
  });
