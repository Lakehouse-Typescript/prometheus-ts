import { setImmediate as scheduleImmediate } from 'node:timers';
import { expect, test, vi } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import type {
  ParsedPrometheusText,
} from '../src/exposition/prometheus-text.js';
import { createExemplar } from '../src/model/exemplar.js';
import { labelsFingerprint, normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { ScrapeManager } from '../src/scrape/manager.js';
import { createTargetLists, type Target } from '../src/scrape/targets.js';

test('transforms large scrapes cooperatively and preserves metadata', async () => {
  const config = parsePrometheusConfig({ scrape_configs: [{
    job_name: 'services', static_configs: [{ targets: ['service:80'] }],
  }] });
  const target = createTargetLists(config).activeTargets[0]!;
  const manager = new ScrapeManager(config, { append: async () => undefined },
    process.cwd(), { enableMetadataRelabeling: true,
      synthesizeStartTimestamps: true });
  const samples = Array.from({ length: 1_025 }, (_, index) => createSample({
    labels: normalizeLabels([{ name: '__name__', value: `metric_${index}` }]),
    timestamp: 2_000, value: index,
  }));
  const parsed: ParsedPrometheusText = {
    samples,
    exemplars: samples.map((sample) => createExemplar({
      seriesLabels: sample.labels, labels: [{ name: 'trace_id', value: 'x' }],
      timestamp: sample.timestamp, value: sample.value,
    })),
    metadata: samples.map((_, index) => createMetricMetadata({
      metricFamilyName: `metric_${index}`, type: 'gauge', help: '', unit: '',
    })),
    explicitTimestampSeries: samples.map(({ labels }) =>
      labelsFingerprint(labels)),
  };
  const transform = manager as unknown as {
    transformParsedScrape(
      target: Target, parsed: ParsedPrometheusText,
      converted: Pick<ParsedPrometheusText,
        'samples' | 'exemplars' | 'explicitTimestampSeries'>,
      signal: AbortSignal,
    ): Promise<{
      samples: Sample[]; exemplars: unknown[]; metricMetadata: unknown[];
    }>;
  };
  const result = await transform.transformParsedScrape(
    target, parsed, parsed, new AbortController().signal,
  );
  expect(result.samples).toHaveLength(samples.length);
  expect(result.exemplars).toHaveLength(samples.length);
  expect(result.metricMetadata).toHaveLength(samples.length);
  const controller = new AbortController();
  const cancelled = new Error('scrape cancelled');
  scheduleImmediate(() => controller.abort(cancelled));
  await expect(transform.transformParsedScrape(target, parsed, parsed,
    controller.signal)).rejects.toBe(cancelled);
});

test('records and marks large scrape cycles stale cooperatively', async () => {
  const config = parsePrometheusConfig({ scrape_configs: [{
    job_name: 'services', static_configs: [{ targets: ['service:80'] }],
  }] });
  const target = createTargetLists(config).activeTargets[0]!;
  const appendWithData = vi.fn(async (
    _samples: readonly Sample[], _exemplars: readonly unknown[],
    _metadata: readonly unknown[], _source: string,
  ) => 0);
  const manager = new ScrapeManager(config, {
    append: async () => undefined, appendWithData,
  });
  const runner = manager as unknown as {
    recordScrapeCycle(
      target: Target, cycle: unknown, start: number, end: number,
      succeeded: boolean, signal: AbortSignal,
    ): Promise<string | undefined>;
  };
  const samples = Array.from({ length: 1_025 }, (_, index) => createSample({
    labels: normalizeLabels([{ name: '__name__', value: `metric_${index}` }]),
    timestamp: 1_000, value: index,
  }));
  const cycle = {
    samples, exemplars: [], metricMetadata: [],
    explicitTimestampSeries: new Set(),
    synthesisStateAfterScrape: undefined, samplesScraped: samples.length,
    samplesPostMetricRelabeling: samples.length,
    scrapeBodySizeBytes: 100,
    errorText: undefined,
  };
  const signal = new AbortController().signal;
  await runner.recordScrapeCycle(target, cycle, 900, 1_000, true, signal);
  const empty = { ...cycle, samples: [], samplesScraped: 0 };
  await runner.recordScrapeCycle(target, empty, 1_900, 2_000, true, signal);
  const second = appendWithData.mock.calls[1]![0];
  expect(second.filter(({ stale }) => stale)).toHaveLength(1_025);
  expect(second.find(({ labels }) =>
    labels.some(({ name, value }) => name === '__name__'
      && value === 'scrape_series_added'))?.value).toBe(0);

  const controller = new AbortController();
  scheduleImmediate(() => controller.abort());
  await runner.recordScrapeCycle(target, cycle, 2_900, 3_000, true,
    controller.signal);
  expect(appendWithData).toHaveBeenCalledTimes(2);
});

test('shares label sets across scrapes when the label cache is disabled', async () => {
  const config = parsePrometheusConfig({ scrape_configs: [{
    job_name: 'services', static_configs: [{ targets: ['service:80'] }],
  }] });
  const target = createTargetLists(config).activeTargets[0]!;
  const manager = new ScrapeManager(config, { append: async () => undefined },
    process.cwd(), { enableMetadataRelabeling: true });
  const runner = manager as unknown as {
    transformParsedScrape(
      target: Target, parsed: ParsedPrometheusText,
      converted: ParsedPrometheusText, signal: AbortSignal,
    ): Promise<{
      samples: Sample[];
      exemplars: unknown[];
      metricMetadata: unknown[];
      explicitTimestampSeries: Set<string>;
      synthesisStateAfterScrape: unknown;
      sampleCount: number;
    }>;
    recordScrapeCycle(
      target: Target, cycle: unknown, start: number, end: number,
      succeeded: boolean, signal: AbortSignal,
    ): Promise<string | undefined>;
  };
  const signal = new AbortController().signal;
  function parsed(timestamp: number): ParsedPrometheusText {
    return {
      samples: [createSample({
        labels: normalizeLabels([{ name: '__name__', value: 'requests' }]),
        timestamp, value: timestamp,
      })],
      exemplars: [], metadata: [], explicitTimestampSeries: [],
    };
  }
  const firstInput = parsed(1_000);
  const first = await runner.transformParsedScrape(
    target, firstInput, firstInput, signal,
  );
  await runner.recordScrapeCycle(target, {
    ...first, samplesScraped: 1, samplesPostMetricRelabeling: 1,
    scrapeBodySizeBytes: 1, errorText: undefined,
  }, 900, 1_000, true, signal);
  const secondInput = parsed(2_000);
  const second = await runner.transformParsedScrape(
    target, secondInput, secondInput, signal,
  );
  expect(second.samples[0]!.labels).toBe(first.samples[0]!.labels);
  expect(second.samples[0]!.timestamp).toBe(2_000);
});

test('keeps target metadata under relabeled family names', async () => {
  const config = parsePrometheusConfig({ scrape_configs: [{
    job_name: 'services', static_configs: [{ targets: ['service:80'] }],
    metric_relabel_configs: [
      { source_labels: ['__name__'], regex: 'old_(.*)',
        target_label: '__name__', replacement: 'new_$1' },
      { source_labels: ['__name__'], regex: 'dropped', action: 'drop' },
    ],
  }] });
  const target = createTargetLists(config).activeTargets[0]!;
  const manager = new ScrapeManager(config, { append: async () => undefined });
  const sample = (name: string) => createSample({
    labels: normalizeLabels([{ name: '__name__', value: name }]),
    timestamp: 1_000, value: 1,
  });
  const metadata = (name: string, type: 'counter' | 'gauge') =>
    createMetricMetadata({
      metricFamilyName: name, type, help: name, unit: '',
    });
  const samples = [sample('old_requests_total'), sample('dropped'),
    sample('kept')];
  const parsed: ParsedPrometheusText = {
    samples,
    exemplars: [],
    metadata: [metadata('old_requests', 'counter'),
      metadata('dropped', 'gauge'), metadata('kept', 'gauge'),
      metadata('unseen', 'gauge')],
    explicitTimestampSeries: [],
  };
  const transform = manager as unknown as {
    transformParsedScrape(
      target: Target, parsed: ParsedPrometheusText,
      converted: ParsedPrometheusText, signal: AbortSignal,
    ): Promise<{ metricMetadata: unknown[] }>;
  };
  // Like Prometheus, only kept series contribute, under their new names.
  for (let scrape = 0; scrape < 2; scrape += 1) {
    const result = await transform.transformParsedScrape(
      target, parsed, parsed, new AbortController().signal,
    );
    expect(result.metricMetadata).toEqual([
      { ...metadata('old_requests', 'counter'),
        metricFamilyName: 'new_requests' },
      metadata('kept', 'gauge'),
    ]);
  }
});
