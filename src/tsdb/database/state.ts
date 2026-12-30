import type { Exemplar } from '../../model/exemplar.js';
import { ExemplarIndex } from './exemplar-index.js';
import type { StoredMetricMetadata } from '../../model/metadata.js';
import type { WriteAheadLog } from '../wal.js';
import { HeadSampleStore } from '../head-sample-store.js';
import { BlockSeriesFingerprintIndex } from '../block-series-fingerprint-index.js';
import type { PrometheusBlock, PrometheusBlockIndex } from '../prometheus-block.js';
import { type HeadSeries, type AgentWalBucketStats, compactionDurationBoundsSeconds, type StorageLock } from './early.js';
import type { DatabaseAppendListener, DatabaseTsdbStatus, DeletionRecord } from './options.js';

export class DatabaseState {
  series = new Map<string, HeadSeries>();

  labelIndex = new Map<string, Map<string, Set<string>>>();

  blocks: PrometheusBlock[] = [];

  blockIndexes = new Map<string, PrometheusBlockIndex>();

  blockSeriesFingerprints = new BlockSeriesFingerprintIndex();

  blockSizeBytesByUlid = new Map<string, bigint>();

  blockReadCounts = new Map<string, number>();

  blockReadWaiters = new Map<string, Set<() => void>>();

  walSamples = new HeadSampleStore();

  headIndexPackedBackingBytes = 0;

  agentSampleHashesBySeries = new Map<string, Map<number, string>>();

  agentBucketStats = new Map<number, AgentWalBucketStats>();

  agentSampleCount = 0;

  agentMinTimestamp: number | undefined;

  agentMaxTimestamp: number | undefined;

  exemplars: Exemplar[] = [];

  readonly exemplarIndex = new ExemplarIndex();

  replaceExemplars(exemplars: Exemplar[]): void {
    this.exemplars = exemplars;
    this.exemplarCursor = 0;
    this.exemplarIndex.replace(exemplars);
  }

  metadata = new Map<string, Map<string, StoredMetricMetadata>>();

  exemplarCursor = 0;

  sizeRetentionsTotal = 0;

  compactionsTriggeredTotal = 0;

  compactionsFailedTotal = 0;

  compactionsInProgress = 0;

  compactionDurationSecondsSum = 0;

  compactionDurationCount = 0;

  compactionDurationBucketCounts = new Array<number>(compactionDurationBoundsSeconds.length).fill(0);

  exemplarCheckpointNeeded = false;

  walCheckpointNeeded = false;

  appendQueue: Promise<void> = Promise.resolve();

  appendNotifications = new Set<Promise<void>>();

  appendListeners = new Set<DatabaseAppendListener>();

  blockQueue: Promise<void> = Promise.resolve();

  closed = false;

  sampleCount = 0;

  cachedTsdbStatus: Readonly<{ expiresAt: number; status: DatabaseTsdbStatus }> | undefined;

  tsdbStatusRevision = 0;

  minimumValidTimestamp = Number.MIN_SAFE_INTEGER;

  maintenanceNeeded = true;

  compactionCommitRecoveryRequired = false;

  latestTimestamp: number | undefined;

  earliestTimestamp: number | undefined;

  earliestTimestampValid = false;

  nextCompactionBoundary: number | undefined;

  deletions: DeletionRecord[] = [];

  constructor(
    readonly wal: WriteAheadLog,
    readonly storageDirectory: string,
    public outOfOrderTimeWindowMs: number,
    readonly maxFutureTimeMs: number,
    readonly blockDirectory: string,
    readonly blockDurationMs: number,
    public maxBlockDurationMs: number,
    readonly automaticMaxBlockDuration: boolean,
    public retentionDurationMs: number,
    public retentionSizeBytes: number,
    public maxExemplars: number,
    readonly storeStartTimestamps: boolean,
    readonly enableCreatedTimestampZeroIngestion: boolean,
    readonly agentMode: boolean,
    readonly agentRetentionMinTimeMs: number,
    readonly enableMemorySnapshotOnShutdown: boolean,
    readonly storageLocks: readonly StorageLock[],
  ) {}
  }
