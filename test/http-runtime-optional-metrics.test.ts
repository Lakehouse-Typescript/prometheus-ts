import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { EventLoopMetrics } from '../src/server/event-loop-metrics.js';
import { renderRuntimeMetrics } from '../src/server/http-runtime-metrics.js';
import { StatusNotifications } from '../src/server/notifications.js';
import { TimeSeriesDatabase } from '../src/tsdb/database.js';

test('renders only metrics for services that are available', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-metrics-'));
  const database = await TimeSeriesDatabase.open({ directory });
  const notifications = new StatusNotifications();
  const eventLoop = new EventLoopMetrics();
  const scrape = {
    getMetrics: () => ({
      pools: [{ jobName: 'api', targetLimit: 2, targets: 1 }],
      exceededTargetLimitTotal: 3,
      exceededNativeHistogramBucketLimitTotal: 4,
      scrapeIterationsMissedTotal: 7,
      startTimestampSynthesisOutOfOrderTotal: 5,
      scrapeFailureLogEnabled: true,
      scrapeFailureLogFailuresTotal: 6,
    }),
  };
  try {
    for (const hasScrape of [false, true]) {
      for (const hasNotifications of [false, true]) {
        const output = await renderRuntimeMetrics(
          database, undefined, undefined, undefined, undefined,
          hasScrape ? scrape as never : undefined, undefined,
          hasNotifications ? notifications : undefined, undefined, undefined,
          undefined, new Map(), new Map(), 'test', eventLoop,
        );
        expect(output).toContain('prometheus_ts_build_info{version="test"} 1');
        expect(output.includes('prometheus_target_scrape_pool_targets{'))
          .toBe(hasScrape);
        expect(output.includes(
          'prometheus_api_notification_active_subscribers 0',
        )).toBe(hasNotifications);
        if (hasScrape) {
          expect(output).toContain(
            'prometheus_target_scrape_pool_targets{scrape_job="api"} 1',
          );
          expect(output).toContain(
            'prometheus_target_scrape_iterations_missed_total 7',
          );
        }
      }
    }
  } finally {
    notifications.close();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
