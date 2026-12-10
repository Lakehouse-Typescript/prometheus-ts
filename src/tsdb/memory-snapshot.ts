import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createExemplar, type Exemplar } from '../model/exemplar.js';
import { createStoredMetricMetadata, type StoredMetricMetadata } from '../model/metadata.js';
import { labelsFingerprint, normalizeLabels, type Label } from '../model/labels.js';
import { createStoredSample, createSample, isNativeHistogramSample, type Sample } from '../model/sample.js';
import type { NativeHistogram } from '../model/histogram.js';

export type MemorySnapshotPosition = Readonly<{
  generation: string;
  segmentIndex: number;
  offset: number;
  segmentChecksum: string;
}>;

export type MemorySnapshotSeries = Readonly<{
  ref: string;
  labels: readonly Label[];
}>;

export type MemorySnapshotData = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly StoredMetricMetadata[];
}>;

export type MemorySnapshot = MemorySnapshotPosition & MemorySnapshotData & Readonly<{
  version: 1;
  nextSeriesRef: string;
  series: readonly MemorySnapshotSeries[];
}>;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {return { $bigint: value.toString() };}
  if (typeof value === 'number' && Object.is(value, -0)) {return { $number: '-0' };}
  if (typeof value === 'number' && Number.isNaN(value)) {return { $number: 'NaN' };}
  if (value === Number.POSITIVE_INFINITY) {return { $number: '+Inf' };}
  if (value === Number.NEGATIVE_INFINITY) {return { $number: '-Inf' };}
  return value;
}

function reviveJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {return value.map(reviveJsonValue);}
  if (!isRecord(value)) {return value;}
  if (Object.keys(value).length === 1 && typeof value.$bigint === 'string') {
    if (!/^-?\d+$/u.test(value.$bigint)) {throw new TypeError('Invalid memory snapshot bigint');}
    return BigInt(value.$bigint);
  }
  if (Object.keys(value).length === 1 && typeof value.$number === 'string') {
    if (value.$number === '-0') {return -0;}
    if (value.$number === 'NaN') {return Number.NaN;}
    if (value.$number === '+Inf') {return Infinity;}
    if (value.$number === '-Inf') {return -Infinity;}
    throw new TypeError('Invalid memory snapshot non-finite number');
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, reviveJsonValue(entry)]));
}

function decodeLabels(value: unknown, context: string): readonly Label[] {
  if (!Array.isArray(value)) {throw new TypeError(`Invalid memory snapshot ${context}`);}
  return normalizeLabels(value.map((label) => {
    if (!isRecord(label) || typeof label.name !== 'string' || typeof label.value !== 'string') {
      throw new TypeError(`Invalid memory snapshot ${context} label`);
    }
    return { name: label.name, value: label.value };
  }));
}

function decodeSample(value: unknown): Sample {
  if (!isRecord(value)) {throw new TypeError('Invalid memory snapshot sample');}
  const labels = decodeLabels(value.labels, 'sample labels');
  if (value.kind === 'float') {
    if (typeof value.timestamp !== 'number' || typeof value.value !== 'number') {
      throw new TypeError('Invalid memory snapshot float sample');
    }
    return createSample({
      labels,
      timestamp: value.timestamp,
      ...(typeof value.startTimestamp === 'number' ? { startTimestamp: value.startTimestamp } : {}),
      value: value.value,
      ...(value.stale === true ? { stale: true as const } : {}),
    });
  }
  if (value.kind === 'histogram') {
    if (typeof value.timestamp !== 'number' || !isRecord(value.histogram)) {
      throw new TypeError('Invalid memory snapshot histogram sample');
    }
    return createStoredSample({
      kind: 'histogram',
      labels,
      timestamp: value.timestamp,
      ...(typeof value.startTimestamp === 'number' ? { startTimestamp: value.startTimestamp } : {}),
      ...(value.stale === true ? { stale: true as const } : {}),
      histogram: value.histogram as unknown as NativeHistogram,
    });
  }
  throw new TypeError('Unsupported memory snapshot sample kind');
}

function decodeExemplar(value: unknown): Exemplar {
  if (!isRecord(value) || typeof value.timestamp !== 'number' || typeof value.value !== 'number') {
    throw new TypeError('Invalid memory snapshot exemplar');
  }
  return createExemplar({
    seriesLabels: decodeLabels(value.seriesLabels, 'exemplar series labels'),
    labels: decodeLabels(value.labels, 'exemplar labels'),
    timestamp: value.timestamp,
    value: value.value,
  });
}

function decodeMetadata(value: unknown): StoredMetricMetadata {
  if (!isRecord(value) || !isRecord(value.metadata)) {throw new TypeError('Invalid memory snapshot metadata');}
  const metadata = value.metadata;
  if (typeof metadata.metricFamilyName !== 'string' || typeof metadata.type !== 'string'
    || typeof metadata.help !== 'string' || typeof metadata.unit !== 'string' || typeof value.source !== 'string') {
    throw new TypeError('Invalid memory snapshot metadata fields');
  }
  return createStoredMetricMetadata({
    source: value.source as StoredMetricMetadata['source'],
    metadata: {
      metricFamilyName: metadata.metricFamilyName,
      type: metadata.type as StoredMetricMetadata['metadata']['type'],
      help: metadata.help,
      unit: metadata.unit,
    },
  });
}

function decodeSnapshot(value: unknown): MemorySnapshot {
  if (!isRecord(value) || value.version !== 1 || typeof value.generation !== 'string'
    || !Number.isSafeInteger(value.segmentIndex) || (value.segmentIndex as number) < 0
    || !Number.isSafeInteger(value.offset) || (value.offset as number) < 0
    || typeof value.segmentChecksum !== 'string' || !/^[0-9a-f]{64}$/u.test(value.segmentChecksum)
    || typeof value.nextSeriesRef !== 'string' || !/^\d+$/u.test(value.nextSeriesRef)
    || !Array.isArray(value.series) || !Array.isArray(value.samples)
    || !Array.isArray(value.exemplars) || !Array.isArray(value.metadata)) {
    throw new TypeError('Invalid memory snapshot envelope');
  }
  const series = value.series.map((entry): MemorySnapshotSeries => {
    if (!isRecord(entry) || typeof entry.ref !== 'string' || !/^\d+$/u.test(entry.ref)) {
      throw new TypeError('Invalid memory snapshot series reference');
    }
    return Object.freeze({ ref: entry.ref, labels: decodeLabels(entry.labels, 'series labels') });
  });
  const refs = new Set<string>();
  const labels = new Set<string>();
  for (const entry of series) {
    const fingerprint = labelsFingerprint(entry.labels);
    if (refs.has(entry.ref) || labels.has(fingerprint)) {throw new TypeError('Duplicate memory snapshot series reference');}
    refs.add(entry.ref);
    labels.add(fingerprint);
  }
  const nextSeriesRef = BigInt(value.nextSeriesRef);
  if (nextSeriesRef < 1n || series.some((entry) => BigInt(entry.ref) >= nextSeriesRef)) {
    throw new TypeError('Invalid memory snapshot next series reference');
  }
  return Object.freeze({
    version: 1,
    generation: value.generation,
    segmentIndex: value.segmentIndex as number,
    offset: value.offset as number,
    segmentChecksum: value.segmentChecksum,
    nextSeriesRef: value.nextSeriesRef,
    series: Object.freeze(series),
    samples: Object.freeze(value.samples.map((entry) => decodeSample(reviveJsonValue(entry)))),
    exemplars: Object.freeze(value.exemplars.map((entry) => decodeExemplar(reviveJsonValue(entry)))),
    metadata: Object.freeze(value.metadata.map((entry) => decodeMetadata(reviveJsonValue(entry)))),
  });
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function readMemorySnapshot(path: string): Promise<MemorySnapshot | undefined> {
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return undefined;}
    throw error;
  }
  const envelope = JSON.parse(contents) as unknown;
  if (!isRecord(envelope) || envelope.version !== 1 || typeof envelope.payload !== 'string'
    || typeof envelope.sha256 !== 'string') {
    throw new TypeError('Invalid memory snapshot file');
  }
  const checksum = createHash('sha256').update(envelope.payload).digest('hex');
  if (checksum !== envelope.sha256) {throw new TypeError('Memory snapshot checksum mismatch');}
  return decodeSnapshot(JSON.parse(envelope.payload) as unknown);
}

export async function writeMemorySnapshot(path: string, snapshot: MemorySnapshot): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const payload = JSON.stringify({
    ...snapshot,
    samples: snapshot.samples.map((sample) => isNativeHistogramSample(sample)
      ? sample
      : { kind: 'float', ...sample }),
  }, jsonReplacer);
  const checksum = createHash('sha256').update(payload).digest('hex');
  const contents = JSON.stringify({ version: 1, sha256: checksum, payload });
  const temporary = `${path}.tmp-${randomUUID()}`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
