import type { PrometheusBlockMeta } from './index-cache.js';

type RawRecord = Record<string, unknown>;
type BlockStats = PrometheusBlockMeta['stats'];
type BlockCompaction = PrometheusBlockMeta['compaction'];
type BlockCompactionParent = NonNullable<BlockCompaction['parents']>[number];
const ulidPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;

function requireRecord(value: unknown, context: string): RawRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be a JSON object`);
  }
  return value as RawRecord;
}

function safeInteger(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`${context} must be a safe integer`);
  }
  return value;
}

function nonNegativeCount(value: unknown, context: string): number {
  const count = safeInteger(value, context);
  if (count < 0) {throw new RangeError(`${context} must be non-negative`);}
  return count;
}

function parseBlockStats(value: unknown): BlockStats {
  const raw = requireRecord(value, 'Block stats');
  const numHistogramSamples = nonNegativeCount(raw.numHistogramSamples ?? 0, 'Block stats.numHistogramSamples');
  const defaultNumSamples = (typeof raw.numFloatSamples === 'number' ? raw.numFloatSamples : 0) + numHistogramSamples;
  const numSamples = nonNegativeCount(raw.numSamples ?? defaultNumSamples, 'Block stats.numSamples');
  const numFloatSamples = nonNegativeCount(
    raw.numFloatSamples ?? (numSamples - numHistogramSamples),
    'Block stats.numFloatSamples',
  );
  if (numSamples !== numFloatSamples + numHistogramSamples) {
    throw new TypeError('Block sample statistics do not add up');
  }
  const numTombstones = nonNegativeCount(raw.numTombstones ?? 0, 'Block stats.numTombstones');
  return Object.freeze({
    numSamples,
    numFloatSamples,
    numHistogramSamples,
    numSeries: nonNegativeCount(raw.numSeries ?? 0, 'Block stats.numSeries'),
    numChunks: nonNegativeCount(raw.numChunks ?? 0, 'Block stats.numChunks'),
    ...(numTombstones > 0 ? { numTombstones } : {}),
  });
}

function parseCompactionParent(
  value: unknown,
  index: number,
  blockUlid: string,
  seenUlids: Set<string>,
): BlockCompactionParent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`Block compaction parent ${index} must be an object`);
  }
  const descriptor = value as RawRecord;
  if (typeof descriptor.ulid !== 'string' || !ulidPattern.test(descriptor.ulid)) {
    throw new TypeError(`Block compaction parent ${index} must contain a valid ULID`);
  }
  if (descriptor.ulid === blockUlid) {throw new TypeError('A TSDB block cannot be its own compaction parent');}
  if (seenUlids.has(descriptor.ulid)) {throw new TypeError(`Duplicate TSDB compaction parent ${descriptor.ulid}`);}
  seenUlids.add(descriptor.ulid);
  const minTime = safeInteger(descriptor.minTime, `Block compaction parent ${index} minTime`);
  const maxTime = safeInteger(descriptor.maxTime, `Block compaction parent ${index} maxTime`);
  if (maxTime <= minTime) {
    throw new RangeError(`Block compaction parent ${index} maxTime must be greater than minTime`);
  }
  return Object.freeze({ ulid: descriptor.ulid, minTime, maxTime });
}

function parseCompaction(value: unknown, blockUlid: string): BlockCompaction {
  const raw = requireRecord(value, 'Block compaction metadata');
  const sources = raw.sources ?? [];
  if (!Array.isArray(sources)
    || sources.some((source) => typeof source !== 'string' || !ulidPattern.test(source))) {
    throw new TypeError('Block compaction sources must be a sequence of valid ULIDs');
  }
  const rawParents = raw.parents ?? [];
  if (!Array.isArray(rawParents)) {throw new TypeError('Block compaction parents must be a sequence');}
  const deletable = raw.deletable ?? false;
  if (typeof deletable !== 'boolean') {throw new TypeError('Block compaction deletable must be a boolean');}
  const failed = raw.failed ?? false;
  if (typeof failed !== 'boolean') {throw new TypeError('Block compaction failed must be a boolean');}
  const rawHints = raw.hints ?? [];
  if (!Array.isArray(rawHints) || rawHints.some((hint) => typeof hint !== 'string')) {
    throw new TypeError('Block compaction hints must be a sequence of strings');
  }
  const seenUlids = new Set<string>();
  const parents = rawParents.map((parent, index) => parseCompactionParent(parent, index, blockUlid, seenUlids));
  return Object.freeze({
    level: safeInteger(raw.level, 'Block compaction.level'),
    sources: Object.freeze([...sources] as string[]),
    ...(deletable ? { deletable: true } : {}),
    ...(parents.length > 0 ? { parents: Object.freeze(parents) } : {}),
    ...(failed ? { failed: true } : {}),
    ...(rawHints.length > 0 ? { hints: Object.freeze([...rawHints] as string[]) } : {}),
  });
}

export function parseBlockMeta(value: unknown): PrometheusBlockMeta {
  const record = requireRecord(value, 'Block meta');
  if (typeof record.ulid !== 'string' || !ulidPattern.test(record.ulid)) {
    throw new TypeError('Block meta must contain a valid ULID');
  }
  const minTime = safeInteger(record.minTime, 'Block minTime');
  const maxTime = safeInteger(record.maxTime, 'Block maxTime');
  if (maxTime <= minTime) {throw new RangeError('Block maxTime must be greater than minTime');}
  if (record.version !== 1) {throw new TypeError(`Unsupported block metadata version ${String(record.version)}`);}
  return Object.freeze({
    ulid: record.ulid,
    minTime,
    maxTime,
    stats: parseBlockStats(record.stats),
    compaction: parseCompaction(record.compaction, record.ulid),
    version: 1,
  });
}
