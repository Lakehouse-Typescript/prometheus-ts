import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { AlertmanagerNotifier } from '../src/notifier/index.js';
import type { AlertStatus } from '../src/rules/manager.js';

function alert(index: number): AlertStatus {
  return {
    name: 'Latency',
    state: 'firing',
    labels: { alertname: 'Latency', instance: String(index) },
    annotations: {},
    activeAt: 1_700_000_000_000,
    firedAt: undefined,
    value: 1,
  };
}

function countedAlerts(length: number): {
  alerts: readonly AlertStatus[];
  reads: () => number;
} {
  let reads = 0;
  const alerts = new Proxy(Array.from({ length }, (_, index) => alert(index)), {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) {reads += 1;}
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  return { alerts, reads: () => reads };
}

test('skips queued updates that have already been superseded', async () => {
  const notifier = new AlertmanagerNotifier([]);
  const counted = countedAlerts(8_200);
  const obsolete = notifier.updateAsync(counted.alerts, 1_700_000_001_000);
  notifier.update([alert(99_999)], 1_700_000_002_000);
  await obsolete;
  expect(counted.reads()).toBe(0);
  expect(notifier.getMetrics().activeAlerts).toBe(1);
  await notifier.stop();
});

test('stops processing an update when a newer update arrives during a yield',
  async () => {
    const notifier = new AlertmanagerNotifier([]);
    const counted = countedAlerts(8_200);
    const obsolete = notifier.updateAsync(counted.alerts, 1_700_000_001_000);
    await yieldToEventLoop();
    notifier.update([alert(99_999)], 1_700_000_002_000);
    await obsolete;
    expect(counted.reads()).toBe(4_096);
    expect(notifier.getMetrics().activeAlerts).toBe(1);
    await notifier.stop();
  });

test.each(['active', 'resolved'] as const)(
  'discards a superseded update while processing %s alerts', async (kind) => {
    const notifier = new AlertmanagerNotifier([]);
    const alerts = Array.from({ length: 4_096 }, (_, index) => alert(index));
    try {
      notifier.update(alerts, 1_700_000_001_000);
      if (kind === 'resolved') {notifier.update([], 1_700_000_002_000);}
      const obsolete = notifier.updateAsync([], 1_700_000_003_000);
      await yieldToEventLoop();
      notifier.update([alert(9_999)], 1_700_000_004_000);
      await obsolete;
      expect(notifier.getMetrics()).toMatchObject({
        activeAlerts: 1, resolvedAlerts: 4_096,
      });
    } finally {
      await notifier.stop();
    }
  },
);

test.each(['sync', 'async'] as const)(
  'retains resolved alerts until reactivation or expiry with %s updates',
  async (mode) => {
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const notifier = new AlertmanagerNotifier([]);
    const update = async (alerts: readonly AlertStatus[]): Promise<void> => {
      if (mode === 'sync') {notifier.update(alerts, now);}
      else {await notifier.updateAsync(alerts, now);}
    };
    try {
      await update([alert(1), alert(2)]);
      await update([]);
      expect(notifier.getMetrics()).toMatchObject({
        activeAlerts: 0, resolvedAlerts: 2,
      });
      await update([alert(1)]);
      expect(notifier.getMetrics()).toMatchObject({
        activeAlerts: 1, resolvedAlerts: 1,
      });
      now += 15 * 60_000;
      await update([alert(1)]);
      expect(notifier.getMetrics()).toMatchObject({
        activeAlerts: 1, resolvedAlerts: 0,
      });
    } finally {
      await notifier.stop();
      clock.mockRestore();
    }
  },
);
