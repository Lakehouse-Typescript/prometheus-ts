import { describe, expect, test } from 'vitest';
import {
  BlockSeriesFingerprintIndex,
} from '../src/tsdb/block-series-fingerprint-index.js';
import type { Label } from '../src/model/labels.js';

const labels = (index: number): readonly Label[] => [
  { name: '__name__', value: 'requests' },
  { name: 'instance', value: `host-${index}` },
];

describe('block series fingerprint index', () => {
  test('validates capacity and separates labels with ambiguous concatenations', () => {
    for (const capacity of [0, 15, 17, 16.5, Number.NaN]) {
      expect(() => new BlockSeriesFingerprintIndex(capacity))
        .toThrow(RangeError);
    }
    const index = new BlockSeriesFingerprintIndex();
    const first = [{ name: 'a', value: 'bc' }];
    const second = [{ name: 'ab', value: 'c' }];
    const unicode = [{ name: 'ä', value: '💡' }];
    index.add(first);
    index.add(unicode);
    expect(index.has(first)).toBe(true);
    expect(index.has(second)).toBe(false);
    expect(index.has(unicode)).toBe(true);
    expect(index.size).toBe(2);
    expect(index.backingBytes).toBe(16 * (32 + 8 + 1));
  });

  test('preserves occurrences through growth, deletion, reuse and shrinking', () => {
    const index = new BlockSeriesFingerprintIndex();
    for (let i = 0; i < 150; i += 1) {index.add(labels(i));}
    for (let i = 0; i < 150; i += 2) {index.add(labels(i));}
    expect(index.size).toBe(150);
    for (let i = 0; i < 150; i += 1) {index.remove(labels(i));}
    expect(index.size).toBe(75);
    for (let i = 0; i < 150; i += 1) {
      expect(index.has(labels(i))).toBe(i % 2 === 0);
    }
    for (let i = 150; i < 250; i += 1) {index.add(labels(i));}
    for (let i = 0; i < 250; i += 1) {index.remove(labels(i));}
    expect(index.size).toBe(0);
    expect(index.backingBytes).toBe(16 * (32 + 8 + 1));
    index.remove(labels(500));
    index.add(labels(500));
    expect(index.has(labels(500))).toBe(true);
  });

  test('clones its storage and occurrence counts independently', () => {
    const original = new BlockSeriesFingerprintIndex();
    for (let i = 0; i < 20; i += 1) {original.add(labels(i));}
    original.add(labels(0));
    original.remove(labels(1));
    const copy = original.clone();
    copy.remove(labels(0));
    copy.remove(labels(0));
    copy.add(labels(1));
    original.add(labels(21));
    expect(copy.has(labels(0))).toBe(false);
    expect(original.has(labels(0))).toBe(true);
    expect(copy.has(labels(1))).toBe(true);
    expect(original.has(labels(1))).toBe(false);
    expect(copy.has(labels(21))).toBe(false);
  });

  test('reuses tombstones while retaining colliding entries', () => {
    const index = new BlockSeriesFingerprintIndex();
    for (let i = 0; i < 10; i += 1) {index.add(labels(i));}
    for (let i = 0; i < 5; i += 1) {index.remove(labels(i));}
    for (let i = 10; i < 16; i += 1) {index.add(labels(i));}
    for (let i = 5; i < 16; i += 1) {expect(index.has(labels(i))).toBe(true);}
    for (let i = 0; i < 5; i += 1) {expect(index.has(labels(i))).toBe(false);}
  });
});
