import { writeIndex } from './index-writing.js';
import { mkdir, mkdtemp, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isNativeHistogramSample, type FloatSample, type Sample, type TimeSeries } from '../../model/sample.js';
import type { NativeHistogramSample } from '../../model/histogram.js';
import { encodeNativeHistogramSamplesChunk } from '../histogram-chunk.js';
import { type NormalizedSeries, type ChunkMeta, writeBufferFully, BinaryWriter, crc32c, type PrometheusBlockTimeRange, normalizeSeries } from './binary-format.js';
import { chunkSegmentHeaderSize, chunksMagic, maxChunkSegmentBytes, chunkSegmentWriteBufferBytes, type PrometheusBlockParent, type PrometheusBlock } from './index-cache.js';
import { prometheusSampleChunks, encodeXor2Chunk, encodeXorChunk, makeUlid } from './xor-encoding.js';
import { parseBlockMeta } from './meta-validation.js';

type ChunkAppender = (samples: readonly Sample[], encoding: number, data: Buffer) => Promise<void>;

async function appendEncodedChunk(samples: readonly Sample[], appendChunk: ChunkAppender): Promise<void> {
  const sample = samples[0]!;
  if (isNativeHistogramSample(sample)) {
    const encoded = encodeNativeHistogramSamplesChunk(samples as readonly NativeHistogramSample[]);
    await appendChunk(samples, encoded.encoding, encoded.data);
    return;
  }
  const floatSamples = samples as readonly FloatSample[];
  if (floatSamples.some((candidate) => candidate.startTimestamp !== undefined)) {
    await appendChunk(floatSamples, 4, encodeXor2Chunk(floatSamples));
  } else {
    await appendChunk(floatSamples, 1, encodeXorChunk(floatSamples));
  }
}

export async function writeChunks(
  series: readonly NormalizedSeries[],
  directory: string,
): Promise<Readonly<{
  metas: readonly (readonly ChunkMeta[])[];
}>> {
  let segmentParts: Buffer[] = [];
  let pendingBytes = 0;
  let segmentLength = 0;
  let segmentIndex = -1;
  let segmentFile: FileHandle | undefined;
  const metas: ChunkMeta[][] = [];

  const flushSegmentParts = async (): Promise<void> => {
    if (segmentParts.length === 0) {return;}
    if (!segmentFile) {throw new Error('Prometheus chunk segment is not open');}
    const buffer = Buffer.concat(segmentParts, pendingBytes);
    await writeBufferFully(segmentFile, buffer);
    segmentParts = [];
    pendingBytes = 0;
  };

  const closeSegment = async (): Promise<void> => {
    if (!segmentFile) {return;}
    await flushSegmentParts();
    await segmentFile.sync();
    await segmentFile.close();
    segmentFile = undefined;
  };

  const startSegment = async (): Promise<void> => {
    await closeSegment();
    segmentIndex += 1;
    segmentFile = await open(join(directory, String(segmentIndex + 1).padStart(6, '0')), 'wx');
    const header = Buffer.alloc(chunkSegmentHeaderSize);
    header.writeUInt32BE(chunksMagic, 0);
    header[4] = 1;
    segmentParts = [header];
    pendingBytes = header.length;
    segmentLength = header.length;
  };

  let processedChunks = 0;
  try {
    for (let seriesIndex = 0; seriesIndex < series.length; seriesIndex += 1) {
      const item = series[seriesIndex]!;
      const seriesMetas: ChunkMeta[] = [];
      const appendChunk = async (samples: readonly Sample[], encodingValue: number, chunkData: Buffer): Promise<void> => {
        const encoding = Buffer.from([encodingValue]);
        const checksumInput = Buffer.concat([encoding, chunkData]);
        const recordWriter = new BinaryWriter();
        recordWriter.writeUvarint(chunkData.length);
        recordWriter.write(encoding);
        recordWriter.write(chunkData);
        recordWriter.writeBE32(crc32c(checksumInput));
        const record = recordWriter.toBuffer();
        if (segmentIndex < 0 || segmentLength + record.length > maxChunkSegmentBytes) {await startSegment();}
        if (pendingBytes > 0 && pendingBytes + record.length > chunkSegmentWriteBufferBytes) {
          await flushSegmentParts();
        }
        const offset = segmentLength;
        const ref = (BigInt(segmentIndex) << 32n) | BigInt(offset);
        segmentParts.push(record);
        pendingBytes += record.length;
        segmentLength += record.length;
        const first = samples[0]!;
        const last = samples.at(-1)!;
        seriesMetas.push(Object.freeze({ minTime: first.timestamp, maxTime: last.timestamp, ref }));
      };
      for (const chunkSamples of prometheusSampleChunks(item.samples)) {
        await appendEncodedChunk(chunkSamples, appendChunk);
        processedChunks += 1;
        if (processedChunks % 256 === 0) {await yieldToEventLoop();}
      }
      metas.push(seriesMetas);
      if (seriesIndex > 0 && seriesIndex % 512 === 0) {await yieldToEventLoop();}
    }
    await closeSegment();
  } finally {
    if (segmentFile) {await segmentFile.close().catch(() => undefined);}
  }
  return Object.freeze({
    metas: Object.freeze(metas.map((entries) => Object.freeze(entries))),
  });
}



export async function writeDurableFile(path: string, contents: Buffer | string): Promise<void> {
  const handle = await open(path, 'wx');
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export type PrometheusBlockWriteOptions = Readonly<{
  timeRange?: PrometheusBlockTimeRange;
  parents?: readonly PrometheusBlockParent[];
  compactionLevel?: number;
  sources?: readonly string[];
  includeBlockUlidInSources?: boolean;
  hints?: readonly string[];
}>;

export function writePrometheusBlock(
  parentDirectory: string,
  inputSeries: readonly TimeSeries[],
  options: PrometheusBlockWriteOptions = {},
): Promise<PrometheusBlock> {
  return writePrometheusBlockInternal(parentDirectory, inputSeries, options, true);
}

export function writeStoredPrometheusBlock(
  parentDirectory: string,
  inputSeries: readonly TimeSeries[],
  options: PrometheusBlockWriteOptions = {},
): Promise<PrometheusBlock> {
  return writePrometheusBlockInternal(parentDirectory, inputSeries, options, false);
}

async function countBlockSamples(series: readonly NormalizedSeries[]): Promise<Readonly<{
  minTime: number;
  latestSampleTime: number;
  numSamples: number;
  numFloatSamples: number;
  numHistogramSamples: number;
}>> {
  let minTime = Number.MAX_SAFE_INTEGER;
  let latestSampleTime = Number.MIN_SAFE_INTEGER;
  let numSamples = 0;
  let numFloatSamples = 0;
  let numHistogramSamples = 0;
  let processedSamples = 0;
  for (const item of series) {
    for (const sample of item.samples) {
      minTime = Math.min(minTime, sample.timestamp);
      latestSampleTime = Math.max(latestSampleTime, sample.timestamp);
      numSamples += 1;
      if (isNativeHistogramSample(sample)) {numHistogramSamples += 1;}
      else {numFloatSamples += 1;}
      processedSamples += 1;
      if (processedSamples % 4_096 === 0) {await yieldToEventLoop();}
    }
  }
  return { minTime, latestSampleTime, numSamples, numFloatSamples, numHistogramSamples };
}

export async function writePrometheusBlockInternal(
  parentDirectory: string,
  inputSeries: readonly TimeSeries[],
  options: PrometheusBlockWriteOptions,
  copySamples: boolean,
): Promise<PrometheusBlock> {
  const series = await normalizeSeries(inputSeries, copySamples);
  if (series.length === 0) {throw new RangeError('A Prometheus block requires at least one non-empty series');}
  const sampleCounts = await countBlockSamples(series);
  const { minTime, latestSampleTime, numSamples, numFloatSamples, numHistogramSamples } = sampleCounts;
  if (!Number.isSafeInteger(latestSampleTime + 1)) {
    throw new RangeError('The block time range exceeds JavaScript safe integer precision');
  }
  const blockMinTime = options.timeRange?.minTime ?? minTime;
  const blockMaxTime = options.timeRange?.maxTime ?? latestSampleTime + 1;
  if (!Number.isSafeInteger(blockMinTime) || !Number.isSafeInteger(blockMaxTime) || blockMaxTime <= blockMinTime) {
    throw new RangeError('A Prometheus block time range must have safe integer boundaries with minTime < maxTime');
  }
  if (minTime < blockMinTime || latestSampleTime >= blockMaxTime) {
    throw new RangeError('A Prometheus block time range must contain every sample');
  }

  const ulid = makeUlid(Date.now());
  const compactionLevel = options.compactionLevel ?? 1;
  if (!Number.isSafeInteger(compactionLevel) || compactionLevel < 1) {
    throw new RangeError('Block compaction level must be a positive safe integer');
  }
  const sources = options.sources === undefined
    ? [ulid]
    : [...new Set([
      ...options.sources,
      ...(options.includeBlockUlidInSources ? [ulid] : []),
    ])].sort();
  if (sources.some((source) => !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(source))) {
    throw new TypeError('Block compaction sources must contain valid ULIDs');
  }
  const directory = join(parentDirectory, ulid);
  await mkdir(parentDirectory, { recursive: true });
  const temporaryDirectory = await mkdtemp(join(parentDirectory, `.tmp-${ulid}-`));
  try {
    const chunksDirectory = join(temporaryDirectory, 'chunks');
    await mkdir(chunksDirectory);
    const chunks = await writeChunks(series, chunksDirectory);
    const indexPath = join(temporaryDirectory, 'index');
    await writeIndex(series, chunks.metas, indexPath);
    const stats = Object.freeze({
      numSamples,
      numFloatSamples,
      numHistogramSamples,
      numSeries: series.length,
      numChunks: chunks.metas.reduce((count, entries) => count + entries.length, 0),
    });
    const meta = parseBlockMeta({
      ulid,
      minTime: blockMinTime,
      maxTime: blockMaxTime,
      stats,
      compaction: {
        level: compactionLevel,
        sources,
        ...(options.parents === undefined || options.parents.length === 0 ? {} : { parents: options.parents }),
        ...(options.hints === undefined || options.hints.length === 0 ? {} : { hints: options.hints }),
      },
      version: 1,
    });
    await writeDurableFile(join(temporaryDirectory, 'meta.json'), `${JSON.stringify(meta, null, '\t')}\n`);
    await syncDirectory(chunksDirectory);
    await syncDirectory(temporaryDirectory);
    await rename(temporaryDirectory, directory);
    await syncDirectory(parentDirectory);
    const blockSeries = series.map(({ labels, samples }) => Object.freeze({ labels, samples }));
    return Object.freeze({ directory, meta, series: Object.freeze(blockSeries) });
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
}
