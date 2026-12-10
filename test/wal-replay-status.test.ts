import { describe, expect, test } from 'vitest';
import { WalReplayStatus } from '../src/tsdb/wal-replay-status.js';

describe('WAL replay status', () => {
  test('reports the active segment range and advances monotonically', () => {
    const status = new WalReplayStatus();
    expect(status.snapshot()).toEqual({ min: 0, max: 0, current: 0 });
    status.start(3, 9);
    expect(status.snapshot()).toEqual({ min: 3, max: 9, current: 3 });
    status.update(6);
    expect(status.snapshot()).toEqual({ min: 3, max: 9, current: 6 });
    status.update(5);
    expect(status.snapshot().current).toBe(6);
    status.update(9);
    expect(status.snapshot().current).toBe(9);
    expect(Object.isFrozen(status.snapshot())).toBe(true);
  });

  test('rejects invalid segment ranges and updates outside the range', () => {
    const status = new WalReplayStatus();
    for (const [min, max] of [[-1, 2], [2, 1], [0.5, 1], [0, Number.MAX_SAFE_INTEGER + 1]]) {
      expect(() => status.start(min, max)).toThrow('segment range');
    }
    status.start(4, 7);
    for (const current of [3, 8, 4.2, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => status.update(current)).toThrow('within the current replay range');
    }
  });
});
