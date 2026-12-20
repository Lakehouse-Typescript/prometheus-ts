import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createExemplar } from '../src/model/exemplar.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { createSample } from '../src/model/sample.js';
import * as prometheusBlock from '../src/tsdb/prometheus-block.js';
import { writePrometheusBlock, type PrometheusBlockIndex, type PrometheusBlockMeta } from '../src/tsdb/prometheus-block.js';
import { PrometheusWriteAheadLog } from '../src/tsdb/prometheus-wal.js';
import { createBlocksFromOpenMetrics } from '../src/promtool/openmetrics-import.js';
import { analyzeTsdbBlock, formatTsdbAnalyze } from '../src/promtool/tsdb-analyze.js';
import {
  formatTsdbDump,
  formatTsdbDumpOpenMetrics,
  formatTsdbDumpOpenMetrics2,
  readTsdbDumpData,
  readTsdbDumpSeries,
} from '../src/promtool/tsdb-dump.js';
import { findTsdbBlockDirectory, formatTsdbBlockList, listTsdbBlockDirectories, listTsdbBlocks } from '../src/promtool/tsdb.js';

const statMock = vi.hoisted(() => vi.fn());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) => {
      const implementation = statMock.getMockImplementation();
      return implementation ? implementation(...args) : actual.stat(...args);
    },
  };
});

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-promtool-'));
  directories.push(path);
  return path;
}

const openMetrics = [
  '# HELP requests Request count',
  '# TYPE requests counter',
  '# UNIT requests requests',
  'requests_total{job="api",route="/v1"} 2 1700000000 # {trace_id="abc",span_id="def"} 1 1700000000.5',
  '# EOF',
].join('\n');

describe('promtool TSDB import and inspection', () => {
  test('imports metadata, samples, exemplars and custom labels, then dumps and analyzes the block', async () => {
    const path = await temporaryDirectory();
    const imported = await createBlocksFromOpenMetrics(openMetrics, path, [{ name: 'cluster', value: 'west' }]);
    expect(imported).toMatchObject({ importedSamples: 1, importedExemplars: 1, importedMetadataFamilies: 1 });
    expect(imported.blocks).toHaveLength(1);

    const blockDirectories = await listTsdbBlockDirectories(path);
    expect(blockDirectories).toHaveLength(1);
    expect(await listTsdbBlockDirectories(join(path, 'blocks'))).toEqual(blockDirectories);
    expect(await findTsdbBlockDirectory(path, imported.blocks[0]?.ulid)).toBe(blockDirectories[0]);
    expect(await findTsdbBlockDirectory(path)).toBe(blockDirectories[0]);

    const blocks = await listTsdbBlocks(path);
    expect(blocks[0]).toMatchObject({ numSamples: 1, numSeries: 1, numChunks: 1, durationMs: 7_200_000 });
    expect(formatTsdbBlockList(blocks)).toContain('NUM SAMPLES');
    expect(formatTsdbBlockList(blocks, true)).toContain('UTC');
    expect(formatTsdbBlockList([])).toContain('BLOCK ULID');
    expect(formatTsdbBlockList([{
      ...blocks[0]!, durationMs: 65_000, sizeBytes: 1_048_576,
    }], true)).toContain('1m5s');
    expect(formatTsdbBlockList([{
      ...blocks[0]!, durationMs: 65_250,
    }], true)).toContain('1m5.25s');
    expect(formatTsdbBlockList([{
      ...blocks[0]!, sizeBytes: 1_048_576,
    }], true)).toContain('1.0 MiB');
    expect(formatTsdbBlockList([{ ...blocks[0]!, durationMs: 0 }])).toContain('0s');
    expect(formatTsdbBlockList([{ ...blocks[0]!, durationMs: 999 }])).toContain('999ms');
    expect(formatTsdbBlockList([{ ...blocks[0]!, durationMs: 1_500 }])).toContain('1.5s');
    expect(formatTsdbBlockList([{
      ...blocks[0]!, minTime: Number.MAX_SAFE_INTEGER, maxTime: Number.MAX_SAFE_INTEGER, durationMs: 0,
    }], true)).toContain(String(Number.MAX_SAFE_INTEGER));

    const data = await readTsdbDumpData({ path });
    expect(data.series[0]?.labels).toEqual(expect.arrayContaining([
      { name: '__name__', value: 'requests_total' },
      { name: 'job', value: 'api' },
      { name: 'route', value: '/v1' },
      { name: 'cluster', value: 'west' },
    ]));
    expect(data.series[0]?.samples[0]).toMatchObject({ timestamp: 1_700_000_000_000, value: 2 });
    expect(data.exemplars[0]).toMatchObject({ timestamp: 1_700_000_000_500, value: 1 });
    expect(data.metadata[0]?.metadata).toMatchObject({ metricFamilyName: 'requests', help: 'Request count', type: 'counter', unit: 'requests' });
    expect(await readTsdbDumpSeries({ path })).toEqual(data.series);

    expect(formatTsdbDump(data.series)).toContain('requests_total');
    expect(formatTsdbDump(data.series, 'seriesjson')).toContain('"cluster":"west"');
    const openMetricsDump = formatTsdbDumpOpenMetrics(data);
    expect(openMetricsDump).toContain('# HELP requests Request count');
    expect(openMetricsDump).toContain('trace_id="abc"');
    expect(openMetricsDump).toContain('# EOF');
    expect(formatTsdbDumpOpenMetrics2(data)).toContain('# EOF');

    const analysis = await analyzeTsdbBlock({ path, extended: true, matcher: 'requests_total{job="api"}', limit: 5 });
    expect(analysis).toMatchObject({ matchedSeries: 1, matcher: 'requests_total{job="api"}', extended: { floatChunks: { samplesPerChunk: { count: 1, min: 1, max: 1 } } } });
    expect(formatTsdbAnalyze(analysis)).toContain('Compaction analysis:');
    expect(formatTsdbAnalyze(analysis)).toContain('Highest cardinality metric names:');
  });

  test('accepts OpenMetrics 2 imports and formats native histogram samples', async () => {
    const path = await temporaryDirectory();
    const source = [
      '# TYPE latency histogram',
      'latency {count:2,sum:3,bucket:[1:1,+Inf:2]} 1700000100',
      '# EOF',
    ].join('\n');
    const imported = await createBlocksFromOpenMetrics(source, path, [], { enableOpenMetrics2: true });
    expect(imported.importedSamples).toBe(4);
    const data = await readTsdbDumpData({ path });
    expect(data.series.map((series) => series.labels.find(({ name }) => name === '__name__')?.value))
      .toEqual(expect.arrayContaining(['latency_bucket', 'latency_sum', 'latency_count']));
    expect(formatTsdbDumpOpenMetrics(data)).toContain('latency_bucket');
    expect(formatTsdbDumpOpenMetrics2(data)).toContain('latency');
    const analysis = await analyzeTsdbBlock({ path, extended: true });
    expect(analysis.extended?.floatChunks.samplesPerChunk?.count).toBe(4);

    const native = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'native_latency' }]),
      timestamp: 1_700_000_100_000,
      histogram: {
        representation: 'integer', schema: 0, count: 2n, sum: 3, zeroCount: 0n, zeroThreshold: 0,
        negativeSpans: [], positiveSpans: [{ offset: 0, length: 1 }], negativeDeltas: [], positiveDeltas: [2n],
        customValues: [], counterResetHint: 'unknown',
      },
    });
    expect(formatTsdbDump([{ labels: native.labels, samples: [native] }])).toContain('count:2');
  });

  test('formats float histograms, negative timestamps, and nearest exemplars', () => {
    const histogramLabels = normalizeLabels([{ name: '__name__', value: 'float_histogram' }]);
    const floatHistogram = createNativeHistogramSample({
      labels: histogramLabels,
      timestamp: -1_500,
      histogram: {
        representation: 'float', schema: 0, count: 3.5, sum: 4.25, zeroCount: 0, zeroThreshold: 0,
        negativeSpans: [{ offset: 0, length: 1 }], negativeCounts: [1.25],
        positiveSpans: [{ offset: 0, length: 1 }], positiveCounts: [2.25],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const histogramDump = formatTsdbDump([{ labels: histogramLabels, samples: [floatHistogram] }]);
    expect(histogramDump).toContain('count:3.5');
    expect(histogramDump).toContain('sum:4.25');
    expect(histogramDump).toContain('[');
    expect(histogramDump).toContain('(');
    expect(histogramDump).toContain('1.25');

    const labels = normalizeLabels([
      { name: '__name__', value: 'regular_metric' },
      { name: 'job', value: 'api' },
    ]);
    const samples = [-2_000, -1_000, 0].map((timestamp, index) => createSample({
      labels, timestamp, value: index + 1,
    }));
    const exemplar = (seriesLabels: ReturnType<typeof normalizeLabels>, traceId: string, timestamp: number) => createExemplar({
      seriesLabels,
      labels: normalizeLabels([{ name: 'trace_id', value: traceId }]),
      value: 1,
      timestamp,
    });
    const staleLabels = normalizeLabels([{ name: '__name__', value: 'stale_metric' }]);
    const staleSample = createSample({ labels: staleLabels, timestamp: -1_000, value: Number.NaN, stale: true });
    const missingNameLabels = normalizeLabels([{ name: 'job', value: 'no-name' }]);
    const missingNameSample = createSample({ labels: missingNameLabels, timestamp: -1_000, value: 1 });
    const data = {
      series: [
        { labels, samples },
        { labels: histogramLabels, samples: [floatHistogram] },
        { labels: staleLabels, samples: [staleSample] },
        { labels: missingNameLabels, samples: [missingNameSample] },
      ],
      exemplars: [
        exemplar(labels, 'before', -3_000),
        exemplar(labels, 'collision', -2_500),
        exemplar(labels, 'closer-after', -1_400),
        exemplar(labels, 'tie', -1_500),
        exemplar(labels, 'after', 1_000),
        exemplar(histogramLabels, 'native-only', -1_500),
        exemplar(staleLabels, 'stale-only', -1_000),
      ],
      metadata: [
        {
          metadata: {
            metricFamilyName: 'regular_metric', type: 'gauge' as const,
            help: 'first\\line\nsecond', unit: 'seconds',
          },
          source: 'scrape' as const,
        },
        {
          metadata: { metricFamilyName: 'stale_metric', type: 'gauge' as const, help: '', unit: '' },
          source: 'scrape' as const,
        },
      ],
    };
    const output = formatTsdbDumpOpenMetrics(data);
    expect(output).toContain('regular_metric{job="api"} 1 -2.000 # {trace_id="before"}');
    expect(output).toContain('regular_metric{job="api"} 2 -1.000 # {trace_id="closer-after"}');
    expect(output).toContain('regular_metric{job="api"} 3 0.000 # {trace_id="after"}');
    expect(output).toContain('# HELP regular_metric first\\\\line\\nsecond');
    expect(output).not.toContain('stale_metric NaN');
    expect(output).not.toContain('float_histogram ');
    expect(output).not.toContain('no-name');
    expect(output).toContain('# EOF');
  });

  test('requires OpenMetrics 2 for UTF-8 metric and label names', () => {
    const series = (metric: string, label: string) => {
      const labels = normalizeLabels([
        { name: '__name__', value: metric },
        { name: label, value: 'api' },
      ]);
      return {
        series: [{
          labels,
          samples: [createSample({ labels, timestamp: 1_000, value: 1 })],
        }],
        exemplars: [], metadata: [],
      };
    };
    const metric = series('réponses', 'job');
    const label = series('responses', 'service.name');
    expect(() => formatTsdbDumpOpenMetrics(metric))
      .toThrow('cannot represent metric name');
    expect(() => formatTsdbDumpOpenMetrics(label))
      .toThrow('cannot represent label name');
    expect(formatTsdbDumpOpenMetrics2(metric)).toContain('réponses');
    expect(formatTsdbDumpOpenMetrics2(label)).toContain('service.name');
  });

  test('requires OpenMetrics 2 for UTF-8 exemplar labels', () => {
    const labels = normalizeLabels([{ name: '__name__', value: 'requests' }]);
    const data = {
      series: [{
        labels, samples: [createSample({ labels, timestamp: 1_000, value: 1 })],
      }],
      exemplars: [createExemplar({
        seriesLabels: labels, labels: [{ name: 'trace.id', value: 'abc' }],
        timestamp: 1_000, value: 1,
      })],
      metadata: [],
    };
    expect(() => formatTsdbDumpOpenMetrics(data))
      .toThrow('cannot represent label name');
    expect(formatTsdbDumpOpenMetrics2(data)).toContain('trace.id');
  });

  test('filters dumps by time and selector, and validates paths, matchers, and limits', async () => {
    const path = await temporaryDirectory();
    await createBlocksFromOpenMetrics(openMetrics, path);
    expect((await readTsdbDumpData({ path, minTime: 1_700_000_000_001 })).series).toEqual([]);
    expect((await readTsdbDumpData({ path, matchers: ['requests_total{job="other"}'] })).series).toEqual([]);
    await expect(readTsdbDumpData({ path, minTime: 2, maxTime: 1 })).rejects.toThrow('minTime <= maxTime');
    await expect(readTsdbDumpData({ path, matchers: ['requests_total[5m]'] })).rejects.toThrow('instant metric selector');
    await expect(findTsdbBlockDirectory(path, '00000000000000000000000000')).rejects.toThrow('was not found');
    await expect(findTsdbBlockDirectory(join(path, 'missing'))).rejects.toThrow();
    await expect(analyzeTsdbBlock({ path, limit: -1 })).rejects.toThrow('--limit');
    await expect(analyzeTsdbBlock({ path, matcher: 'sum(requests_total)' })).rejects.toThrow('single instant metric selector');
    await expect(analyzeTsdbBlock({ path, matcher: 'requests_total[5m]' })).rejects.toThrow('single instant metric selector');
  });

  test('reads an empty default data directory', async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, 'data', 'wal'), { recursive: true });
    const originalWorkingDirectory = process.cwd();
    try {
      process.chdir(root);
      await expect(readTsdbDumpData()).resolves.toEqual({ series: [], exemplars: [], metadata: [] });
    } finally {
      process.chdir(originalWorkingDirectory);
    }
  });

  test('includes samples replayed from the Prometheus WAL', async () => {
    const path = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'wal_metric' }, { name: 'job', value: 'api' }]);
    const opened = await PrometheusWriteAheadLog.open(join(path, 'wal'));
    await opened.wal.append([createSample({ labels, timestamp: 1_700_000_000_000, value: 5 })]);
    await opened.wal.close();

    await expect(readTsdbDumpData({ path })).resolves.toMatchObject({
      series: [{ labels, samples: [{ timestamp: 1_700_000_000_000, value: 5 }] }],
    });
  });

  test('removes blocks already written when a later timestamp cannot form a safe block range', async () => {
    const path = await temporaryDirectory();
    const source = [
      'metric 1 1700000000',
      'metric 2 9007199254740',
      '# EOF',
    ].join('\n');
    await expect(createBlocksFromOpenMetrics(source, path)).rejects.toThrow('outside the supported timestamp range');
    const blockPath = join(path, 'blocks');
    expect(await readdir(blockPath)).toEqual([]);
    expect(await listTsdbBlockDirectories(await temporaryDirectory())).toEqual([]);
  });

  test('sorts imported samples and rejects conflicting samples at the same timestamp', async () => {
    const sortedPath = await temporaryDirectory();
    const sortedSource = [
      'sample 2 1700000001',
      'sample 1 1700000000',
      '# EOF',
    ].join('\n');
    await expect(createBlocksFromOpenMetrics(sortedSource, sortedPath)).resolves.toMatchObject({ importedSamples: 2 });
    await expect(readTsdbDumpData({ path: sortedPath })).resolves.toMatchObject({
      series: [{ samples: [{ timestamp: 1_700_000_000_000 }, { timestamp: 1_700_000_001_000 }] }],
    });

    const conflictPath = await temporaryDirectory();
    const conflictingSource = [
      '# TYPE sample gauge',
      'sample 1 1700000000',
      'sample 2 1700000000',
      '# EOF',
    ].join('\n');
    await expect(createBlocksFromOpenMetrics(conflictingSource, conflictPath))
      .rejects.toThrow('contains conflicting samples');
  });

  test('deduplicates repeated samples across blocks and rejects conflicting block samples', async () => {
    const path = await temporaryDirectory();
    const labels = normalizeLabels([{ name: '__name__', value: 'shared_metric' }]);
    const first = createSample({ labels, timestamp: 1_000, value: 1 });
    const repeated = createSample({ labels, timestamp: 1_000, value: 1 });
    const conflicting = createSample({ labels, timestamp: 1_000, value: 2 });
    const timeRange = { minTime: 0, maxTime: 2_000 };

    await writePrometheusBlock(path, [{ labels, samples: [first] }], { timeRange });
    await writePrometheusBlock(path, [{ labels, samples: [repeated] }], { timeRange });
    await expect(readTsdbDumpData({ path })).resolves.toMatchObject({
      series: [{ samples: [{ timestamp: 1_000, value: 1 }] }],
    });

    await writePrometheusBlock(path, [{ labels, samples: [conflicting] }], { timeRange });
    await expect(readTsdbDumpData({ path })).rejects.toThrow('contains conflicting samples');
  });

  test('sorts replayed metadata and exemplars in dump data', async () => {
    const path = await temporaryDirectory();
    const source = [
      '# HELP z_metric Z\\nhelp\\\\path',
      '# TYPE z_metric gauge',
      '# UNIT z_metric seconds',
      'z_metric{job="api"} 1 1700000000 # {trace_id="z-first"} 1 1700000000.5',
      'z_metric{job="api"} 2 1700000002 # {trace_id="z-second"} 2 1700000001.5',
      '# TYPE bare_metric gauge',
      'bare_metric 1 1700000001',
      '# TYPE a_metric gauge',
      'a_metric{job="api"} 1 1700000000 # {trace_id="a"} 1 1699999999.5',
      '# EOF',
    ].join('\n');
    await createBlocksFromOpenMetrics(source, path);
    const data = await readTsdbDumpData({ path });

    expect(data.metadata.map(({ metadata }) => metadata.metricFamilyName)).toEqual([
      'a_metric', 'bare_metric', 'z_metric',
    ]);
    expect(data.exemplars.map(({ labels }) => labels[0]?.value)).toEqual(['a', 'z-first', 'z-second']);
    const output = formatTsdbDumpOpenMetrics(data);
    expect(output).toContain('# HELP z_metric Z\\nhelp\\\\path');
    expect(output).toContain('# UNIT z_metric seconds');
    expect(output).toContain('z_metric{job="api"} 1 1700000000.000 # {trace_id="z-first"}');
    expect(output).toContain('z_metric{job="api"} 2 1700000002.000 # {trace_id="z-second"}');
    expect(output).toContain('# TYPE bare_metric gauge');
  });

  test('deduplicates identical samples and imports empty input without creating a block', async () => {
    const duplicatePath = await temporaryDirectory();
    const duplicateSource = [
      '# TYPE sample gauge',
      'sample 1 1700000000',
      'sample 1 1700000000',
      '# EOF',
    ].join('\n');
    await expect(createBlocksFromOpenMetrics(duplicateSource, duplicatePath))
      .resolves.toMatchObject({ importedSamples: 1 });

    const emptyPath = await temporaryDirectory();
    await expect(createBlocksFromOpenMetrics('# EOF', emptyPath)).resolves.toMatchObject({
      blocks: [], importedSamples: 0, importedExemplars: 0, importedMetadataFamilies: 0,
    });
  });

  test('sorts multiple block directory names deterministically', async () => {
    const path = await temporaryDirectory();
    const later = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
    const earlier = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    await mkdir(join(path, later));
    await mkdir(join(path, earlier));

    await expect(listTsdbBlockDirectories(path)).resolves.toEqual([
      join(path, earlier), join(path, later),
    ]);
  });

  test('sorts and validates block summaries and latest-directory lookups', async () => {
    const path = await temporaryDirectory();
    const ids = [
      '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      '01ARZ3NDEKTSV4RRFFQ69G5FAW',
      '01ARZ3NDEKTSV4RRFFQ69G5FAX',
    ];
    for (const id of ids) {await mkdir(join(path, id));}
    await symlink(join(path, 'external-file'), join(path, ids[0]!, 'linked-file'));

    const metadata = new Map<string, PrometheusBlockMeta>([
      [ids[0]!, {
        ulid: ids[0]!, minTime: 10, maxTime: 20,
        stats: { numSamples: 1, numFloatSamples: 1, numHistogramSamples: 0, numSeries: 1, numChunks: 1 },
        compaction: { level: 1, sources: [] }, version: 1,
      }],
      [ids[1]!, {
        ulid: ids[1]!, minTime: 10, maxTime: 30,
        stats: { numSamples: 2, numFloatSamples: 2, numHistogramSamples: 0, numSeries: 1, numChunks: 1 },
        compaction: { level: 1, sources: [] }, version: 1,
      }],
      [ids[2]!, {
        ulid: ids[2]!, minTime: 20, maxTime: 30,
        stats: { numSamples: 3, numFloatSamples: 3, numHistogramSamples: 0, numSeries: 1, numChunks: 1 },
        compaction: { level: 1, sources: [] }, version: 1,
      }],
    ]);
    const reader = vi.spyOn(prometheusBlock, 'readPrometheusBlockMeta').mockImplementation(async (directory) => {
      const meta = metadata.get(basename(directory));
      if (!meta) {throw new TypeError(`No mocked metadata for ${directory}`);}
      return meta;
    });
    try {
      await expect(listTsdbBlocks(path)).resolves.toMatchObject([
        { ulid: ids[0], minTime: 10 }, { ulid: ids[1], minTime: 10 }, { ulid: ids[2], minTime: 20 },
      ]);
      await expect(findTsdbBlockDirectory(path)).resolves.toBe(join(path, ids[2]!));
      await expect(findTsdbBlockDirectory(path, ids[1])).resolves.toBe(join(path, ids[1]!));
    } finally {
      reader.mockRestore();
    }
  });

  test('rejects mismatched metadata and unsafe block durations or sizes', async () => {
    const path = await temporaryDirectory();
    const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const directory = join(path, id);
    await mkdir(directory);
    const validMeta: PrometheusBlockMeta = {
      ulid: id, minTime: 0, maxTime: 1,
      stats: { numSamples: 0, numFloatSamples: 0, numHistogramSamples: 0, numSeries: 0, numChunks: 0 },
      compaction: { level: 1, sources: [] }, version: 1,
    };
    const reader = vi.spyOn(prometheusBlock, 'readPrometheusBlockMeta');
    try {
      reader.mockResolvedValue({ ...validMeta, ulid: 'different' });
      await expect(listTsdbBlocks(path)).rejects.toThrow('does not match metadata ULID');
      await expect(findTsdbBlockDirectory(path)).rejects.toThrow('does not match metadata ULID');

      reader.mockResolvedValue({ ...validMeta, minTime: -Number.MAX_SAFE_INTEGER, maxTime: Number.MAX_SAFE_INTEGER });
      await expect(listTsdbBlocks(path)).rejects.toThrow('duration exceeds the supported integer range');
    } finally {
      reader.mockRestore();
    }

    const sizePath = await temporaryDirectory();
    await createBlocksFromOpenMetrics(openMetrics, sizePath);
    statMock.mockResolvedValue({ size: Number.MAX_SAFE_INTEGER } as never);
    try {
      await expect(listTsdbBlocks(sizePath)).rejects.toThrow('Block size exceeds the supported integer range');
    } finally {
      statMock.mockReset();
    }
  });

  test('analyzes native histogram chunk details and formats short block durations', async () => {
    const path = await temporaryDirectory();
    const native = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'request_duration' }, { name: 'job', value: 'api' }]),
      timestamp: 1_000,
      histogram: {
        representation: 'integer', schema: 0, count: 3n, sum: 4, zeroCount: 0n, zeroThreshold: 0,
        negativeSpans: [], negativeDeltas: [], positiveSpans: [{ offset: 0, length: 2 }],
        positiveDeltas: [2n, -1n], customValues: [], counterResetHint: 'unknown',
      },
    });
    await writePrometheusBlock(path, [{ labels: native.labels, samples: [native] }], {
      timeRange: { minTime: 0, maxTime: 15_000 },
    });

    const analysis = await analyzeTsdbBlock({ path, extended: true });
    expect(analysis.extended?.histogramChunks).toMatchObject({
      samplesPerChunk: { count: 1, min: 1, max: 1 },
      bucketsPerChunk: { count: 1, min: 2, max: 2 },
    });
    expect(formatTsdbAnalyze(analysis)).toContain('15s');
    expect(formatTsdbAnalyze({ ...analysis, block: { ...analysis.block, durationMs: 65_000 } })).toContain('1m5s');
  });

  test('covers analyzer boundaries, invalid index details, and formatter durations', async () => {
    const path = await temporaryDirectory();
    const labels = normalizeLabels([{ name: 'job', value: 'api' }]);
    const written = await writePrometheusBlock(path, [{
      labels,
      samples: [{ labels, timestamp: 500, value: 1 }],
    }], { timeRange: { minTime: 0, maxTime: 1_000 } });
    const index = (
      series: PrometheusBlockIndex['series'],
      meta: PrometheusBlockIndex['meta'] = written.meta,
    ): PrometheusBlockIndex => ({ directory: written.directory, meta, series });

    const regularAnalysis = await analyzeTsdbBlock({ path });
    expect(regularAnalysis.extended).toBeUndefined();
    expect(formatTsdbAnalyze(regularAnalysis)).not.toContain('Compaction analysis:');
    const formatDuration = (durationMs: number): string => formatTsdbAnalyze({
      ...regularAnalysis,
      block: { ...regularAnalysis.block, durationMs },
    });
    expect(formatDuration(0)).toContain('Duration: 0s');
    expect(formatDuration(999)).toContain('Duration: 999ms');
    expect(formatDuration(1_001)).toContain('Duration: 1.001s');
    expect(formatDuration(3_661_000)).toContain('Duration: 1h1m1s');

    const reader = vi.spyOn(prometheusBlock, 'readPrometheusBlockIndex');
    try {
      reader.mockResolvedValueOnce(index([{
        labels,
        minTime: 500,
        maxTime: 500,
        chunks: [{ minTime: 500, maxTime: 500 }],
      }]));
      await expect(analyzeTsdbBlock({ path, extended: true }))
        .rejects.toThrow('requires decoded chunk details');

      reader.mockResolvedValueOnce(index([{
        labels,
        minTime: 500,
        maxTime: 500,
        chunks: [{
          minTime: 500, maxTime: 500, encoding: 2, dataBytes: 0, recordBytes: 0, numSamples: 1,
        }],
      }]));
      const zeroByteHistogram = await analyzeTsdbBlock({ path, extended: true });
      expect(zeroByteHistogram.extended).toMatchObject({
        totalEncodedChunkBytes: 0,
        histogramChunks: { bucketsPerChunk: { count: 1, min: 0, max: 0 } },
        topMetricNamesByEncodedChunkBytes: [{ name: '', bytes: 0, percentage: 0 }],
      });

      reader.mockResolvedValueOnce(index([]));
      const emptyAnalysis = await analyzeTsdbBlock({ path, extended: true, limit: 0 });
      expect(emptyAnalysis).toMatchObject({ matchedSeries: 0, highestCardinalityLabels: [], extended: { topMetricNamesByEncodedChunkBytes: [] } });
      expect(formatTsdbAnalyze(emptyAnalysis)).toContain('Highest cardinality labels:\nN/A');

      reader.mockResolvedValueOnce(index([{
        labels,
        minTime: -1,
        maxTime: 1_001,
        chunks: [],
      }]));
      await expect(analyzeTsdbBlock({ path })).rejects.toThrow('falls outside the block time range');

      reader.mockResolvedValueOnce(index([], {
        ...written.meta,
        minTime: -Number.MAX_SAFE_INTEGER,
        maxTime: Number.MAX_SAFE_INTEGER,
      }));
      await expect(analyzeTsdbBlock({ path })).rejects.toThrow('duration exceeds the supported integer range');
    } finally {
      reader.mockRestore();
    }
  });

  test('uses the default data directory when no path is supplied', async () => {
    const path = await temporaryDirectory();
    await mkdir(join(path, 'data'));
    const previousDirectory = process.cwd();
    try {
      process.chdir(path);
      await expect(analyzeTsdbBlock()).rejects.toThrow('No TSDB blocks found');
    } finally {
      process.chdir(previousDirectory);
    }
  });
});
