import { type Label } from '../../model/labels.js';
import { type Sample, type TimeSeries } from '../../model/sample.js';
import { type HeadSampleStore } from '../head-sample-store.js';
import { type HeadSampleIndex } from '../head-sample-index.js';
import { type BlockSeriesFingerprintIndex } from '../block-series-fingerprint-index.js';
import { type PrometheusBlock, type PrometheusBlockIndex } from '../prometheus-block.js';

export const DEFAULT_BLOCK_DURATION_MS = 2 * 60 * 60 * 1_000;

export const DEFAULT_RETENTION_DURATION_MS = 15 * 24 * 60 * 60 * 1_000;

export const DEFAULT_MAX_EXEMPLARS = 100_000;

export const AGENT_WAL_BUCKET_DURATION_MS = 60_000;

export const MAX_PROMETHEUS_BLOCK_DURATION_MS = 31 * 24 * 60 * 60 * 1_000;

export const PROMETHEUS_BLOCK_RANGE_FACTOR = 3;

export const PROMETHEUS_BLOCK_RANGE_COUNT = 10;

export const compactionDurationBoundsSeconds = Object.freeze(Array.from({ length: 14 }, (_, index) => 2 ** index));

export const emptyBlockSeries: readonly TimeSeries[] = Object.freeze([]);

export const temporaryPrometheusBlockDirectory = /^\.tmp-[0-7][0-9A-HJKMNP-TV-Z]{25}-[\s\S]{6,}$/u;

export const temporaryPrometheusBlockDeletionDirectory = /^\.tmp-delete-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export const blockWithoutSeries = (block: PrometheusBlock): PrometheusBlock => Object.freeze({
  directory: block.directory,
  meta: block.meta,
  series: emptyBlockSeries,
});

export function isInterruptedBlockDirectory(name: string): boolean {
  return temporaryPrometheusBlockDirectory.test(name)
    || temporaryPrometheusBlockDeletionDirectory.test(name);
}

export function checkAbortSignal(signal: AbortSignal | undefined, context: string): void {
  if (signal?.aborted) {throw signal.reason ?? new DOMException(`${context} was cancelled`, 'AbortError');}
}

export type AgentWalBucketStats = { samples: number; minTime: number; maxTime: number };

export type HeadSampleIndexesInline = Readonly<{
  first: number;
  second: number;
  third?: number;
  fourth?: number;
  fifth?: number;
  sixth?: number;
  seventh?: number;
  eighth?: number;
}>;

export type HeadSampleIndexes = number | HeadSampleIndexesInline | number[] | HeadSampleIndex | undefined;

export function headSampleIndexesInlineCount(indexes: HeadSampleIndexesInline): number {
  if (indexes.eighth !== undefined) {return 8;}
  if (indexes.seventh !== undefined) {return 7;}
  if (indexes.sixth !== undefined) {return 6;}
  if (indexes.fifth !== undefined) {return 5;}
  if (indexes.fourth !== undefined) {return 4;}
  return indexes.third === undefined ? 2 : 3;
}

export function headSampleIndexAtInline(indexes: HeadSampleIndexesInline, index: number): number | undefined {
  switch (index) {
    case 0: return indexes.first;
    case 1: return indexes.second;
    case 2: return indexes.third;
    case 3: return indexes.fourth;
    case 4: return indexes.fifth;
    case 5: return indexes.sixth;
    case 6: return indexes.seventh;
    case 7: return indexes.eighth;
    default: return undefined;
  }
}

export function createInlineHeadSampleIndexes(values: readonly number[]): HeadSampleIndexesInline | number[] {
  switch (values.length) {
    case 2: return Object.freeze({ first: values[0]!, second: values[1]! });
    case 3: return Object.freeze({ first: values[0]!, second: values[1]!, third: values[2]! });
    case 4: return Object.freeze({
      first: values[0]!, second: values[1]!, third: values[2]!, fourth: values[3]!,
    });
    case 5: return Object.freeze({
      first: values[0]!, second: values[1]!, third: values[2]!, fourth: values[3]!, fifth: values[4]!,
    });
    case 6: return Object.freeze({
      first: values[0]!, second: values[1]!, third: values[2]!, fourth: values[3]!,
      fifth: values[4]!, sixth: values[5]!,
    });
    case 7: return Object.freeze({
      first: values[0]!, second: values[1]!, third: values[2]!, fourth: values[3]!,
      fifth: values[4]!, sixth: values[5]!, seventh: values[6]!,
    });
    case 8: return Object.freeze({
      first: values[0]!, second: values[1]!, third: values[2]!, fourth: values[3]!,
      fifth: values[4]!, sixth: values[5]!, seventh: values[6]!, eighth: values[7]!,
    });
    default: return [...values];
  }
}

export type HeadSeries = {
  labels: readonly Label[];
  sampleIndexes: HeadSampleIndexes;
  store: HeadSampleStore;
  agentLatestSample?: Sample;
};

export type MutableHeadState = {
  series: Map<string, HeadSeries>;
  labelIndex: Map<string, Map<string, Set<string>>>;
  walSamples: HeadSampleStore;
  sampleCount: number;
  indexPackedBackingBytes: number;
};

export type PreparedBlockState = {
  blocks: PrometheusBlock[];
  blockIndexes: Map<string, PrometheusBlockIndex>;
  blockSeriesFingerprints: BlockSeriesFingerprintIndex;
  blockSizeBytesByUlid: Map<string, bigint>;
  minimumValidTimestamp: number;
};

export type MutableSeries = {
  labels: readonly Label[];
  samples: Sample[];
};

export type CompactionCandidateSeries =
  | { labels: readonly Label[]; headSampleIndexes: number[] }
  | {
      labels: readonly Label[];
      samplesByTimestamp: Map<number, CompactionCandidateSample>;
    };

export type CompactionCandidateSample = {
  value: Sample | number;
  sourceBlockUlids?: BlockUlidReferences;
};

export type PersistedSampleLocation = Readonly<{
  sample: Sample;
  blockUlids: BlockUlidReferences;
}>;

export type BlockUlidReferences = string | Set<string>;

export function addBlockUlid(references: BlockUlidReferences | undefined, ulid: string): BlockUlidReferences {
  if (references === undefined || references === ulid) {return ulid;}
  if (typeof references === 'string') {return new Set([references, ulid]);}
  references.add(ulid);
  return references;
}

export function hasBlockUlidIn(references: BlockUlidReferences | undefined, candidates: ReadonlySet<string>): boolean {
  if (references === undefined) {return false;}
  if (typeof references === 'string') {return candidates.has(references);}
  for (const ulid of references) { if (candidates.has(ulid)) { return true; } }
  return false;
}

export function addReplacedBlockUlids(
  references: BlockUlidReferences | undefined,
  replacedUlids: ReadonlySet<string>,
  result: Set<string>,
): void {
  if (references === undefined) {return;}
  if (typeof references === 'string') {
    if (replacedUlids.has(references)) {result.add(references);}
    return;
  }
  for (const ulid of references) { if (replacedUlids.has(ulid)) { result.add(ulid); } }
}

export type StorageLock = Readonly<{
  path: string;
  token: string;
  release: () => Promise<void>;
}>;
