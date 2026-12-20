import { expect, test } from 'vitest';
import { normalizeLabels, labelsFingerprint } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  BoundedStringSet, headSampleStoreIndexes, sampleKey, subtractTimestampWindow,
  upperBound,
} from '../src/tsdb/database/bounded-set.js';
import { compareUtf8Strings } from '../src/util/utf8.js';

test('keeps the smallest distinct strings across heap replacements', () => {
  const values = ['é', 'z', '花束', 'a', '🐱', 'd', 'b', 'c', 'ä', 'a'];
  const input = [...values, ...values.toReversed(), '', '0', 'z'];
  for (const capacity of [1, 2, 3, 4, 5, 12, 20]) {
    const bounded = new BoundedStringSet(capacity);
    const seen = new Set<string>();
    for (const value of input) {
      seen.add(value);
      bounded.add(value);
      expect(bounded.toArray().sort(compareUtf8Strings)).toEqual(
        [...seen].sort(compareUtf8Strings).slice(0, capacity),
      );
    }
  }
  for (const capacity of [0, -1, 0.5, Infinity]) {
    expect(() => new BoundedStringSet(capacity)).toThrow(RangeError);
  }
});

test('handles timestamp boundaries and sample keys', () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const samples = [1, 2, 2, 5].map((timestamp) =>
    createSample({ labels, timestamp, value: timestamp }));
  expect([-1, 1, 2, 4, 5, 6].map((time) => upperBound(samples, time)))
    .toEqual([0, 1, 3, 3, 4, 4]);
  expect(subtractTimestampWindow(Number.MIN_SAFE_INTEGER + 2, 3))
    .toBe(Number.MIN_SAFE_INTEGER);
  expect(subtractTimestampWindow(10, 3)).toBe(7);
  expect([...headSampleStoreIndexes(3)]).toEqual([0, 1, 2]);
  expect(sampleKey(samples[0]!))
    .toBe(`${labelsFingerprint(labels)}\u00001`);
});
