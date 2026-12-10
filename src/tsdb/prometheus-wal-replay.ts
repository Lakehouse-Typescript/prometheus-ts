import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Sample } from '../model/sample.js';
import type { StoredMetricMetadata } from '../model/metadata.js';
import { type MemorySnapshot } from './memory-snapshot.js';
import { applyRecord, decodedStateFromSnapshot, emptyDecodedState, isTombstoned, type DecodedState } from './prometheus-wal-record-decode.js';
import { checkpointDirectories, extractFragmentRecords, segmentFiles } from './prometheus-wal-fragments.js';
import { metadataIdentity, metadataValuesIdentity, readMetadataSidecar } from './prometheus-wal-metadata.js';
import { PrometheusWalCorruptionError, type ExtractedWalRecords, type NativeReadResult } from './prometheus-wal-primitives.js';
import type { WalReplayStatus } from './wal-replay-status.js';

type WalSegment = Readonly<{ path: string; index: number }>;

type SnapshotReplayState = Readonly<{
  state: DecodedState | undefined;
  segmentIndex: number | undefined;
  records: ExtractedWalRecords | undefined;
}>;

type WalReplayPlan = Readonly<{
  compactSamples: boolean;
  checkpointIndex: number;
  checkpointSegments: readonly WalSegment[];
  liveSegments: readonly WalSegment[];
  snapshot: MemorySnapshot | undefined;
  snapshotState: DecodedState | undefined;
  snapshotSegmentIndex: number | undefined;
  snapshotSegmentRecords: ExtractedWalRecords | undefined;
}>;

async function readSnapshotReplayState(
  liveSegments: readonly WalSegment[],
  snapshot: MemorySnapshot | undefined,
  generation: string | undefined,
  compactSamples: boolean,
  repairTail: boolean,
): Promise<SnapshotReplayState> {
  if (!snapshot || snapshot.generation !== generation) {return { state: undefined, segmentIndex: undefined, records: undefined };}
  const snapshotIndex = liveSegments.findIndex((entry) => entry.index === snapshot.segmentIndex);
  const entry = liveSegments[snapshotIndex];
  if (!entry) {return { state: undefined, segmentIndex: undefined, records: undefined };}
  const isLastSegment = snapshotIndex === liveSegments.length - 1;
  const bytes = await readFile(entry.path);
  if (snapshot.offset > bytes.length) {return { state: undefined, segmentIndex: undefined, records: undefined };}
  try {
    const records = extractFragmentRecords(bytes, entry.path, repairTail && isLastSegment);
    const boundaryExists = snapshot.offset === 0 || records.recordEnds.includes(snapshot.offset);
    const segmentChecksum = createHash('sha256').update(bytes.subarray(0, snapshot.offset)).digest('hex');
    if (!boundaryExists || segmentChecksum !== snapshot.segmentChecksum) {
      return { state: undefined, segmentIndex: undefined, records: undefined };
    }
    try {
      return {
        state: decodedStateFromSnapshot(snapshot, compactSamples),
        segmentIndex: snapshot.segmentIndex,
        records,
      };
    } catch {
      return { state: undefined, segmentIndex: undefined, records: undefined };
    }
  } catch (error) {
    if (!repairTail || !(error instanceof PrometheusWalCorruptionError)) {throw error;}
    return { state: undefined, segmentIndex: undefined, records: undefined };
  }
}

async function createWalReplayPlan(
  directory: string,
  repairTail: boolean,
  compactSamples: boolean,
  snapshot: MemorySnapshot | undefined,
  generation: string | undefined,
): Promise<WalReplayPlan> {
  const checkpoints = await checkpointDirectories(directory);
  const lastCheckpoint = checkpoints.at(-1);
  const checkpointIndex = lastCheckpoint?.index ?? -1;
  const checkpointSegments = lastCheckpoint ? await segmentFiles(lastCheckpoint.path) : [];
  const liveSegments = (await segmentFiles(directory)).filter((entry) => entry.index > checkpointIndex);
  const snapshotState = await readSnapshotReplayState(liveSegments, snapshot, generation, compactSamples, repairTail);
  return {
    compactSamples,
    checkpointIndex,
    checkpointSegments,
    liveSegments,
    snapshot,
    snapshotState: snapshotState.state,
    snapshotSegmentIndex: snapshotState.segmentIndex,
    snapshotSegmentRecords: snapshotState.records,
  };
}

function replayUsesSnapshot(plan: WalReplayPlan): boolean {
  return plan.snapshotState !== undefined && plan.snapshotSegmentIndex !== undefined;
}

async function readReplayRecords(entry: WalSegment): Promise<ExtractedWalRecords> {
  return extractFragmentRecords(await readFile(entry.path), entry.path, false);
}

async function loadCheckpointReplayState(plan: WalReplayPlan): Promise<DecodedState> {
  const state = plan.snapshotState ?? emptyDecodedState(plan.compactSamples);
  if (replayUsesSnapshot(plan)) {return state;}
  for (const entry of plan.checkpointSegments) {
    const extracted = await readReplayRecords(entry);
    for (const record of extracted.records) {applyRecord(record, state);}
  }
  return state;
}

async function rebuildReplayStateBefore(
  plan: WalReplayPlan,
  repairTail: boolean,
  segmentIndex: number,
  recordIndex: number,
): Promise<DecodedState> {
  const usingSnapshot = replayUsesSnapshot(plan);
  const rebuilt = usingSnapshot
    ? decodedStateFromSnapshot(plan.snapshot!, plan.compactSamples)
    : emptyDecodedState(plan.compactSamples);
  if (!usingSnapshot) {
    for (const entry of plan.checkpointSegments) {
      const extracted = await readReplayRecords(entry);
      for (const record of extracted.records) {applyRecord(record, rebuilt);}
    }
  }
  const replayStartIndex = usingSnapshot ? plan.snapshotSegmentIndex as number : (plan.liveSegments[0]?.index ?? 0);
  for (const entry of plan.liveSegments) {
    if (entry.index < replayStartIndex) {continue;}
    if (entry.index > segmentIndex) {break;}
    const bytes = await readFile(entry.path);
    const extracted = entry.index === plan.snapshotSegmentIndex && plan.snapshotSegmentRecords
      ? plan.snapshotSegmentRecords
      : extractFragmentRecords(bytes, entry.path, false, repairTail);
    const count = entry.index === segmentIndex ? recordIndex : extracted.records.length;
    for (let index = 0; index < count; index += 1) {
      if (usingSnapshot && entry.index === plan.snapshotSegmentIndex
        && extracted.recordStarts[index]! < plan.snapshot!.offset) {continue;}
      applyRecord(extracted.records[index]!, rebuilt);
    }
  }
  return rebuilt;
}

function repairForExtractedSegment(
  entry: WalSegment,
  extracted: ExtractedWalRecords,
  bytes: Buffer,
  repairTail: boolean,
  isLastSegment: boolean,
): NativeReadResult['repair'] {
  if (extracted.corruption) {
    return { path: entry.path, size: extracted.validSize, segmentIndex: entry.index, reason: extracted.corruption };
  }
  if (repairTail && isLastSegment && extracted.validSize < bytes.length) {
    return {
      path: entry.path,
      size: extracted.validSize,
      segmentIndex: entry.index,
      reason: 'incomplete WAL record at end of segment',
    };
  }
  return undefined;
}

async function replayWalSegment(
  plan: WalReplayPlan,
  entry: WalSegment,
  index: number,
  state: DecodedState,
  repairTail: boolean,
): Promise<Readonly<{ state: DecodedState; repair: NativeReadResult['repair']; stop: boolean; updateStatus: boolean }>> {
  const usingSnapshot = replayUsesSnapshot(plan);
  const isLastSegment = index === plan.liveSegments.length - 1;
  if (usingSnapshot && entry.index < (plan.snapshotSegmentIndex as number)) {
    return { state, repair: undefined, stop: false, updateStatus: false };
  }
  const bytes = await readFile(entry.path);
  let extracted: ExtractedWalRecords;
  try {
    extracted = entry.index === plan.snapshotSegmentIndex && plan.snapshotSegmentRecords
      ? plan.snapshotSegmentRecords
      : extractFragmentRecords(bytes, entry.path, repairTail && isLastSegment, repairTail);
  } catch (error) {
    if (!repairTail || !(error instanceof PrometheusWalCorruptionError)) {throw error;}
    return {
      state,
      repair: { path: entry.path, size: error.offset, segmentIndex: entry.index, reason: error.message },
      stop: true,
      updateStatus: false,
    };
  }
  const repair = repairForExtractedSegment(entry, extracted, bytes, repairTail, isLastSegment);
  for (let recordIndex = 0; recordIndex < extracted.records.length; recordIndex += 1) {
    if (usingSnapshot && entry.index === plan.snapshotSegmentIndex
      && extracted.recordStarts[recordIndex]! < plan.snapshot!.offset) {continue;}
    try {
      applyRecord(extracted.records[recordIndex]!, state);
    } catch (error) {
      if (!repairTail) {throw error;}
      const rebuilt = await rebuildReplayStateBefore(plan, repairTail, entry.index, recordIndex);
      return {
        state: rebuilt,
        repair: {
          path: entry.path,
          size: extracted.recordStarts[recordIndex]!,
          segmentIndex: entry.index,
          reason: error instanceof Error ? error.message : String(error),
        },
        stop: true,
        updateStatus: false,
      };
    }
  }
  return { state, repair, stop: repair?.segmentIndex === entry.index, updateStatus: true };
}

async function replayLiveWalSegments(
  plan: WalReplayPlan,
  initialState: DecodedState,
  repairTail: boolean,
  walReplayStatus: WalReplayStatus | undefined,
): Promise<Readonly<{ state: DecodedState; repair: NativeReadResult['repair'] }>> {
  let state = initialState;
  let repair: NativeReadResult['repair'];
  for (let index = 0; index < plan.liveSegments.length; index += 1) {
    const entry = plan.liveSegments[index]!;
    const result = await replayWalSegment(plan, entry, index, state, repairTail);
    state = result.state;
    repair = result.repair ?? repair;
    if (result.updateStatus) {walReplayStatus?.update(entry.index);}
    if (result.stop) {break;}
  }
  return { state, repair };
}

async function replayMetadata(
  directory: string,
  state: DecodedState,
  plan: WalReplayPlan,
  walReplayStatus: WalReplayStatus | undefined,
): Promise<readonly StoredMetricMetadata[]> {
  const sidecar = await readMetadataSidecar(directory, walReplayStatus);
  const metadataByIdentity = new Map<string, StoredMetricMetadata>(
    (replayUsesSnapshot(plan) ? plan.snapshot!.metadata : []).map((entry) => [metadataIdentity(entry), entry]),
  );
  const sidecarValues = new Set<string>();
  for (const entry of sidecar ?? []) {
    metadataByIdentity.set(metadataIdentity(entry), entry);
    sidecarValues.add(metadataValuesIdentity(entry));
  }
  for (const entry of state.metadataByRef.values()) {
    if (sidecar && sidecarValues.has(metadataValuesIdentity(entry))) {continue;}
    metadataByIdentity.set(metadataIdentity(entry), entry);
  }
  return Object.freeze([...metadataByIdentity.values()]);
}

async function replaySamples(
  state: DecodedState,
  onReplaySample: ((sample: Sample) => void) | undefined,
): Promise<readonly Sample[]> {
  if (onReplaySample) {
    const sampleStore = state.sampleStore;
    if (!sampleStore) {throw new Error('Compact WAL sample store is unavailable');}
    for (let index = 0; index < state.sampleRefs.length; index += 1) {
      const reference = state.sampleRefs[index];
      state.sampleRefs[index] = undefined;
      if (typeof reference === 'bigint') {
        const timestamp = sampleStore.timestampAt(index);
        if (timestamp === undefined) {throw new Error(`Missing decoded WAL sample ${index}`);}
        if (!isTombstoned(state, reference, timestamp)) {onReplaySample(sampleStore.sampleAt(index)!);}
      }
      if ((index + 1) % 1_024 === 0) {await yieldToEventLoop();}
    }
    return Object.freeze([]);
  }
  const samples: Sample[] = [];
  for (let index = 0; index < state.sampleRefs.length; index += 1) {
    const reference = state.sampleRefs[index];
    if (reference !== undefined && typeof reference !== 'bigint'
      && !isTombstoned(state, reference.ref, reference.sample.timestamp)) {samples.push(reference.sample);}
    if ((index + 1) % 1_024 === 0) {await yieldToEventLoop();}
  }
  return Object.freeze(samples);
}

export async function readNativeWal(
  directory: string,
  repairTail: boolean,
  walReplayStatus?: WalReplayStatus,
  snapshot?: MemorySnapshot,
  generation?: string,
  onReplaySample?: (sample: Sample) => void,
): Promise<NativeReadResult> {
  const compactSamples = onReplaySample !== undefined;
  const plan = await createWalReplayPlan(directory, repairTail, compactSamples, snapshot, generation);
  const usingSnapshot = replayUsesSnapshot(plan);
  const replayStartIndex = usingSnapshot ? plan.snapshotSegmentIndex as number : (plan.liveSegments[0]?.index ?? 0);
  walReplayStatus?.start(replayStartIndex, plan.liveSegments.at(-1)?.index ?? replayStartIndex);
  const checkpointState = await loadCheckpointReplayState(plan);
  const replayed = await replayLiveWalSegments(plan, checkpointState, repairTail, walReplayStatus);
  const metadata = await replayMetadata(directory, replayed.state, plan, walReplayStatus);
  const replay = await replaySamples(replayed.state, onReplaySample);
  const replayExemplars = replayed.state.exemplarRefs
    .filter(({ ref, exemplar }) => !isTombstoned(replayed.state, ref, exemplar.timestamp))
    .map(({ exemplar }) => exemplar);
  const lastSegmentIndex = replayed.repair?.segmentIndex ?? plan.liveSegments.at(-1)?.index ?? plan.checkpointIndex + 1;
  return Object.freeze({
    replay,
    replayExemplars: Object.freeze(replayExemplars),
    replayMetadata: metadata,
    seriesRefs: replayed.state.seriesRefs,
    seriesLabels: replayed.state.seriesLabels,
    nextSeriesRef: replayed.state.nextSeriesRef,
    lastSegmentIndex,
    ...(replayed.repair ? { repair: replayed.repair } : {}),
  });
}

