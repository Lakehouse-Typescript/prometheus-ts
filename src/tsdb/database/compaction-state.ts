import type { Sample } from '../../model/sample.js';
import type { PrometheusBlock, PrometheusBlockMeta, PrometheusBlockParent } from '../prometheus-block.js';
import type { HeadSampleStore } from '../head-sample-store.js';
import type { DeletionMatcherGroup, DeletionRecord } from './options.js';
import type { CompactionSampleKey } from './compaction-helpers.js';
import type {
  BlockUlidReferences,
  CompactionCandidateSeries,
  MutableHeadState,
  PreparedBlockState,
} from './early.js';
import type { PrometheusBlockIntervalIndex } from './block-interval.js';
import type { CompactionSnapshotIndex } from './compaction-snapshot-index.js';

export type BlockCompactionState = {
  includeSeries: boolean;
  shouldYield: () => boolean;
  existingBlocks: PrometheusBlock[];
  walSamplesReference: HeadSampleStore;
  walSamplesSnapshotLength: number;
  deletionsSnapshot: DeletionRecord[];
  latestTimestamp: number | undefined;
  walSampleIndexByKeyAtSnapshot: CompactionSnapshotIndex;
  compactionSampleIndexes: number[];
  windowsToRewrite: Set<number>;
  blockedCompactionWindows: Set<number>;
  blockedBlockUlids: Set<string>;
  blockWindowRanges: Array<Readonly<{ block: PrometheusBlock; firstMinTime: number; lastMinTime: number }>>;
  blockIntervalIndex: PrometheusBlockIntervalIndex;
  deletionMatcherGroups: DeletionMatcherGroup[];
  blockUlidsBySampleKey: Map<CompactionSampleKey, BlockUlidReferences>;
  createdHeadSamples: Uint8Array | undefined;
  createdHeadBlocksByMinTime: Map<number, string>;
  blocksBeingRewritten: Set<string>;
  candidates: Map<number, Map<string, CompactionCandidateSeries>>;
  retentionCutoff: number | undefined;
  effectiveRetentionCutoff: number | undefined;
  createdBlocks: PrometheusBlock[];
  replacedBlockUlids: Set<string>;
  existingBlockMetadataByUlid: Map<string, PrometheusBlockMeta>;
  directoriesToRemove: string[];
  preparedWalReplacement: string | undefined;
  preparedWalMetadataKeys: Set<string>;
  preparedHeadState: MutableHeadState | undefined;
  preparedBlockState: PreparedBlockState | undefined;
  releaseCommitGate: (() => void) | undefined;
  stateCommitted: boolean;
  retainedBlocks: PrometheusBlock[];
  sizeExpiredBlocks: PrometheusBlock[];
  hasRetainedBlockedBlocks: boolean;
  blockedRetainedWindows: Set<number>;
  retainedBlockUlids: Set<string>;
  sizeExpiredBlockUlids: Set<string>;
  retainedWalSamples: Sample[];
  retainedSnapshotSlots: Uint8Array;
  retainedSnapshotSampleCount: number;
  retainedCatchupKeys: Set<CompactionSampleKey>;
  earliestRetainedWalBlockEnd: number | undefined;
  walSnapshotReplacementNeeded: boolean;
  walSamplesStagedThroughLength: number;
  catchupPreservesSnapshot: boolean;
  catchupWalSampleCount: number;
  compactionParentsByMinTime: Map<number, readonly PrometheusBlockParent[]>;
  walSampleIndexesByRewriteWindow: Map<number, { sampleIndexes: Float64Array; nextIndex: number }> | undefined;
};
