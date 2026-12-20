import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  addBlockWindowsToRewrite, agentSampleFingerprint, blockHasRewriteWindow,
  blockTimeRange,
} from '../src/tsdb/database/compaction-helpers.js';

test('aligns block windows at the safe timestamp boundaries', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const min = Number.MIN_SAFE_INTEGER;
  expect(blockTimeRange(max - 2, 2))
    .toEqual({ minTime: max - 3, maxTime: max - 1 });
  expect(blockTimeRange(max, 2)).toBeUndefined();
  expect(blockTimeRange(min + 1, 2))
    .toEqual({ minTime: min + 1, maxTime: min + 3 });
  expect(blockTimeRange(min, 2)).toBeUndefined();
  expect(blockTimeRange(-1, 10)).toEqual({ minTime: -10, maxTime: 0 });
});

test('rewrites each intersecting window once, including negative times', () => {
  const block = { meta: { minTime: -15, maxTime: 11 } } as never;
  const windows = new Set([-10]);
  const added: number[] = [];
  addBlockWindowsToRewrite(block, windows, 10, (time) => added.push(time));
  expect(added).toEqual([-20, 0, 10]);
  expect(blockHasRewriteWindow(block, new Set([10]), 10)).toBe(true);
  expect(blockHasRewriteWindow(block, new Set([20]), 10)).toBe(false);
  const outside = {
    meta: { minTime: Number.MIN_SAFE_INTEGER, maxTime: 0 },
  } as never;
  addBlockWindowsToRewrite(outside, windows, 10);
  expect(blockHasRewriteWindow(outside, windows, 10)).toBe(false);
});

test('preserves distinct numeric values in agent sample fingerprints', () => {
  const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
  const fingerprints = [0, -0, NaN, Infinity, -Infinity].map((value) =>
    agentSampleFingerprint(createSample({ labels, timestamp: 1, value })));
  expect(new Set(fingerprints).size).toBe(fingerprints.length);
});
