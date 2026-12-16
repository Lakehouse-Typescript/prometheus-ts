import type { DatabaseAppendService } from './services/append.js';
import type { DatabaseCardinalityStatsService } from './services/cardinality-stats.js';
import type { DatabaseCompactBlocksService } from './services/compact-blocks.js';
import type { DatabaseCompactCandidateService } from './services/compact-candidates.js';
import type { DatabaseCompactCommitService } from './services/compact-commit.js';
import type { DatabaseCompactLargerService } from './services/compact-larger.js';
import type { DatabaseCompactPlanningService } from './services/compact-planning.js';
import type { DatabaseCompactRetentionService } from './services/compact-retention.js';
import type { DatabaseCompactWalService } from './services/compact-wal.js';
import type { DatabaseCompactWindowSamplesService } from './services/compact-window-samples.js';
import type { DatabaseCompactWriteService } from './services/compact-write.js';
import type { DatabaseHeadInsertService } from './services/head-insert.js';
import type { DatabaseHeadReadService } from './services/head-read.js';
import type { DatabaseHeadStateService } from './services/head-state.js';
import type { DatabaseLabelQueryService } from './services/label-query.js';
import type { DatabaseMutationsService } from './services/mutations.js';
import type { DatabaseQueryPreparationCacheService } from './services/query-preparation-cache.js';
import type { DatabaseQueryPreparationCostService } from './services/query-preparation-cost.js';
import type { DatabaseQueryPreparationOutputService } from './services/query-preparation-output.js';
import type { DatabaseQueryPreparationStateService } from './services/query-preparation-state.js';
import type { DatabaseQueryPreparationService } from './services/query-preparation.js';
import type { DatabaseRangeQueryService } from './services/range-query.js';
import type { DatabaseStatsService } from './services/stats.js';
import type { DatabaseStorageStateService } from './services/storage-state.js';
import type { DatabaseState } from './state.js';

export interface DatabaseRuntime {
  state: DatabaseState;
  append: DatabaseAppendService;
  cardinalityStats: DatabaseCardinalityStatsService;
  compactBlocks: DatabaseCompactBlocksService;
  compactCandidates: DatabaseCompactCandidateService;
  compactCommit: DatabaseCompactCommitService;
  compactLarger: DatabaseCompactLargerService;
  compactPlanning: DatabaseCompactPlanningService;
  compactRetention: DatabaseCompactRetentionService;
  compactWal: DatabaseCompactWalService;
  compactWindowSamples: DatabaseCompactWindowSamplesService;
  compactWrite: DatabaseCompactWriteService;
  headInsert: DatabaseHeadInsertService;
  headRead: DatabaseHeadReadService;
  headState: DatabaseHeadStateService;
  labelQuery: DatabaseLabelQueryService;
  mutations: DatabaseMutationsService;
  queryPreparationCache: DatabaseQueryPreparationCacheService;
  queryPreparationCost: DatabaseQueryPreparationCostService;
  queryPreparationOutput: DatabaseQueryPreparationOutputService;
  queryPreparationState: DatabaseQueryPreparationStateService;
  queryPreparation: DatabaseQueryPreparationService;
  rangeQuery: DatabaseRangeQueryService;
  stats: DatabaseStatsService;
  storageState: DatabaseStorageStateService;
}

export type DatabaseAppendContext = Pick<
  DatabaseRuntime,
  'headInsert' | 'headRead' | 'headState' | 'state' | 'stats' | 'storageState'
>;
export type DatabaseCardinalityStatsContext = Pick<
  DatabaseRuntime,
  'headState' | 'state'
>;
export type DatabaseCompactBlocksContext = Pick<
  DatabaseRuntime,
  | 'compactCandidates'
  | 'compactCommit'
  | 'compactPlanning'
  | 'compactRetention'
  | 'compactWal'
  | 'compactWindowSamples'
  | 'compactWrite'
  | 'state'
  | 'storageState'
>;
export type DatabaseCompactCandidateContext = Pick<
  DatabaseRuntime,
  'headRead' | 'state'
>;
export type DatabaseCompactCommitContext = Pick<
  DatabaseRuntime,
  'compactWal' | 'headRead' | 'headState' | 'state' | 'storageState'
>;
export type DatabaseCompactLargerContext = Pick<
  DatabaseRuntime,
  'state' | 'storageState'
>;
export type DatabaseCompactPlanningContext = Pick<
  DatabaseRuntime,
  'state' | 'storageState'
>;
export type DatabaseCompactRetentionContext = Pick<DatabaseRuntime, 'state'>;
export type DatabaseCompactWalContext = Pick<
  DatabaseRuntime,
  'headInsert' | 'headRead' | 'headState' | 'state' | 'storageState'
>;
export type DatabaseCompactWindowSamplesContext = Pick<
  DatabaseRuntime,
  'state' | 'storageState'
>;
export type DatabaseCompactWriteContext = Pick<
  DatabaseRuntime,
  'state' | 'storageState'
>;
export type DatabaseHeadInsertContext = Pick<
  DatabaseRuntime,
  'headState' | 'state' | 'storageState'
>;
export type DatabaseHeadReadContext = Pick<
  DatabaseRuntime,
  'headState' | 'state' | 'storageState'
>;
export type DatabaseHeadStateContext = Pick<
  DatabaseRuntime,
  'headInsert' | 'state' | 'stats' | 'storageState'
>;
export type DatabaseLabelQueryContext = Pick<
  DatabaseRuntime,
  'headRead' | 'headState' | 'state' | 'storageState'
>;
export type DatabaseMutationsContext = Pick<
  DatabaseRuntime,
  | 'compactBlocks'
  | 'compactLarger'
  | 'headRead'
  | 'headState'
  | 'rangeQuery'
  | 'state'
  | 'stats'
  | 'storageState'
>;
export type DatabaseQueryPreparationCacheContext = Pick<
  DatabaseRuntime,
  'storageState' | 'state'
>;
export type DatabaseQueryPreparationCostContext = Pick<
  DatabaseRuntime,
  'queryPreparationCache' | 'state'
>;
export type DatabaseQueryPreparationOutputContext = Pick<
  DatabaseRuntime,
  | 'labelQuery'
  | 'queryPreparation'
  | 'queryPreparationCache'
  | 'queryPreparationCost'
  | 'rangeQuery'
  | 'storageState'
  | 'state'
>;
export type DatabaseQueryPreparationStateContext = Pick<
  DatabaseRuntime,
  'headRead' | 'headState' | 'state' | 'storageState'
>;
export type DatabaseQueryPreparationContext = Pick<
  DatabaseRuntime,
  'headRead' | 'queryPreparationOutput' | 'queryPreparationState' | 'state'
>;
export type DatabaseRangeQueryContext = Pick<
  DatabaseRuntime,
  'headRead' | 'labelQuery' | 'state' | 'storageState'
>;
export type DatabaseStatsContext = Pick<DatabaseRuntime, 'headState' | 'state'>;
export type DatabaseStorageStateContext = Pick<
  DatabaseRuntime,
  'headRead' | 'headState' | 'state' | 'stats'
>;
