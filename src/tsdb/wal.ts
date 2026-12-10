import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createExemplar, type Exemplar } from '../model/exemplar.js';
import { createMetricMetadata, createStoredMetricMetadata, type MetricMetadata, type StoredMetricMetadata } from '../model/metadata.js';
import { createSample, createStoredSample, type Sample } from '../model/sample.js';
export { WriteAheadLog } from './wal-writer.js';
import { readPrometheusWriteAheadLog } from './prometheus-wal.js';

type EncodedSample = Readonly<{
  labels: readonly (readonly [string, string])[];
  timestamp: number;
  value: number | 'NaN' | '+Inf' | '-Inf';
  stale?: true;
}>;

type ParsedWalRecord = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly StoredMetricMetadata[];
}>;

function decodeLegacySample(input: EncodedSample): Sample {
  let value: number;
  if (input.value === 'NaN') {
    value = Number.NaN;
  } else if (input.value === '+Inf') {
    value = Infinity;
  } else if (input.value === '-Inf') {
    value = -Infinity;
  } else {
    value = input.value;
  }
  return createSample({
    labels: input.labels.map(([name, labelValue]) => ({ name, value: labelValue })),
    timestamp: input.timestamp,
    value,
    ...(input.stale ? { stale: true as const } : {}),
  });
}

function reviveJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {return value.map(reviveJsonValue);}
  if (typeof value !== 'object' || value === null) {return value;}
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length === 1 && typeof record.$bigint === 'string') {
    if (!/^-?\d+$/u.test(record.$bigint)) {throw new TypeError('Invalid WAL bigint');}
    return BigInt(record.$bigint);
  }
  if (Object.keys(record).length === 1 && typeof record.$number === 'string') {
    if (record.$number === 'NaN') {return Number.NaN;}
    if (record.$number === '+Inf') {return Infinity;}
    if (record.$number === '-Inf') {return -Infinity;}
    throw new TypeError('Invalid WAL non-finite number');
  }
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, reviveJsonValue(entry)]));
}

function decodeStoredSample(input: unknown): Sample {
  const value = reviveJsonValue(input);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {throw new TypeError('Invalid WAL sample');}
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.labels)) {throw new TypeError('Invalid WAL sample labels');}
  const labels = record.labels.map((label) => {
    if (!Array.isArray(label) || label.length !== 2 || typeof label[0] !== 'string' || typeof label[1] !== 'string') {
      throw new TypeError('Invalid WAL sample label');
    }
    return { name: label[0], value: label[1] };
  });
  if (record.kind === 'float') {
    if (typeof record.value !== 'number') {throw new TypeError('Invalid WAL float sample value');}
    return createSample({
      labels,
      timestamp: record.timestamp as number,
      ...(record.startTimestamp === undefined ? {} : { startTimestamp: record.startTimestamp as number }),
      value: record.value,
      ...(record.stale === true ? { stale: true as const } : {}),
    });
  }
  if (record.kind === 'histogram') {
    return createStoredSample({
      kind: 'histogram',
      labels,
      timestamp: record.timestamp as number,
      ...(record.startTimestamp === undefined ? {} : { startTimestamp: record.startTimestamp as number }),
      ...(record.stale === true ? { stale: true as const } : {}),
      histogram: record.histogram as NonNullable<Extract<Sample, { kind: 'histogram' }>['histogram']>,
    });
  }
  throw new TypeError('Unsupported WAL sample kind');
}

function decodeLabelPairs(input: unknown, context: string): readonly { name: string; value: string }[] {
  if (!Array.isArray(input)) {throw new TypeError(`Invalid WAL ${context}`);}
  return input.map((label) => {
    if (!Array.isArray(label) || label.length !== 2 || typeof label[0] !== 'string' || typeof label[1] !== 'string') {
      throw new TypeError(`Invalid WAL ${context} label`);
    }
    return { name: label[0], value: label[1] };
  });
}

function decodeStoredExemplar(input: unknown): Exemplar {
  const value = reviveJsonValue(input);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {throw new TypeError('Invalid WAL exemplar');}
  const record = value as Record<string, unknown>;
  if (typeof record.value !== 'number' || typeof record.timestamp !== 'number') {throw new TypeError('Invalid WAL exemplar value');}
  return createExemplar({
    seriesLabels: decodeLabelPairs(record.seriesLabels, 'exemplar series labels'),
    labels: decodeLabelPairs(record.labels, 'exemplar labels'),
    timestamp: record.timestamp,
    value: record.value,
  });
}

function decodeStoredMetadata(input: unknown, legacy = false): StoredMetricMetadata {
  const value = reviveJsonValue(input);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {throw new TypeError('Invalid WAL metric metadata');}
  const record = value as Record<string, unknown>;
  const metadata = typeof record.metadata === 'object' && record.metadata !== null && !Array.isArray(record.metadata)
    ? record.metadata as Record<string, unknown>
    : record;
  if (typeof metadata.metricFamilyName !== 'string' || typeof metadata.type !== 'string'
    || typeof metadata.help !== 'string' || typeof metadata.unit !== 'string') {
    throw new TypeError('Invalid WAL metric metadata fields');
  }
  const source = legacy && record.source === undefined ? 'remote_write' : record.source;
  if (source !== 'scrape' && source !== 'remote_write' && source !== 'otlp' && source !== 'rule') {
    throw new TypeError('Invalid WAL metric metadata source');
  }
  return createStoredMetricMetadata({
    source,
    metadata: createMetricMetadata({
      metricFamilyName: metadata.metricFamilyName,
      type: metadata.type as MetricMetadata['type'],
      help: metadata.help,
      unit: metadata.unit,
    }),
  });
}

function parseRecord(line: string): ParsedWalRecord {
  const record = JSON.parse(line) as { version?: unknown; samples?: unknown; exemplars?: unknown; metadata?: unknown };
  if (!Array.isArray(record.samples)) {
    throw new Error('Unsupported WAL record');
  }
  if (record.version === 1) {return Object.freeze({
    samples: Object.freeze((record.samples as EncodedSample[]).map(decodeLegacySample)),
    exemplars: Object.freeze([]),
    metadata: Object.freeze([]),
  });}
  if (record.version === 2) {return Object.freeze({
    samples: Object.freeze(record.samples.map(decodeStoredSample)),
    exemplars: Object.freeze([]),
    metadata: Object.freeze([]),
  });}
  if (record.version === 3) {
    if (!Array.isArray(record.exemplars)) {throw new Error('Unsupported WAL exemplar record');}
    return Object.freeze({
      samples: Object.freeze(record.samples.map(decodeStoredSample)),
      exemplars: Object.freeze(record.exemplars.map(decodeStoredExemplar)),
      metadata: Object.freeze([]),
    });
  }
  if (record.version === 4 || record.version === 5) {
    if (!Array.isArray(record.exemplars) || !Array.isArray(record.metadata)) {throw new Error('Unsupported WAL metadata record');}
    return Object.freeze({
      samples: Object.freeze(record.samples.map(decodeStoredSample)),
      exemplars: Object.freeze(record.exemplars.map(decodeStoredExemplar)),
      metadata: Object.freeze(record.metadata.map((entry) => decodeStoredMetadata(entry, record.version === 4))),
    });
  }
  throw new Error('Unsupported WAL record');
}

export type WriteAheadLogReplay = Readonly<{
  replay: readonly Sample[];
  replayExemplars: readonly Exemplar[];
  replayMetadata: readonly StoredMetricMetadata[];
}>;

export type LegacyWalCorruption = Readonly<{ offset: number; error: string; complete: boolean }>;

export async function readLegacyWriteAheadLog(
  path: string,
  onCorruption?: (corruption: LegacyWalCorruption) => void,
): Promise<WriteAheadLogReplay> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return Object.freeze({ replay: Object.freeze([]), replayExemplars: Object.freeze([]), replayMetadata: Object.freeze([]) });
    }
    throw error;
  }

  const replay: Sample[] = [];
  const replayExemplars: Exemplar[] = [];
  const replayMetadata: StoredMetricMetadata[] = [];
  let lineStart = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) {continue;}
    const line = bytes.subarray(lineStart, index).toString('utf8');
    if (line.length > 0) {
      try {
        const parsed = parseRecord(line);
        for (const sample of parsed.samples) {replay.push(sample);}
        for (const exemplar of parsed.exemplars) {replayExemplars.push(exemplar);}
        for (const record of parsed.metadata) {replayMetadata.push(record);}
      } catch (error) {
        if (!onCorruption) {throw new Error(`Invalid WAL record ending at byte ${index + 1}`, { cause: error });}
        onCorruption(Object.freeze({
          offset: lineStart,
          error: error instanceof Error ? error.message : String(error),
          complete: true,
        }));
      }
    }
    lineStart = index + 1;
  }
  const trailing = bytes.subarray(lineStart).toString('utf8');
  if (trailing.length > 0) {
    try {
      const parsed = parseRecord(trailing);
      for (const sample of parsed.samples) {replay.push(sample);}
      for (const exemplar of parsed.exemplars) {replayExemplars.push(exemplar);}
      for (const record of parsed.metadata) {replayMetadata.push(record);}
    } catch (error) {
      if (onCorruption) {onCorruption(Object.freeze({
        offset: lineStart,
        error: error instanceof Error ? error.message : String(error),
        complete: false,
      }));}
    }
  }

  return Object.freeze({
    replay: Object.freeze(replay),
    replayExemplars: Object.freeze(replayExemplars),
    replayMetadata: Object.freeze(replayMetadata),
  });
}

export async function hasNativeWal(directory: string): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {return false;}
    throw error;
  }
  return entries.some((entry) => (entry.isFile() && /^\d{6,}$/u.test(entry.name) && entry.name !== '000000001')
    || (entry.isDirectory() && /^checkpoint\.\d+$/u.test(entry.name)));
}

export async function readWriteAheadLog(path: string): Promise<WriteAheadLogReplay> {
  let information;
  try {
    information = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
    if (basename(path) === '000000001' && await hasNativeWal(dirname(path))) {
      return readPrometheusWriteAheadLog(dirname(path));
    }
    return basename(path) === '000000001'
      ? readLegacyWriteAheadLog(path)
      : readPrometheusWriteAheadLog(path);
  }

  if (information.isDirectory()) {
    return await hasNativeWal(path)
      ? readPrometheusWriteAheadLog(path)
      : readLegacyWriteAheadLog(join(path, '000000001'));
  }
  if (basename(path) === '000000001' && await hasNativeWal(dirname(path))) {
    return readPrometheusWriteAheadLog(dirname(path));
  }
  return readLegacyWriteAheadLog(path);
}

export function bucketDirectoryName(index: number): string {
  return `bucket-${index < 0 ? 'm' + Math.abs(index).toString(36) : 'p' + index.toString(36)}`;
}

export function parseBucketDirectoryName(name: string): number | undefined {
  const match = /^bucket-([mp])([0-9a-z]+)$/u.exec(name);
  if (!match?.[2]) {return undefined;}
  const value = Number.parseInt(match[2], 36);
  if (!Number.isSafeInteger(value)) {return undefined;}
  return match[1] === 'm' ? -value : value;
}


