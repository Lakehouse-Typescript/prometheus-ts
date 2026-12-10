import { copyFile, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createExemplar } from '../src/model/exemplar.js';
import { normalizeLabels } from '../src/model/labels.js';
import { createMetricMetadata, createStoredMetricMetadata } from '../src/model/metadata.js';
import { createNativeHistogramSample } from '../src/model/histogram.js';
import { createSample } from '../src/model/sample.js';
import { readMemorySnapshot, writeMemorySnapshot, type MemorySnapshot } from '../src/tsdb/memory-snapshot.js';
import { PrometheusWriteAheadLog } from '../src/tsdb/prometheus-wal.js';
import { readWriteAheadLog, WriteAheadLog } from '../src/tsdb/wal.js';

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-ts-wal-'));
  directories.push(path);
  return path;
}

const labels = normalizeLabels([{ name: '__name__', value: 'requests_total' }, { name: 'job', value: 'api' }]);
const floatSample = createSample({ labels, timestamp: 1_000, value: -0, startTimestamp: 500 });
const staleFloatSample = createSample({
  labels: normalizeLabels([{ name: '__name__', value: 'stale_metric' }]), timestamp: 3_000, value: NaN, stale: true,
});
const histogramSample = createNativeHistogramSample({
  labels: normalizeLabels([{ name: '__name__', value: 'latency' }]),
  timestamp: 2_000,
  histogram: {
    representation: 'integer', schema: 0, count: 3n, sum: 1.5, zeroCount: 1n, zeroThreshold: 0.25,
    negativeSpans: [], negativeDeltas: [], positiveSpans: [{ offset: 0, length: 1 }], positiveDeltas: [2n],
    customValues: [], counterResetHint: 'unknown',
  },
});
const staleHistogramSample = createNativeHistogramSample({
  ...histogramSample,
  timestamp: 4_000,
  stale: true,
  histogram: { ...histogramSample.histogram, sum: NaN },
});
const histogramWithStartTimestamp = createNativeHistogramSample({
  labels: normalizeLabels([{ name: '__name__', value: 'latency_with_start' }]),
  timestamp: 2_500,
  startTimestamp: 1_500,
  histogram: histogramSample.histogram,
});
const exemplar = createExemplar({
  seriesLabels: labels,
  labels: [{ name: 'trace_id', value: 'abc' }],
  value: 2,
  timestamp: 1_500,
});
const metadata = createStoredMetricMetadata({
  metadata: createMetricMetadata({ metricFamilyName: 'requests', type: 'counter', help: 'Requests', unit: 'requests' }),
  source: 'scrape',
});

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('memory snapshots', () => {
  test('round trips float, histogram, exemplar and metadata values with a checked envelope', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, 'memory-snapshot.json');
    const snapshot: MemorySnapshot = {
      version: 1,
      generation: 'generation-1',
      segmentIndex: 2,
      offset: 128,
      segmentChecksum: 'a'.repeat(64),
      nextSeriesRef: '4',
      series: [
        { ref: '1', labels },
        { ref: '2', labels: histogramSample.labels },
        { ref: '3', labels: histogramWithStartTimestamp.labels },
      ],
      samples: [floatSample, histogramSample, staleFloatSample, staleHistogramSample, histogramWithStartTimestamp],
      exemplars: [exemplar],
      metadata: [metadata],
    };
    await writeMemorySnapshot(path, snapshot);
    const decoded = await readMemorySnapshot(path);
    expect(decoded?.samples[0]?.value).toBe(-0);
    expect(decoded?.samples[0]?.startTimestamp).toBe(500);
    expect(decoded?.samples[1]).toMatchObject({ kind: 'histogram', histogram: { count: 3n, positiveDeltas: [2n] } });
    expect(decoded?.samples[2]).toMatchObject({ stale: true, value: NaN });
    expect(decoded?.samples[3]).toMatchObject({ kind: 'histogram', stale: true, histogram: { sum: NaN } });
    expect(decoded?.samples[4]?.startTimestamp).toBe(1_500);
    expect(decoded?.exemplars).toEqual([exemplar]);
    expect(decoded?.metadata).toEqual([metadata]);
    expect(await readMemorySnapshot(join(directory, 'missing.json'))).toBeUndefined();

    const envelope = JSON.parse(await (await import('node:fs/promises')).readFile(path, 'utf8')) as { sha256: string; payload: string };
    await writeFile(path, JSON.stringify({ version: 1, ...envelope, sha256: '0'.repeat(64) }));
    await expect(readMemorySnapshot(path)).rejects.toThrow('checksum mismatch');
  });

  test('rejects invalid snapshot envelopes and revives non-finite values', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, 'broken.json');
    await writeFile(path, JSON.stringify({ version: 2, payload: '{}', sha256: 'x' }));
    await expect(readMemorySnapshot(path)).rejects.toThrow('Invalid memory snapshot file');
    await writeFile(path, '{');
    await expect(readMemorySnapshot(path)).rejects.toThrow();
  });

  test('propagates directory read errors and removes temporary files after rename failure', async () => {
    const directory = await temporaryDirectory();
    await expect(readMemorySnapshot(directory)).rejects.toMatchObject({ code: 'EISDIR' });

    const target = join(directory, 'existing-directory');
    await mkdir(target);
    const snapshot: MemorySnapshot = {
      version: 1,
      generation: 'generation',
      segmentIndex: 0,
      offset: 0,
      segmentChecksum: 'a'.repeat(64),
      nextSeriesRef: '1',
      series: [],
      samples: [],
      exemplars: [],
      metadata: [],
    };
    await expect(writeMemorySnapshot(target, snapshot)).rejects.toThrow();
    await expect(readdir(directory)).resolves.toEqual(['existing-directory']);
  });

  test('validates snapshot payload fields, references, samples, exemplars and metadata', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, 'payload.json');
    const valid = {
      version: 1,
      generation: 'generation',
      segmentIndex: 0,
      offset: 0,
      segmentChecksum: 'a'.repeat(64),
      nextSeriesRef: '1',
      series: [],
      samples: [],
      exemplars: [],
      metadata: [],
    };
    const writePayload = async (payload: unknown) => {
      const serialized = JSON.stringify(payload);
      await writeFile(path, JSON.stringify({
        version: 1,
        payload: serialized,
        sha256: createHash('sha256').update(serialized).digest('hex'),
      }));
    };

    const invalid: readonly unknown[] = [
      { ...valid, version: 2 },
      { ...valid, segmentIndex: -1 },
      { ...valid, offset: Number.NaN },
      { ...valid, segmentChecksum: 'bad' },
      { ...valid, nextSeriesRef: 'x' },
      { ...valid, series: {} },
      { ...valid, samples: {} },
      { ...valid, exemplars: {} },
      { ...valid, metadata: {} },
      { ...valid, series: [{}] },
      { ...valid, series: [{ ref: '1', labels: [{ name: 1, value: 'x' }] }] },
      { ...valid, series: [{ ref: '1', labels: [] }, { ref: '1', labels: [] }], nextSeriesRef: '2' },
      { ...valid, series: [{ ref: '1', labels: [] }, { ref: '2', labels: [] }], nextSeriesRef: '3' },
      { ...valid, series: [{ ref: '1', labels: [] }], nextSeriesRef: '1' },
      { ...valid, samples: [{}] },
      { ...valid, samples: [null] },
      { ...valid, samples: [{ kind: 'other', labels: [], timestamp: 1 }] },
      { ...valid, samples: [{ kind: 'float', labels: [], timestamp: 1, value: '1' }] },
      { ...valid, samples: [{ kind: 'histogram', labels: [], timestamp: 1, histogram: null }] },
      { ...valid, samples: [{ kind: 'float', labels: [], timestamp: 1, value: { $bigint: 'bad' } }] },
      { ...valid, samples: [{ kind: 'float', labels: [], timestamp: 1, value: { $number: 'not-a-number' } }] },
      { ...valid, exemplars: [{}] },
      { ...valid, metadata: [{}] },
      { ...valid, metadata: [{
        metadata: { metricFamilyName: 'm', type: 1, help: 'h', unit: 'u' }, source: 'scrape',
      }] },
      { ...valid, metadata: [{
        metadata: { metricFamilyName: 'm', type: 'gauge', help: 1, unit: 'u' }, source: 'scrape',
      }] },
      { ...valid, metadata: [{
        metadata: { metricFamilyName: 'm', type: 'gauge', help: 'h', unit: 1 }, source: 1,
      }] },
    ];

    for (const payload of invalid) {
      await writePayload(payload);
      await expect(readMemorySnapshot(path)).rejects.toThrow();
    }
  });

  test('revives all stored non-finite float values', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, 'non-finite.json');
    const samples = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map((value, index) =>
      createSample({ labels: normalizeLabels([{ name: '__name__', value: `special_${index}` }]), timestamp: index, value }));
    const snapshot: MemorySnapshot = {
      version: 1, generation: 'generation', segmentIndex: 0, offset: 0,
      segmentChecksum: 'b'.repeat(64), nextSeriesRef: '1', series: [], samples, exemplars: [], metadata: [],
    };
    await writeMemorySnapshot(path, snapshot);
    const restored = await readMemorySnapshot(path);
    expect(Number.isNaN(restored?.samples[0]?.value)).toBe(true);
    expect(restored?.samples[1]?.value).toBe(Infinity);
    expect(restored?.samples[2]?.value).toBe(-Infinity);
  });
});

describe('write-ahead log', () => {
  test('reports native filenames and treats nonbucketed truncation as a no-op', async () => {
    const directory = await temporaryDirectory();
    const opened = await WriteAheadLog.open(join(directory, '000000001'));
    expect(opened.wal.filename).toBe(directory);
    await expect(opened.wal.truncateBefore(1_000)).resolves.toEqual([]);
    const internal = opened.wal as unknown as {
      core?: { close(): Promise<void> };
      memorySnapshotPath?: string;
    };
    await internal.core?.close();
    internal.core = undefined;
    internal.memorySnapshotPath = join(directory, 'unavailable-snapshot.json');
    await expect(opened.wal.append([floatSample])).rejects.toThrow('WAL is closed');
    await expect(opened.wal.replace([])).rejects.toThrow('WAL is closed');
    await opened.wal.createMemorySnapshot({ samples: [], exemplars: [], metadata: [] });
    expect(opened.wal.filename).toBe(directory);
    await opened.wal.close();
  });

  test('persists and replays samples, exemplars and metric metadata', async () => {
    const directory = await temporaryDirectory();
    const opened = await WriteAheadLog.open(directory);
    await opened.wal.append([floatSample, histogramSample], [exemplar], [metadata]);
    await opened.wal.close();
    const replay = await readWriteAheadLog(directory);
    expect(replay.replay).toHaveLength(2);
    expect(replay.replay[0]?.value).toBe(-0);
    expect(replay.replay[1]).toMatchObject({ kind: 'histogram', histogram: { count: 3n } });
    expect(replay.replayExemplars).toEqual([exemplar]);
    expect(replay.replayMetadata).toEqual([metadata]);
    const reopened = await WriteAheadLog.open(directory);
    expect(reopened.replay).toHaveLength(2);
    await reopened.wal.close();
  });

  test('reads legacy newline records and migrates them into native WAL segments', async () => {
    const directory = await temporaryDirectory();
    const legacy = {
      version: 1,
      samples: [{ labels: [['__name__', 'legacy_metric']], timestamp: 42, value: '+Inf' }],
    };
    await writeFile(join(directory, '000000001'), `\n${JSON.stringify(legacy)}\n\n{incomplete`);
    const replay = await readWriteAheadLog(directory);
    expect(replay.replay[0]).toMatchObject({ timestamp: 42, value: Infinity });
    const opened = await WriteAheadLog.open(directory);
    expect(opened.replay[0]).toMatchObject({ timestamp: 42, value: Infinity });
    await opened.wal.close();
    expect((await readWriteAheadLog(directory)).replay[0]).toMatchObject({ timestamp: 42, value: Infinity });
  });

  test('replays exemplars once from a valid final legacy record without a newline', async () => {
    const directory = await temporaryDirectory();
    const legacyRecord = {
      version: 3,
      samples: [],
      exemplars: [{
        seriesLabels: labels.map(({ name, value }) => [name, value]),
        labels: [['trace_id', 'final-record']],
        value: 2,
        timestamp: 1_500,
      }],
    };
    await writeFile(join(directory, '000000001'), JSON.stringify(legacyRecord));

    const replay = await readWriteAheadLog(join(directory, '000000001'));
    expect(replay.replayExemplars).toEqual([createExemplar({
      seriesLabels: labels,
      labels: [{ name: 'trace_id', value: 'final-record' }],
      value: 2,
      timestamp: 1_500,
    })]);
  });

  test('migrates legacy record versions and revives stored values and metadata sources', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, '000000001');
    const records = [
      { version: 1, samples: [{ labels: [['__name__', 'legacy_v1']], timestamp: 10, value: 'NaN' }] },
      { version: 2, samples: [{ kind: 'float', labels: [['__name__', 'legacy_v2']], timestamp: 20, value: { $number: '+Inf' }, startTimestamp: 15 }] },
      {
        version: 3,
        samples: [],
        exemplars: [{
          seriesLabels: [['__name__', 'legacy_v3']], labels: [['trace_id', 'v3']], timestamp: 30, value: 3,
        }],
      },
      {
        version: 4,
        samples: [],
        exemplars: [],
        metadata: [{ metricFamilyName: 'legacy_v4', type: 'counter', help: 'legacy source', unit: 'items' }],
      },
      {
        version: 5,
        samples: [],
        exemplars: [],
        metadata: [{
          source: 'otlp',
          metadata: { metricFamilyName: 'legacy_v5', type: 'gauge', help: 'stored source', unit: 'seconds' },
        }],
      },
    ];
    await writeFile(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n');

    const replay = await readWriteAheadLog(directory);
    expect(replay.replay).toHaveLength(2);
    expect(Number.isNaN(replay.replay[0]?.value)).toBe(true);
    expect(replay.replay[1]).toMatchObject({ timestamp: 20, startTimestamp: 15, value: Infinity });
    expect(replay.replayExemplars).toEqual([createExemplar({
      seriesLabels: normalizeLabels([{ name: '__name__', value: 'legacy_v3' }]),
      labels: [{ name: 'trace_id', value: 'v3' }],
      timestamp: 30,
      value: 3,
    })]);
    expect(replay.replayMetadata).toEqual([
      createStoredMetricMetadata({
        metadata: createMetricMetadata({ metricFamilyName: 'legacy_v4', type: 'counter', help: 'legacy source', unit: 'items' }),
        source: 'remote_write',
      }),
      createStoredMetricMetadata({
        metadata: createMetricMetadata({ metricFamilyName: 'legacy_v5', type: 'gauge', help: 'stored source', unit: 'seconds' }),
        source: 'otlp',
      }),
    ]);

    const opened = await WriteAheadLog.open(directory);
    expect(opened.replay).toHaveLength(2);
    expect(opened.replayExemplars).toEqual(replay.replayExemplars);
    expect(opened.replayMetadata).toEqual(replay.replayMetadata);
    await opened.wal.close();
    expect((await readWriteAheadLog(directory)).replayMetadata).toEqual(replay.replayMetadata);
  });

  test('revives valid stored big integers, NaN, optional timestamps and stale flags', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, '000000001');
    const integerHistogram = {
      representation: 'integer', schema: 0, count: { $bigint: '3' }, sum: 1.5,
      zeroCount: { $bigint: '1' }, zeroThreshold: 0.25,
      negativeSpans: [], negativeDeltas: [], positiveSpans: [{ offset: 0, length: 1 }],
      positiveDeltas: [{ $bigint: '2' }], customValues: [], counterResetHint: 'unknown',
    };
    const records = [
      {
        version: 1,
        samples: [
          { labels: [['__name__', 'legacy_finite']], timestamp: 1, value: 2 },
          { labels: [['__name__', 'legacy_stale']], timestamp: 2, value: 'NaN', stale: true },
        ],
      },
      {
        version: 2,
        samples: [
          {
            kind: 'float', labels: [['__name__', 'stored_nan']], timestamp: 3,
            value: { $number: 'NaN' }, stale: true, extra: { $bigint: '9' },
          },
          {
            kind: 'histogram', labels: [['__name__', 'stored_histogram']], timestamp: 4,
            startTimestamp: 3, stale: true,
            histogram: { ...integerHistogram, sum: { $number: 'NaN' } },
          },
          {
            kind: 'histogram', labels: [['__name__', 'stored_histogram_without_bounds']], timestamp: 5,
            histogram: integerHistogram,
          },
        ],
      },
    ];
    await writeFile(path, records.map((record) => JSON.stringify(record)).join('\n'));

    const replay = await readWriteAheadLog(path);
    expect(replay.replay[0]?.value).toBe(2);
    expect(replay.replay[0]?.stale).toBeUndefined();
    expect(Number.isNaN(replay.replay[1]?.value)).toBe(true);
    expect(replay.replay[1]?.stale).toBe(true);
    expect(Number.isNaN(replay.replay[2]?.value)).toBe(true);
    expect(replay.replay[2]?.stale).toBe(true);
    expect(replay.replay[3]).toMatchObject({ kind: 'histogram', stale: true, startTimestamp: 3, histogram: { count: 3n, zeroCount: 1n, positiveDeltas: [2n] } });
    expect(replay.replay[4]).toMatchObject({ kind: 'histogram', histogram: { count: 3n } });
    expect(replay.replay[4]?.stale).toBeUndefined();
    expect(replay.replay[4]?.startTimestamp).toBeUndefined();
  });

  test('rejects complete malformed legacy records but ignores incomplete trailing data on read-only replay', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, '000000001');
    const invalidRecords = [
      '{}',
      JSON.stringify({ version: 6, samples: [] }),
      JSON.stringify({ version: 2, samples: [null] }),
      JSON.stringify({ version: 2, samples: [{ kind: 'float', timestamp: 1, value: 1 }] }),
      JSON.stringify({ version: 2, samples: [{ kind: 'unknown', labels: [], timestamp: 1 }] }),
      JSON.stringify({ version: 2, samples: [{ kind: 'float', labels: [['__name__']], timestamp: 1, value: 1 }] }),
      JSON.stringify({ version: 2, samples: [{ kind: 'float', labels: [], timestamp: 1, value: 'not-a-number' }] }),
      JSON.stringify({ version: 2, samples: [{ kind: 'float', labels: [], timestamp: 1, value: { $bigint: 'invalid' } }] }),
      JSON.stringify({ version: 2, samples: [{ kind: 'float', labels: [], timestamp: 1, value: { $number: 'not-a-number' } }] }),
      JSON.stringify({ version: 3, samples: [], exemplars: {} }),
      JSON.stringify({ version: 3, samples: [], exemplars: [null] }),
      JSON.stringify({ version: 3, samples: [], exemplars: [{ seriesLabels: {}, labels: [], value: 1, timestamp: 1 }] }),
      JSON.stringify({ version: 3, samples: [], exemplars: [{ seriesLabels: [[]], labels: [], value: 1, timestamp: 1 }] }),
      JSON.stringify({ version: 3, samples: [], exemplars: [{ seriesLabels: [], labels: [], value: '1', timestamp: 1 }] }),
      JSON.stringify({ version: 4, samples: [], exemplars: [] }),
      JSON.stringify({ version: 5, samples: [], metadata: [] }),
      JSON.stringify({ version: 5, samples: [], exemplars: [], metadata: [null] }),
      JSON.stringify({ version: 5, samples: [], exemplars: [], metadata: [{ source: 'bad', metadata: {} }] }),
      JSON.stringify({
        version: 5, samples: [], exemplars: [],
        metadata: [{ source: 'bad', metadata: { metricFamilyName: 'bad_source', type: 'gauge', help: 'h', unit: '' } }],
      }),
      JSON.stringify({
        version: 5, samples: [], exemplars: [],
        metadata: [{ source: 'scrape', metadata: { metricFamilyName: 'bad_metadata', type: 'gauge', help: 1, unit: '' } }],
      }),
    ];
    for (const record of invalidRecords) {
      await writeFile(path, record + '\n');
      await expect(readWriteAheadLog(path)).rejects.toThrow('Invalid WAL record ending');
    }

    await writeFile(path, JSON.stringify({ version: 1, samples: [] }) + '\n' + '{partial');
    expect(await readWriteAheadLog(path)).toMatchObject({ replay: [], replayExemplars: [], replayMetadata: [] });

    await writeFile(path, JSON.stringify({
      version: 5,
      samples: [],
      exemplars: [],
      metadata: ['scrape', 'remote_write', 'rule'].map((source) => ({
        source,
        metadata: { metricFamilyName: `metadata_${source}`, type: 'gauge', help: 'h', unit: '' },
      })),
    }));
    expect((await readWriteAheadLog(path)).replayMetadata.map(({ source }) => source)).toEqual(['scrape', 'remote_write', 'rule']);

    const missing = await readWriteAheadLog(join(directory, 'missing', '000000001'));
    expect(missing).toEqual({ replay: [], replayExemplars: [], replayMetadata: [] });
    await expect(readWriteAheadLog(join(directory, '000000001', 'child'))).rejects.toMatchObject({ code: 'ENOTDIR' });
    await expect(readWriteAheadLog(join(directory, 'missing-native-directory'))).resolves.toEqual({
      replay: [], replayExemplars: [], replayMetadata: [],
    });

    const directoryAtLegacyPath = join(directory, 'directory-at-legacy-path');
    await mkdir(directoryAtLegacyPath);
    await mkdir(join(directoryAtLegacyPath, '000000001'));
    await expect(readWriteAheadLog(directoryAtLegacyPath)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  test('recognizes checkpoints and numbered native WAL segments', async () => {
    const nativeDirectory = await temporaryDirectory();
    const native = await WriteAheadLog.open(nativeDirectory);
    const stored = createSample({ labels, timestamp: 9_000, value: 9 });
    await native.wal.append([stored]);
    await native.wal.close();
    const segment = (await readdir(nativeDirectory)).find((name) => /^\d{6,}$/u.test(name));
    expect(segment).toBeDefined();
    await expect(readWriteAheadLog(nativeDirectory)).resolves.toMatchObject({ replay: [stored] });
    await expect(readWriteAheadLog(join(nativeDirectory, '000000001'))).resolves.toMatchObject({ replay: [stored] });
    await writeFile(join(nativeDirectory, '000000001'), 'legacy data shadowed by native segments');
    await expect(readWriteAheadLog(join(nativeDirectory, '000000001'))).resolves.toMatchObject({ replay: [stored] });

    const checkpointOnly = await temporaryDirectory();
    await mkdir(join(checkpointOnly, 'checkpoint.0'));
    await expect(readWriteAheadLog(checkpointOnly)).resolves.toEqual({ replay: [], replayExemplars: [], replayMetadata: [] });

    const laterSegmentOnly = await temporaryDirectory();
    await copyFile(join(nativeDirectory, segment as string), join(laterSegmentOnly, '000000002'));
    await expect(readWriteAheadLog(join(laterSegmentOnly, '000000001'))).resolves.toMatchObject({ replay: [stored] });
  });

  test('revives negative infinity and falls back when an optional snapshot is corrupt', async () => {
    const directory = await temporaryDirectory();
    const legacyPath = join(directory, '000000001');
    const legacy = { version: 1, samples: [{ labels: [['__name__', 'legacy_negative']], timestamp: 10, value: '-Inf' }] };
    const stored = {
      version: 2,
      samples: [{ kind: 'float', labels: [['__name__', 'stored_negative']], timestamp: 20, value: { $number: '-Inf' } }],
    };
    await writeFile(legacyPath, `${JSON.stringify(legacy)}\n${JSON.stringify(stored)}\n`);
    const replay = await readWriteAheadLog(directory);
    expect(replay.replay.map(({ value }) => value)).toEqual([-Infinity, -Infinity]);

    const corruptSnapshot = join(directory, 'corrupt-snapshot.json');
    await writeFile(corruptSnapshot, '{');
    const opened = await WriteAheadLog.open(directory, undefined, { memorySnapshotPath: corruptSnapshot });
    expect(opened.replay.map(({ value }) => value)).toEqual([-Infinity, -Infinity]);
    await opened.wal.close();
    const unreadableSnapshot = await WriteAheadLog.open(directory, undefined, { memorySnapshotPath: directory });
    expect(unreadableSnapshot.replay.map(({ value }) => value)).toEqual([-Infinity, -Infinity]);
    await unreadableSnapshot.wal.close();
    await expect(WriteAheadLog.open(directory, undefined, { bucketDurationMs: 0 })).rejects.toThrow('bucketDurationMs');
  });

  test('creates wrapper snapshots, resumes from them, and resets stored records', async () => {
    const directory = await temporaryDirectory();
    const snapshotPath = join(directory, 'snapshot.json');
    const first = createSample({ labels, timestamp: 3_000, value: 3 });
    const second = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'after_snapshot' }]), timestamp: 4_000, value: 4 });
    const opened = await WriteAheadLog.open(directory, undefined, { memorySnapshotPath: snapshotPath });
    await opened.wal.append([first]);
    await opened.wal.createMemorySnapshot({ samples: [first], exemplars: [], metadata: [metadata] });
    expect(await readMemorySnapshot(snapshotPath)).toMatchObject({ samples: [first], metadata: [metadata] });
    await opened.wal.append([second]);
    await opened.wal.close();

    const resumed = await WriteAheadLog.open(directory, undefined, { memorySnapshotPath: snapshotPath });
    expect(resumed.replay).toEqual([first, second]);
    await resumed.wal.reset();
    expect((await resumed.wal.read()).samples).toEqual([]);
    await resumed.wal.append([second]);
    expect((await resumed.wal.read()).samples).toEqual([second]);
    await resumed.wal.close();

    const noSnapshot = await WriteAheadLog.open(await temporaryDirectory());
    await expect(noSnapshot.wal.createMemorySnapshot({ samples: [], exemplars: [], metadata: [] }))
      .rejects.toThrow('Memory snapshots are not enabled');
    await noSnapshot.wal.close();
  });

  test('resets bucketed data and keeps metadata in its dedicated WAL', async () => {
    const directory = await temporaryDirectory();
    const opened = await WriteAheadLog.open(directory, undefined, { bucketDurationMs: 1_000 });
    const earlier = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'bucket_early' }]), timestamp: -10, value: 1 });
    const later = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'bucket_late' }]), timestamp: 2_000, value: 2 });
    await opened.wal.append([later, earlier], [], [metadata]);
    expect((await opened.wal.read()).samples.map(({ timestamp }) => timestamp)).toEqual([-10, 2_000]);
    expect((await opened.wal.read()).metadata).toEqual([metadata]);
    await opened.wal.reset();
    expect(await opened.wal.read()).toEqual({ samples: [], exemplars: [], metadata: [] });
    await opened.wal.close();
  });

  test('routes bucketed samples by timestamp and truncates completed buckets', async () => {
    const directory = await temporaryDirectory();
    const opened = await WriteAheadLog.open(directory, undefined, { bucketDurationMs: 1_000 });
    const beforeZero = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'negative_time' }]), timestamp: -1, value: 1 });
    const one = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'one' }]), timestamp: 1_000, value: 2 });
    await opened.wal.append([beforeZero, one], [exemplar], [metadata]);
    const replay = await opened.wal.read();
    expect(replay.samples.map(({ timestamp }) => timestamp)).toEqual([-1, 1_000]);
    expect(replay.exemplars).toHaveLength(1);
    expect(replay.metadata).toEqual([metadata]);
    await expect(opened.wal.truncateBefore(Number.NaN)).rejects.toThrow('safe integer');
    expect(await opened.wal.truncateBefore(2_000)).toEqual([-1_000, 1_000]);
    expect((await opened.wal.read()).samples).toEqual([]);
    await opened.wal.close();
  });

  test('reopens bucket directories, rotates the active bucket and skips invalid entries', async () => {
    const directory = await temporaryDirectory();
    const first = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'bucket_first' }]), timestamp: 1_000, value: 1 });
    const firstAgain = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'bucket_first' }]), timestamp: 1_100, value: 2 });
    const last = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'bucket_last' }]), timestamp: 3_000, value: 3 });
    const laterExemplar = createExemplar({
      seriesLabels: labels,
      labels: [{ name: 'trace_id', value: 'later' }],
      timestamp: 2_500,
      value: 3,
    });
    const original = await WriteAheadLog.open(directory, undefined, { bucketDurationMs: 1_000 });
    await original.wal.append([first, firstAgain, last], [exemplar, laterExemplar], [metadata]);
    await original.wal.close();

    const dataDirectory = join(directory, 'data');
    const bucketMetadata = await PrometheusWriteAheadLog.open(join(dataDirectory, 'bucket-p1'));
    await bucketMetadata.wal.append([], [], [metadata]);
    await bucketMetadata.wal.close();
    await mkdir(join(dataDirectory, 'not-a-bucket'));
    await mkdir(join(dataDirectory, 'bucket-pnot-valid'));
    await mkdir(join(dataDirectory, `bucket-p${'z'.repeat(30)}`));
    await writeFile(join(dataDirectory, 'ordinary-file'), 'ignored');

    const reopened = await WriteAheadLog.open(directory, undefined, { bucketDurationMs: 1_000 });
    expect(reopened.replay.map(({ timestamp }) => timestamp)).toEqual([1_000, 1_100, 3_000]);
    expect(reopened.replayExemplars.map(({ timestamp }) => timestamp)).toEqual([1_500, 2_500]);
    expect(reopened.replayMetadata).toEqual([metadata]);
    (reopened.wal as unknown as { memorySnapshotPath?: string }).memorySnapshotPath = join(directory, 'bucket-snapshot.json');
    await reopened.wal.createMemorySnapshot({ samples: [], exemplars: [], metadata: [] });

    const alternate = createSample({ labels: normalizeLabels([{ name: '__name__', value: 'bucket_alternate' }]), timestamp: 1_500, value: 2 });
    await reopened.wal.append([last]);
    await reopened.wal.append([last]);
    await reopened.wal.append([alternate]);
    expect(await reopened.wal.truncateBefore(2_000)).toEqual([1_000]);
    expect(await reopened.wal.truncateBefore(2_000)).toEqual([]);
    expect((await reopened.wal.read()).samples.map(({ timestamp }) => timestamp)).toContain(3_000);
    await reopened.wal.append([
      createSample({ labels, timestamp: 5_000, value: 5 }),
    ], [createExemplar({
      seriesLabels: labels,
      labels: [{ name: 'trace_id', value: 'latest' }],
      timestamp: 4_500,
      value: 5,
    })]);
    expect((await reopened.wal.read()).exemplars.map(({ timestamp }) => timestamp)).toEqual([2_500, 4_500]);
    await reopened.wal.close();
  });

  test('rejects metadata writes when a bucketed WAL has no metadata journal', async () => {
    const opened = await WriteAheadLog.open(await temporaryDirectory(), undefined, { bucketDurationMs: 1_000 });
    const internal = opened.wal as unknown as { metadataWal?: { close(): Promise<void> } };
    const metadataWal = internal.metadataWal;
    internal.metadataWal = undefined;
    await expect(opened.wal.append([], [], [metadata])).rejects.toThrow('WAL is closed');
    await metadataWal?.close();
    await opened.wal.close();
  });

  test('removes a staged WAL when closing the current core fails', async () => {
    const directory = await temporaryDirectory();
    const opened = await WriteAheadLog.open(directory);
    const core = (opened.wal as unknown as { core: { close(): Promise<void> } }).core;
    const closeSpy = vi.spyOn(core, 'close').mockRejectedValueOnce(new Error('current WAL close failed'));
    try {
      await expect(opened.wal.replace([floatSample])).rejects.toThrow('current WAL close failed');
    } finally {
      closeSpy.mockRestore();
    }
    await opened.wal.close();
    expect((await readWriteAheadLog(directory)).replay).toEqual([]);
  });

  test('recovers after replacement and core reopening both fail', async () => {
    const directory = await temporaryDirectory();
    const opened = await WriteAheadLog.open(directory);
    const internal = opened.wal as unknown as {
      replaceWalDirectory(stage: string): Promise<void>;
      openCore(): Promise<unknown>;
      memorySnapshotPath?: string;
    };
    const replaceSpy = vi.spyOn(internal, 'replaceWalDirectory').mockRejectedValueOnce(new Error('directory replacement failed'));
    const reopenSpy = vi.spyOn(internal, 'openCore').mockRejectedValueOnce(new Error('core reopening failed'));
    try {
      await expect(opened.wal.replace([floatSample])).rejects.toMatchObject({
        name: 'AggregateError',
        message: 'Unable to recover after WAL replacement failed',
        errors: [
          expect.objectContaining({ message: 'directory replacement failed' }),
          expect.objectContaining({ message: 'core reopening failed' }),
        ],
      });
      expect(opened.wal.filename).toBe(directory);
      await expect(opened.wal.append([])).rejects.toThrow('WAL is closed');
      await expect(opened.wal.replace([])).rejects.toThrow('WAL is closed');
      internal.memorySnapshotPath = join(directory, 'unavailable-snapshot.json');
      await opened.wal.createMemorySnapshot({ samples: [], exemplars: [], metadata: [] });
    } finally {
      replaceSpy.mockRestore();
      reopenSpy.mockRestore();
      await opened.wal.close();
    }
  });

  test('cleans a failed legacy WAL migration stage', async () => {
    const directory = await temporaryDirectory();
    await writeFile(join(directory, '000000001'), `${JSON.stringify({ version: 1, samples: [] })}\n`);
    const openSpy = vi.spyOn(PrometheusWriteAheadLog, 'open').mockRejectedValueOnce(new Error('staged WAL open failed'));
    try {
      await expect(WriteAheadLog.open(directory)).rejects.toThrow('staged WAL open failed');
    } finally {
      openSpy.mockRestore();
    }
    expect((await readdir(directory)).sort()).toEqual(['000000001']);
  });

  test('skips bucket indexes whose millisecond bounds exceed safe integers', async () => {
    const directory = await temporaryDirectory();
    const dataDirectory = join(directory, 'data');
    await mkdir(join(dataDirectory, `bucket-p${Number.MAX_SAFE_INTEGER.toString(36)}`), { recursive: true });
    const oneMillisecondBuckets = await WriteAheadLog.open(directory, undefined, { bucketDurationMs: 1 });
    expect(await oneMillisecondBuckets.wal.truncateBefore(Number.MAX_SAFE_INTEGER)).toEqual([]);
    await oneMillisecondBuckets.wal.close();

    const doubleMillisecondBuckets = await WriteAheadLog.open(await temporaryDirectory(), undefined, { bucketDurationMs: 2 });
    const overflowName = `bucket-p${Number.MAX_SAFE_INTEGER.toString(36)}`;
    await mkdir(join((doubleMillisecondBuckets.wal as unknown as { path: string }).path, 'data', overflowName), { recursive: true });
    expect(await doubleMillisecondBuckets.wal.truncateBefore(Number.MAX_SAFE_INTEGER)).toEqual([]);
    await doubleMillisecondBuckets.wal.close();
  });
});
