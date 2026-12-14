import { describe, expect, test, vi } from 'vitest';
import { mergeRanges } from '../src/tsdb/prometheus-block/range-merging.js';

describe('Prometheus block range merging coverage', () => {
  test('returns small inputs and merges overlap, adjacency, and separated ranges', async () => {
    const empty: [] = [];
    expect(await mergeRanges(empty)).toBe(empty);
    const single = [{ minTime: 3, maxTime: 4 }];
    expect(await mergeRanges(single)).toBe(single);

    const maximum = Number.MAX_SAFE_INTEGER;
    const merged = await mergeRanges([
      { minTime: 10, maxTime: 11 },
      { minTime: 2, maxTime: 4 },
      { minTime: 5, maxTime: 9 },
      { minTime: 20, maxTime: 25 },
      { minTime: 30, maxTime: 32 },
      { minTime: 30, maxTime: 31 },
      { minTime: maximum - 1, maxTime: maximum },
      { minTime: maximum, maxTime: maximum },
    ]);
    expect(merged).toEqual([
      { minTime: 2, maxTime: 11 },
      { minTime: 20, maxTime: 25 },
      { minTime: 30, maxTime: 32 },
      { minTime: maximum - 1, maxTime: maximum },
    ]);
    expect(Object.isFrozen(merged)).toBe(true);
    expect(merged.every(Object.isFrozen)).toBe(true);
  });

  test('checks timeouts while copying and merging large range lists', async () => {
    const checkTimeout = vi.fn();
    const ranges = Array.from({ length: 4_097 }, (_, index) => ({
      minTime: index * 3,
      maxTime: index * 3 + 1,
    }));
    const merged = await mergeRanges(ranges, checkTimeout);
    expect(merged).toHaveLength(ranges.length);
    expect(checkTimeout).toHaveBeenCalled();
  });
});
