import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  computeLeftFloatBoundary,
  computeRightFloatBoundary,
  sampleRangeAtTimestamp,
} from '../src/promql/engine/engine-histogram-interpolation.js';

const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);

function sample(timestamp: number, value: number, startTimestamp?: number) {
  return createSample({
    labels, timestamp, value,
    ...(startTimestamp === undefined ? {} : { startTimestamp }),
  });
}

test('finds all samples at an exact timestamp and insertion points', () => {
  const samples = [sample(1_000, 1), sample(2_000, 2), sample(2_000, 3)];
  expect(sampleRangeAtTimestamp(samples, 500)).toEqual({ start: 0, end: 0 });
  expect(sampleRangeAtTimestamp(samples, 1_500)).toEqual({ start: 1, end: 1 });
  expect(sampleRangeAtTimestamp(samples, 2_000)).toEqual({ start: 1, end: 3 });
  expect(sampleRangeAtTimestamp(samples, 3_000)).toEqual({ start: 3, end: 3 });
});

test('frames left boundaries around counter start timestamps', () => {
  const after = [sample(2_000, 20, 1_200)];
  expect(computeLeftFloatBoundary(after, 0, 2_000, 0, 'smoothed', true, true))
    .toEqual({ value: 20, startTimestamp: 1_200 });
  expect(computeLeftFloatBoundary(after, 0, 1_500, 0, 'smoothed', true, true))
    .toEqual({ value: 7.5, startTimestamp: 1_200 });
  expect(computeLeftFloatBoundary(after, 0, 1_500, 0, 'anchored', true, true))
    .toEqual({ value: 0, startTimestamp: 1_200 });
  expect(computeLeftFloatBoundary(after, 0, 1_000, 0, 'smoothed', true, true))
    .toEqual({ value: 0, startTimestamp: 0 });

  const before = [sample(1_000, 10, 500), sample(3_000, 6, 2_000)];
  expect(computeLeftFloatBoundary(before, 0, 1_500, 0, 'smoothed', true, true))
    .toEqual({ value: 0, startTimestamp: 500 });
  const reset = [before[0]!, sample(3_000, 6, 1_200)];
  expect(computeLeftFloatBoundary(reset, 0, 1_500, 0, 'smoothed', true, true))
    .toEqual({ value: 1, startTimestamp: 1_200 });
  expect(computeLeftFloatBoundary(reset, 0, 1_500, 0, 'anchored', true, true))
    .toEqual({ value: 0, startTimestamp: 1_200 });
});

test('frames right boundaries around counter start timestamps', () => {
  const samples = [sample(1_000, 10, 500), sample(3_000, 6, 2_000)];
  expect(computeRightFloatBoundary(samples, 0, 1_500, false, true))
    .toEqual({ value: 10, startTimestamp: 500 });
  expect(computeRightFloatBoundary(samples, 1, 1_500, true, true))
    .toEqual({ value: 0, startTimestamp: 500 });
  const reset = [samples[0]!, sample(3_000, 6, 1_200)];
  expect(computeRightFloatBoundary(reset, 1, 1_500, true, true))
    .toEqual({ value: 1, startTimestamp: 1_200 });
  expect(computeRightFloatBoundary(reset, 1, 3_000, true, true))
    .toEqual({ value: 6, startTimestamp: 1_200 });
  expect(computeRightFloatBoundary([sample(2_000, 20, 1_200)],
    0, 1_600, true, true)).toEqual({ value: 10, startTimestamp: 1_200 });
});

test('keeps a lone gauge sample when the right boundary precedes it', () => {
  expect(computeRightFloatBoundary([sample(2_000, 20, 1_200)],
    0, 1_500, false, true)).toEqual({ value: 20, startTimestamp: 1_200 });
});
