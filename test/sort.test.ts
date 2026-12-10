import { describe, expect, test, vi } from 'vitest';
import { sortByTimestamp, sortCooperatively } from '../src/util/sort.js';

describe('cooperative sorting', () => {
  test('sorts empty and small inputs while checking cancellation around the sort', async () => {
    const checkTimeout = vi.fn();
    const small = [3, 1, 2];
    await sortCooperatively(small, (left, right) => left - right, checkTimeout);
    expect(small).toEqual([1, 2, 3]);
    expect(checkTimeout).toHaveBeenCalledTimes(2);

    const empty: number[] = [];
    await sortCooperatively(empty, (left, right) => left - right, checkTimeout);
    expect(empty).toEqual([]);
    expect(checkTimeout).toHaveBeenCalledTimes(4);

    const byTimestamp = [{ timestamp: 3 }, { timestamp: 1 }, { timestamp: 2 }];
    await sortByTimestamp(byTimestamp);
    expect(byTimestamp.map(({ timestamp }) => timestamp)).toEqual([1, 2, 3]);
  });

  test('stably merges multiple runs and yields while processing a large input', async () => {
    const items = Array.from({ length: 20_000 }, (_, id) => ({ group: id % 13, id }));
    let timerRan = false;
    let timeoutChecks = 0;
    setTimeout(() => { timerRan = true; }, 0);

    await sortCooperatively(items, (left, right) => left.group - right.group, () => { timeoutChecks += 1; });

    expect(timerRan).toBe(true);
    expect(timeoutChecks).toBeGreaterThan(2);
    for (let index = 1; index < items.length; index += 1) {
      const previous = items[index - 1]!;
      const current = items[index]!;
      expect(previous.group).toBeLessThanOrEqual(current.group);
      if (previous.group === current.group) {expect(previous.id).toBeLessThan(current.id);}
    }

    const evenMergePasses = Array.from({ length: 10_000 }, (_, index) => 10_000 - index);
    await sortCooperatively(evenMergePasses, (left, right) => left - right);
    expect(evenMergePasses).toEqual(Array.from({ length: 10_000 }, (_, index) => index + 1));
  });

  test('propagates cancellation during a large merge', async () => {
    let timeoutChecks = 0;
    const items = Array.from({ length: 10_000 }, (_, index) => 10_000 - index);

    await expect(sortCooperatively(items, (left, right) => left - right, () => {
      timeoutChecks += 1;
      if (timeoutChecks === 3) {throw new Error('query timeout');}
    })).rejects.toThrow('query timeout');
  });
});
