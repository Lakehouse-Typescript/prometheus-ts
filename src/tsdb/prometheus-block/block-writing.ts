import {
  writeIndex,
  type PrometheusBlockIndexSeriesInput,
} from './index-writing.js';
import {
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareLabelSets } from '../../model/labels.js';
import {
  isNativeHistogramSample,
  type FloatSample,
  type Sample,
  type TimeSeries,
} from '../../model/sample.js';
import type { NativeHistogramSample } from '../../model/histogram.js';
import { encodeNativeHistogramSamplesChunk } from '../histogram-chunk.js';
import {
  type NormalizedSeries,
  type ChunkMeta,
  writeBufferFully,
  BinaryWriter,
  crc32cUpdate,
  type PrometheusBlockTimeRange,
  normalizeSeries,
} from './binary-format.js';
import {
  chunkSegmentHeaderSize,
  chunksMagic,
  maxChunkSegmentBytes,
  chunkSegmentWriteBufferBytes,
  type PrometheusBlockParent,
  type PrometheusBlock,
} from './index-cache.js';
import {
  prometheusSampleChunks,
  encodeXor2Chunk,
  encodeXorChunk,
  makeUlid,
} from './xor-encoding.js';
import { parseBlockMeta } from './meta-validation.js';

type ChunkAppender = (
  samples: readonly Sample[],
  encoding: number,
  data: Buffer,
) => Promise<void>;

async function appendEncodedChunk(
  samples: readonly Sample[],
  appendChunk: ChunkAppender,
): Promise<void> {
  const sample = samples[0]!;
  if (isNativeHistogramSample(sample)) {
    const encoded = encodeNativeHistogramSamplesChunk(
      samples as readonly NativeHistogramSample[],
    );
    await appendChunk(samples, encoded.encoding, encoded.data);
    return;
  }
  const floatSamples = samples as readonly FloatSample[];
  if (
    floatSamples.some((candidate) => candidate.startTimestamp !== undefined)
  ) {
    await appendChunk(floatSamples, 4, encodeXor2Chunk(floatSamples));
  } else {
    await appendChunk(floatSamples, 1, encodeXorChunk(floatSamples));
  }
}

function addSeriesMetas(
  metas: ChunkMeta[][],
  current: ChunkMeta[],
  previousLabels: NormalizedSeries['indexLabels'] | undefined,
  labels: NormalizedSeries['indexLabels'],
  mergeAdjacent: boolean,
): void {
  if (mergeAdjacent && previousLabels &&
      compareLabelSets(previousLabels, labels) === 0) {
    const previous = metas.at(-1)!;
    for (const meta of current) {
      previous.push(meta);
    }
  } else {
    metas.push(current);
  }
}

export async function writeChunks(
  series: Iterable<NormalizedSeries> | AsyncIterable<NormalizedSeries>,
  directory: string,
  mergeAdjacentSeries = false,
): Promise<
  Readonly<{
    metas: readonly (readonly ChunkMeta[])[];
    minTime: number;
    latestSampleTime: number;
    numSamples: number;
    numFloatSamples: number;
    numHistogramSamples: number;
  }>
> {
  let segmentParts: Buffer[] = [];
  let pendingBytes = 0;
  let segmentLength = 0;
  let segmentIndex = -1;
  let segmentFile: FileHandle | undefined;
  const metas: ChunkMeta[][] = [];

  const flushSegmentParts = async (): Promise<void> => {
    if (segmentParts.length === 0) {
      return;
    }
    if (!segmentFile) {
      throw new Error('Prometheus chunk segment is not open');
    }
    const buffer = Buffer.concat(segmentParts, pendingBytes);
    await writeBufferFully(segmentFile, buffer);
    segmentParts = [];
    pendingBytes = 0;
  };

  const closeSegment = async (): Promise<void> => {
    if (!segmentFile) {
      return;
    }
    await flushSegmentParts();
    await segmentFile.sync();
    await segmentFile.close();
    segmentFile = undefined;
  };

  const startSegment = async (): Promise<void> => {
    await closeSegment();
    segmentIndex += 1;
    segmentFile = await open(
      join(directory, String(segmentIndex + 1).padStart(6, '0')),
      'wx',
    );
    const header = Buffer.alloc(chunkSegmentHeaderSize);
    header.writeUInt32BE(chunksMagic, 0);
    header[4] = 1;
    segmentParts = [header];
    pendingBytes = header.length;
    segmentLength = header.length;
  };

  let processedChunks = 0;
  let processedSamples = 0;
  let minTime = Number.MAX_SAFE_INTEGER;
  let latestSampleTime = Number.MIN_SAFE_INTEGER;
  let numSamples = 0;
  let numFloatSamples = 0;
  let numHistogramSamples = 0;
  const observeChunk = async (samples: readonly Sample[]): Promise<void> => {
    for (const sample of samples) {
      minTime = Math.min(minTime, sample.timestamp);
      latestSampleTime = Math.max(latestSampleTime, sample.timestamp);
      numSamples += 1;
      if (isNativeHistogramSample(sample)) {
        numHistogramSamples += 1;
      } else {
        numFloatSamples += 1;
      }
      processedSamples += 1;
      if (processedSamples % 4_096 === 0) {
        await yieldToEventLoop();
      }
    }
  };
  try {
    let seriesIndex = 0;
    let previousLabels: NormalizedSeries['indexLabels'] | undefined;
    for await (const item of series) {
      const seriesMetas: ChunkMeta[] = [];
      const appendChunk = async (
        samples: readonly Sample[],
        encodingValue: number,
        chunkData: Buffer,
      ): Promise<void> => {
        const encoding = Buffer.from([encodingValue]);
        const recordWriter = new BinaryWriter();
        recordWriter.writeUvarint(chunkData.length);
        recordWriter.write(encoding);
        const recordHeader = recordWriter.toBuffer();
        const checksumState = crc32cUpdate(
          crc32cUpdate(0xffffffff, encoding),
          chunkData,
        );
        const checksum = Buffer.allocUnsafe(4);
        checksum.writeUInt32BE((checksumState ^ 0xffffffff) >>> 0);
        const recordLength =
          recordHeader.length + chunkData.length + checksum.length;
        if (
          segmentIndex < 0 ||
          segmentLength + recordLength > maxChunkSegmentBytes
        ) {
          await startSegment();
        }
        if (
          pendingBytes > 0 &&
          pendingBytes + recordLength > chunkSegmentWriteBufferBytes
        ) {
          await flushSegmentParts();
        }
        const offset = segmentLength;
        const ref = (BigInt(segmentIndex) << 32n) | BigInt(offset);
        segmentParts.push(recordHeader, chunkData, checksum);
        pendingBytes += recordLength;
        segmentLength += recordLength;
        const first = samples[0]!;
        const last = samples.at(-1)!;
        seriesMetas.push(
          Object.freeze({
            minTime: first.timestamp,
            maxTime: last.timestamp,
            ref,
          }),
        );
      };
      for (const chunkSamples of prometheusSampleChunks(item.samples)) {
        await observeChunk(chunkSamples);
        await appendEncodedChunk(chunkSamples, appendChunk);
        processedChunks += 1;
        if (processedChunks % 256 === 0) {
          await yieldToEventLoop();
        }
      }
      addSeriesMetas(metas, seriesMetas, previousLabels, item.indexLabels,
        mergeAdjacentSeries);
      previousLabels = item.indexLabels;
      if (seriesIndex > 0 && seriesIndex % 512 === 0) {
        await yieldToEventLoop();
      }
      seriesIndex += 1;
    }
    await closeSegment();
  } finally {
    if (segmentFile) {
      await segmentFile.close().catch(() => undefined);
    }
  }
  return Object.freeze({
    metas: Object.freeze(metas.map((entries) => Object.freeze(entries))),
    minTime,
    latestSampleTime,
    numSamples,
    numFloatSamples,
    numHistogramSamples,
  });
}

export async function writeDurableFile(
  path: string,
  contents: Buffer | string,
): Promise<void> {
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
  return writePrometheusBlockInternal(
    parentDirectory,
    inputSeries,
    options,
    true,
  );
}

export function writeStoredPrometheusBlock(
  parentDirectory: string,
  inputSeries: readonly TimeSeries[],
  options: PrometheusBlockWriteOptions = {},
): Promise<PrometheusBlock> {
  return writePrometheusBlockInternal(
    parentDirectory,
    inputSeries,
    options,
    false,
  );
}

export function writeStoredPrometheusBlockForCompaction(
  parentDirectory: string,
  inputSeries: readonly TimeSeries[],
  options: PrometheusBlockWriteOptions,
  ulid?: string,
): Promise<PrometheusBlock> {
  return writePrometheusBlockInternal(
    parentDirectory,
    inputSeries,
    options,
    false,
    ulid,
  );
}

export function writeStoredPrometheusBlockFromSeries(
  parentDirectory: string,
  inputSeries: () => AsyncIterable<TimeSeries>,
  options: PrometheusBlockWriteOptions = {},
  includeSeries = false,
  blockUlid?: string,
): Promise<PrometheusBlock | undefined> {
  return writeStoredPrometheusBlockFromSeriesInternal(
    parentDirectory,
    inputSeries,
    options,
    includeSeries,
    blockUlid,
  );
}

export function writeStoredPrometheusBlockFromChunks(
  parentDirectory: string,
  inputChunks: () => AsyncIterable<TimeSeries>,
  options: PrometheusBlockWriteOptions = {},
): Promise<PrometheusBlock | undefined> {
  return writeStoredPrometheusBlockFromSeriesInternal(
    parentDirectory, inputChunks, options, false, undefined, true,
  );
}

function blockCompactionOptions(
  ulid: string,
  options: PrometheusBlockWriteOptions,
): {
  compactionLevel: number;
  sources: string[];
} {
  const compactionLevel = options.compactionLevel ?? 1;
  if (!Number.isSafeInteger(compactionLevel) || compactionLevel < 1) {
    throw new RangeError(
      'Block compaction level must be a positive safe integer',
    );
  }
  const sources =
    options.sources === undefined
      ? [ulid]
      : [
          ...new Set([
            ...options.sources,
            ...(options.includeBlockUlidInSources ? [ulid] : []),
          ]),
        ].sort();
  if (
    sources.some((source) => !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(source))
  ) {
    throw new TypeError('Block compaction sources must contain valid ULIDs');
  }
  return { compactionLevel, sources };
}

export async function writePrometheusBlockInternal(
  parentDirectory: string,
  inputSeries: readonly TimeSeries[],
  options: PrometheusBlockWriteOptions,
  copySamples: boolean,
  blockUlid?: string,
): Promise<PrometheusBlock> {
  const series = await normalizeSeries(inputSeries, copySamples);
  if (series.length === 0) {
    throw new RangeError(
      'A Prometheus block requires at least one non-empty series',
    );
  }

  const ulid = blockUlid ?? makeUlid(Date.now());
  const { compactionLevel, sources } = blockCompactionOptions(ulid, options);
  const directory = join(parentDirectory, ulid);
  await mkdir(parentDirectory, { recursive: true });
  const temporaryDirectory = await mkdtemp(
    join(parentDirectory, `.tmp-${ulid}-`),
  );
  try {
    const chunksDirectory = join(temporaryDirectory, 'chunks');
    await mkdir(chunksDirectory);
    const chunks = await writeChunks(series, chunksDirectory);
    const {
      minTime,
      latestSampleTime,
      numSamples,
      numFloatSamples,
      numHistogramSamples,
    } = chunks;
    if (!Number.isSafeInteger(latestSampleTime + 1)) {
      throw new RangeError(
        'The block time range exceeds JavaScript safe integer precision',
      );
    }
    const blockMinTime = options.timeRange?.minTime ?? minTime;
    const blockMaxTime = options.timeRange?.maxTime ?? latestSampleTime + 1;
    if (
      !Number.isSafeInteger(blockMinTime) ||
      !Number.isSafeInteger(blockMaxTime) ||
      blockMaxTime <= blockMinTime
    ) {
      throw new RangeError(
        'A Prometheus block time range must have safe integer boundaries ' +
          'with minTime < maxTime',
      );
    }
    if (minTime < blockMinTime || latestSampleTime >= blockMaxTime) {
      throw new RangeError(
        'A Prometheus block time range must contain every sample',
      );
    }
    const indexPath = join(temporaryDirectory, 'index');
    await writeIndex(series, chunks.metas, indexPath);
    const stats = Object.freeze({
      numSamples,
      numFloatSamples,
      numHistogramSamples,
      numSeries: series.length,
      numChunks: chunks.metas.reduce(
        (count, entries) => count + entries.length,
        0,
      ),
    });
    const meta = parseBlockMeta({
      ulid,
      minTime: blockMinTime,
      maxTime: blockMaxTime,
      stats,
      compaction: {
        level: compactionLevel,
        sources,
        ...(options.parents === undefined || options.parents.length === 0
          ? {}
          : { parents: options.parents }),
        ...(options.hints === undefined || options.hints.length === 0
          ? {}
          : { hints: options.hints }),
      },
      version: 1,
    });
    await writeDurableFile(
      join(temporaryDirectory, 'meta.json'),
      `${JSON.stringify(meta, null, '\t')}\n`,
    );
    await syncDirectory(chunksDirectory);
    await syncDirectory(temporaryDirectory);
    await rename(temporaryDirectory, directory);
    await syncDirectory(parentDirectory);
    const blockSeries = series.map(({ labels, samples }) =>
      Object.freeze({ labels, samples }),
    );
    return Object.freeze({
      directory,
      meta,
      series: Object.freeze(blockSeries),
    });
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function* normalizeStreamedSeries(
  inputSeries: () => AsyncIterable<TimeSeries>,
  indexSeries: PrometheusBlockIndexSeriesInput[],
  returnedSeries: TimeSeries[],
  includeSeries: boolean,
  allowAdjacentSeries = false,
): AsyncGenerator<NormalizedSeries> {
  let previousTimestamp: number | undefined;
  for await (const input of inputSeries()) {
    const normalized = (await normalizeSeries([input], false))[0];
    if (!normalized) {
      continue;
    }
    const previous = indexSeries.at(-1);
    const order = previous
      ? compareLabelSets(previous.indexLabels, normalized.indexLabels)
      : -1;
    if (order > 0 || (order === 0 && !allowAdjacentSeries)) {
      throw new TypeError(
        'Streamed block series must be strictly ordered by labels',
      );
    }
    if (order === 0 && previousTimestamp !== undefined &&
        normalized.samples[0]!.timestamp <= previousTimestamp) {
      throw new RangeError(
        'Block samples must have strictly increasing timestamps',
      );
    }
    if (order !== 0) {
      indexSeries.push(Object.freeze({
        labels: normalized.labels, indexLabels: normalized.indexLabels,
      }));
    }
    previousTimestamp = normalized.samples.at(-1)!.timestamp;
    if (includeSeries) {
      returnedSeries.push(
        Object.freeze({
          labels: normalized.labels,
          samples: normalized.samples,
        }),
      );
    }
    yield normalized;
  }
}

async function writeStoredPrometheusBlockFromSeriesInternal(
  parentDirectory: string,
  inputSeries: () => AsyncIterable<TimeSeries>,
  options: PrometheusBlockWriteOptions,
  includeSeries: boolean,
  blockUlid?: string,
  allowAdjacentSeries = false,
): Promise<PrometheusBlock | undefined> {
  const ulid = blockUlid ?? makeUlid(Date.now());
  const { compactionLevel, sources } = blockCompactionOptions(ulid, options);
  const directory = join(parentDirectory, ulid);
  await mkdir(parentDirectory, { recursive: true });
  const temporaryDirectory = await mkdtemp(
    join(parentDirectory, `.tmp-${ulid}-`),
  );
  try {
    const chunksDirectory = join(temporaryDirectory, 'chunks');
    await mkdir(chunksDirectory);
    const indexSeries: PrometheusBlockIndexSeriesInput[] = [];
    const returnedSeries: TimeSeries[] = [];
    const chunks = await writeChunks(
      normalizeStreamedSeries(
        inputSeries,
        indexSeries,
        returnedSeries,
        includeSeries,
        allowAdjacentSeries,
      ),
      chunksDirectory,
      allowAdjacentSeries,
    );
    if (indexSeries.length === 0) {
      await rm(temporaryDirectory, { recursive: true, force: true });
      return undefined;
    }
    const {
      minTime,
      latestSampleTime,
      numSamples,
      numFloatSamples,
      numHistogramSamples,
    } = chunks;
    if (!Number.isSafeInteger(latestSampleTime + 1)) {
      throw new RangeError(
        'The block time range exceeds JavaScript safe integer precision',
      );
    }
    const blockMinTime = options.timeRange?.minTime ?? minTime;
    const blockMaxTime = options.timeRange?.maxTime ?? latestSampleTime + 1;
    if (
      !Number.isSafeInteger(blockMinTime) ||
      !Number.isSafeInteger(blockMaxTime) ||
      blockMaxTime <= blockMinTime
    ) {
      throw new RangeError(
        'A Prometheus block time range must have safe boundaries ' +
          'with minTime < maxTime',
      );
    }
    if (minTime < blockMinTime || latestSampleTime >= blockMaxTime) {
      throw new RangeError(
        'A Prometheus block time range must contain every sample',
      );
    }
    await writeIndex(
      indexSeries,
      chunks.metas,
      join(temporaryDirectory, 'index'),
    );
    const stats = Object.freeze({
      numSamples,
      numFloatSamples,
      numHistogramSamples,
      numSeries: indexSeries.length,
      numChunks: chunks.metas.reduce(
        (count, entries) => count + entries.length,
        0,
      ),
    });
    const meta = parseBlockMeta({
      ulid,
      minTime: blockMinTime,
      maxTime: blockMaxTime,
      stats,
      compaction: {
        level: compactionLevel,
        sources,
        ...(options.parents === undefined || options.parents.length === 0
          ? {}
          : { parents: options.parents }),
        ...(options.hints === undefined || options.hints.length === 0
          ? {}
          : { hints: options.hints }),
      },
      version: 1,
    });
    await writeDurableFile(
      join(temporaryDirectory, 'meta.json'),
      `${JSON.stringify(meta, null, '\t')}\n`,
    );
    await syncDirectory(chunksDirectory);
    await syncDirectory(temporaryDirectory);
    await rename(temporaryDirectory, directory);
    await syncDirectory(parentDirectory);
    return Object.freeze({
      directory,
      meta,
      series: Object.freeze(returnedSeries),
    });
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
}
