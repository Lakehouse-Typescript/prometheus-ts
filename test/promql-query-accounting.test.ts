import { expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import {
  PromQLQueryCostLimitError,
  PromQLQueryCostTracker,
  PromQLQueryPreparationLimiter,
  PromQLQueryResourceLimitError,
} from '../src/promql/engine/engine-query-context.js';

const labels = normalizeLabels([
  { name: '__name__', value: 'requests_total' },
  { name: 'job', value: 'api' },
]);
const matchers = [
  { name: '__name__', operator: '=', value: 'requests_total' },
  { name: 'job', operator: '=', value: 'api' },
] as const;

test('accounts for repeated windows and per-step sample statistics', () => {
  const tracker = new PromQLQueryCostTracker({}, vi.fn(), true, true);
  const sample = createSample({ labels, timestamp: 100, value: 4 });
  tracker.recordInstant(matchers, [sample]);
  tracker.setStep(1);
  tracker.recordInstant([...matchers].reverse(), [sample]);
  tracker.recordOptimizedRangeWindow(matchers, labels, 3, 2);
  tracker.recordOptimizedRangeWindow(matchers, labels, 0, 0);
  tracker.setPeakSamples(7);
  tracker.setPeakSamples(3);
  expect(tracker.snapshot()).toEqual({
    seriesTouched: 1, samplesRead: 5, peakSamples: 7,
  });
  expect(tracker.statisticsSnapshot()).toEqual({
    seriesTouched: 1, samplesRead: 3, peakSamples: 7,
    totalQueryableSamples: 5, totalQueryableSamplesPerStep: [1, 4],
    samplesReadPerStep: [1, 2],
  });
});

test('counts out-of-order reads once per logical selector and series', () => {
  const tracker = new PromQLQueryCostTracker({}, vi.fn(), true, true);
  const frozen = Object.freeze(matchers.map((item) => Object.freeze(item)));
  const other = normalizeLabels([...labels, { name: 'zone', value: 'a' }]);
  const sample = createSample({ labels, timestamp: 100, value: 1 });
  tracker.recordInstant(frozen, [sample, sample, { ...sample, labels: other }]);
  tracker.setStep(1);
  tracker.recordInstant(frozen, [
    { ...sample, timestamp: 300 }, { ...sample, timestamp: 200 }, sample,
  ]);
  tracker.recordInstant([...frozen].reverse(), [{ ...sample, timestamp: 300 }]);
  const matcher = { ...matchers[1], value: 'api' };
  const mutable = Object.freeze([matcher]);
  tracker.recordInstant(mutable, [sample]);
  matcher.value = 'other';
  tracker.recordInstant(mutable, [sample]);
  expect(tracker.statisticsSnapshot()).toMatchObject({
    seriesTouched: 4, samplesRead: 6, totalQueryableSamples: 9,
    samplesReadPerStep: [2, 4], totalQueryableSamplesPerStep: [3, 6],
  });
});

test('enforces query limits and reports the specific rejection', () => {
  const rejected = vi.fn();
  const series = new PromQLQueryCostTracker(
    { maxSeries: 0 }, rejected, false, false,
  );
  expect(() => series.recordSeries(matchers, labels))
    .toThrow(PromQLQueryCostLimitError);
  expect(rejected).toHaveBeenLastCalledWith('max_series');

  const samples = new PromQLQueryCostTracker(
    { maxSamplesRead: 2 }, rejected, false, false,
  );
  expect(() => samples.recordOptimizedRangeWindow(matchers, labels, 3, 3))
    .toThrow('max_samples_read');
  expect(rejected).toHaveBeenLastCalledWith('max_samples_read');
  expect(rejected).toHaveBeenCalledTimes(2);
});

test('bounds shared preparation reservations and validates accounting', () => {
  expect(() => new PromQLQueryPreparationLimiter(-1, 10)).toThrow(RangeError);
  expect(() => new PromQLQueryPreparationLimiter(1, 0)).toThrow(RangeError);
  expect(new PromQLQueryPreparationLimiter(0, 10).unitsLimit)
    .toBeGreaterThan(0);
  const limiter = new PromQLQueryPreparationLimiter(10, 100);
  expect(() => limiter.reserve(0)).toThrow(RangeError);
  limiter.reserve(7);
  expect(() => limiter.reserve(4)).toThrow(PromQLQueryResourceLimitError);
  expect(() => limiter.release(8)).toThrow(RangeError);
  limiter.release(3);
  limiter.reserve(6);
  expect(limiter.metrics()).toEqual({
    inFlightUnits: 10, unitsLimit: 10, reservationFailures: 1,
  });
  limiter.release(10);
  expect(limiter.metrics().inFlightUnits).toBe(0);
});
