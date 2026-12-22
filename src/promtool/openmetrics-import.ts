import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createExemplar } from '../model/exemplar.js';
import { labelsFingerprint, normalizeLabels, withLabels, type Label } from '../model/labels.js';
import { createStoredMetricMetadata } from '../model/metadata.js';
import { createStoredSample, samplesEqual, type Sample, type TimeSeries } from '../model/sample.js';
import { parseOpenMetrics2 } from '../exposition/openmetrics2.js';
import { parsePrometheusTextWithMetadata } from '../exposition/prometheus-text.js';
import { DEFAULT_BLOCK_DURATION_MS, writePrometheusBlock } from '../tsdb/index.js';
import { WriteAheadLog } from '../tsdb/wal.js';
import { listTsdbBlocks, type TsdbBlockSummary } from './tsdb.js';
export {
  createBlocksFromOpenMetricsStream,
} from './openmetrics-stream-import.js';

export type OpenMetricsImportResult = Readonly<{
  blocks: readonly TsdbBlockSummary[];
  importedSamples: number;
  importedExemplars: number;
  importedMetadataFamilies: number;
}>;

export async function createBlocksFromOpenMetrics(
  source: string,
  outputDirectory = 'data',
  customLabels: readonly Label[] = [],
  options: Readonly<{ enableOpenMetrics2?: boolean }> = {},
): Promise<OpenMetricsImportResult> {
  const labelsToApply = normalizeLabels(customLabels);
  const parsed = options.enableOpenMetrics2
    ? parseOpenMetrics2(source, {
      timestamp: 0,
      requireSampleTimestamps: true,
      parseStartTimestamps: true,
      scrapeNativeHistograms: true,
      alwaysScrapeClassicHistograms: true,
    })
    : parsePrometheusTextWithMetadata(source, {
      timestamp: 0,
      timestampUnit: 'seconds',
      requireEndMarker: true,
      requireSampleTimestamps: true,
      parseStartTimestamps: true,
    });
  const blocks = new Map<number, Map<string, { labels: readonly Label[]; samples: Map<number, Sample> }>>();

  for (const sample of parsed.samples) {
    const labels = withLabels(sample.labels, labelsToApply, { overwrite: true });
    const importedSample = createStoredSample({ ...sample, labels });
    const blockStart = Math.floor(importedSample.timestamp / DEFAULT_BLOCK_DURATION_MS) * DEFAULT_BLOCK_DURATION_MS;
    const blockSeries = blocks.get(blockStart) ?? new Map();
    const fingerprint = labelsFingerprint(labels);
    const series = blockSeries.get(fingerprint) ?? { labels, samples: new Map() };
    const existing = series.samples.get(importedSample.timestamp);
    if (existing) {
      if (!samplesEqual(existing, importedSample)) {
        throw new TypeError(`OpenMetrics input contains conflicting samples for ${fingerprint} at ${importedSample.timestamp}`);
      }
    } else {
      series.samples.set(importedSample.timestamp, importedSample);
    }
    blockSeries.set(fingerprint, series);
    blocks.set(blockStart, blockSeries);
  }

  const blockDirectory = join(outputDirectory, 'blocks');
  const createdBlockIds: string[] = [];
  let importedSamples = 0;
  try {
    await mkdir(blockDirectory, { recursive: true });
    for (const [minTime, seriesByFingerprint] of [...blocks].sort(([left], [right]) => left - right)) {
      const maxTime = minTime + DEFAULT_BLOCK_DURATION_MS;
      if (!Number.isSafeInteger(minTime) || !Number.isSafeInteger(maxTime)) {
        throw new RangeError(`OpenMetrics sample time range at ${minTime} is outside the supported timestamp range`);
      }
      const series: TimeSeries[] = [...seriesByFingerprint.values()].map(({ labels, samples }) => Object.freeze({
        labels,
        samples: Object.freeze([...samples.values()].sort((left, right) => left.timestamp - right.timestamp)),
      }));
      const block = await writePrometheusBlock(blockDirectory, series, { timeRange: { minTime, maxTime } });
      createdBlockIds.push(block.meta.ulid);
      importedSamples += block.meta.stats.numSamples;
    }

    const storedMetadata = parsed.metadata.map((metadata) => createStoredMetricMetadata({ source: 'scrape', metadata }));
    const exemplars = parsed.exemplars.map((exemplar) => createExemplar({
      ...exemplar,
      seriesLabels: withLabels(exemplar.seriesLabels, labelsToApply, { overwrite: true }),
    }));
    if (storedMetadata.length > 0 || exemplars.length > 0) {
      const wal = await WriteAheadLog.open(join(outputDirectory, 'wal'));
      try {
        await wal.wal.append([], exemplars, storedMetadata);
      } finally {
        await wal.wal.close();
      }
    }
  } catch (error) {
    await Promise.allSettled(createdBlockIds.map((id) => rm(join(blockDirectory, id), { recursive: true, force: true })));
    throw error;
  }

  const summaries = createdBlockIds.length === 0
    ? []
    : (await listTsdbBlocks(outputDirectory)).filter((block) => createdBlockIds.includes(block.ulid));
  return Object.freeze({
    blocks: Object.freeze(summaries),
    importedSamples,
    importedExemplars: parsed.exemplars.length,
    importedMetadataFamilies: parsed.metadata.length,
  });
}
