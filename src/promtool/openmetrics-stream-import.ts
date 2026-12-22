import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseOpenMetrics2Stream } from '../exposition/openmetrics2-parser.js';
import { parsePrometheusTextStream } from '../exposition/prometheus-text.js';
import { normalizeLabels, type Label } from '../model/labels.js';
import { createStoredMetricMetadata } from '../model/metadata.js';
import { DEFAULT_BLOCK_DURATION_MS } from '../tsdb/index.js';
import {
  writeStoredPrometheusBlockFromChunks,
} from '../tsdb/prometheus-block/block-writing.js';
import { WriteAheadLog } from '../tsdb/wal.js';
import type { OpenMetricsImportResult } from './openmetrics-import.js';
import { OpenMetricsSpool } from './openmetrics-spool.js';
import { listTsdbBlocks } from './tsdb.js';

export async function createBlocksFromOpenMetricsStream(
  input: AsyncIterable<string | Uint8Array>,
  outputDirectory = 'data',
  customLabels: readonly Label[] = [],
  options: Readonly<{
    enableOpenMetrics2?: boolean;
    signal?: AbortSignal;
    temporaryDirectory?: string;
  }> = {},
): Promise<OpenMetricsImportResult> {
  const labels = normalizeLabels(customLabels);
  const spool = await OpenMetricsSpool.create(
    labels,
    options.enableOpenMetrics2 ?? false,
    options.temporaryDirectory ?? outputDirectory,
  );
  const createdBlockIds = new Set<string>();
  const blockDirectory = join(outputDirectory, 'blocks');
  let importedSamples = 0;
  try {
    const sink = {
      sample: (sample: Parameters<typeof spool.addSample>[0], line: number) =>
        spool.addSample(sample, line),
      exemplar: (exemplar: Parameters<typeof spool.addExemplar>[0]) =>
        spool.addExemplar(exemplar),
    };
    const metadata = options.enableOpenMetrics2
      ? await parseOpenMetrics2Stream(
          input,
          {
            timestamp: 0,
            requireSampleTimestamps: true,
            parseStartTimestamps: true,
            scrapeNativeHistograms: true,
            alwaysScrapeClassicHistograms: true,
          },
          sink,
          options.signal,
        )
      : await parsePrometheusTextStream(
          input,
          {
            timestamp: 0,
            timestampUnit: 'seconds',
            requireEndMarker: true,
            requireSampleTimestamps: true,
          },
          sink,
          options.signal,
        );
    await spool.finish(metadata, options.signal);
    await mkdir(blockDirectory, { recursive: true });
    for (const minTime of spool.blocks()) {
      options.signal?.throwIfAborted();
      const block = await writeStoredPrometheusBlockFromChunks(
        blockDirectory,
        () => spool.chunks(minTime, options.signal),
        {
          timeRange: {
            minTime,
            maxTime: minTime + DEFAULT_BLOCK_DURATION_MS,
          },
        },
      );
      if (!block) {
        continue;
      }
      createdBlockIds.add(block.meta.ulid);
      importedSamples += block.meta.stats.numSamples;
    }
    const storedMetadata = metadata.map((entry) =>
      createStoredMetricMetadata({ source: 'scrape', metadata: entry }),
    );
    if (storedMetadata.length > 0 || spool.exemplars > 0) {
      const wal = await WriteAheadLog.open(join(outputDirectory, 'wal'));
      try {
        if (storedMetadata.length > 0) {
          await wal.wal.append([], [], storedMetadata);
        }
        for await (const batch of spool.exemplarBatches(options.signal)) {
          await wal.wal.append([], batch);
        }
      } finally {
        await wal.wal.close();
      }
    }
    const summaries =
      createdBlockIds.size === 0
        ? []
        : (await listTsdbBlocks(outputDirectory)).filter((block) =>
            createdBlockIds.has(block.ulid),
          );
    return Object.freeze({
      blocks: Object.freeze(summaries),
      importedSamples,
      importedExemplars: spool.exemplars,
      importedMetadataFamilies: metadata.length,
    });
  } catch (error) {
    await Promise.allSettled(
      [...createdBlockIds].map((id) =>
        rm(join(blockDirectory, id), { recursive: true, force: true }),
      ),
    );
    throw error;
  } finally {
    await spool.close();
  }
}
