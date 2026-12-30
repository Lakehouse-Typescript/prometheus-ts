import type { DatabaseAppendContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { runAppendListener } from '../append-listener-context.js';
import { createExemplar, type Exemplar } from '../../../model/exemplar.js';
import {
  CUSTOM_BUCKET_SCHEMA,
  createNativeHistogramSample,
  MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA,
  reduceNativeHistogramResolution,
} from '../../../model/histogram.js';
import {
  createMetricMetadata,
  createStoredMetricMetadata,
  type MetricMetadata,
  type MetricMetadataSource,
  type StoredMetricMetadata,
} from '../../../model/metadata.js';
import { withoutEmptyLabels } from '../../../model/labels.js';
import {
  createStoredSample,
  isNativeHistogramSample,
  samplesEqual,
  type Sample,
} from '../../../model/sample.js';
import { sortCooperatively } from '../../../util/sort.js';
import { compareUtf8Strings } from '../../../util/utf8.js';
import { log } from '../../../util/logger.js';
import { latestAllowedTimestamp } from '../future-time.js';
import { HeadSampleStore } from '../../head-sample-store.js';
import { headSampleStoreIndexes } from '../bounded-set.js';
import { compactionSampleKey } from '../compaction-helpers.js';
import {
  zeroSampleAtStart,
  FutureSampleError,
  DuplicateSampleError,
  withoutStartTimestamp,
  type DatabaseAppendEvent,
  type DatabaseAppendListener,
  type MetricMetadataQuery,
} from '../options.js';

type AppendRequest = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
  source: MetricMetadataSource;
  resolve: (count: number) => void;
  reject: (error: unknown) => void;
}>;

type AppendBatch = {
  requests: AppendRequest[];
  sampleCount: number;
  token: Promise<void>;
  started: boolean;
};

export class DatabaseAppendService {
  private pendingBatch: AppendBatch | undefined;
  constructor(private readonly runtime: DatabaseAppendContext) {}
  append(samples: readonly Sample[]): Promise<void> {
    return this.appendWithExemplars(samples).then(() => undefined);
  }

  appendWithExemplars(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[] = [],
  ): Promise<number> {
    return this.appendWithData(samples, exemplars, []);
  }

  appendWithMetadata(
    samples: readonly Sample[],
    metadata: readonly MetricMetadata[],
    metadataSource: MetricMetadataSource = 'scrape',
  ): Promise<void> {
    return this.appendWithData(samples, [], metadata, metadataSource).then(
      () => undefined,
    );
  }

  appendWithData(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[] = [],
    metadata: readonly MetricMetadata[] = [],
    metadataSource: MetricMetadataSource = 'remote_write',
  ): Promise<number> {
    if (this.runtime.state.closed) {
      return Promise.reject(new Error('TSDB is closed'));
    }
    if (this.runtime.state.compactionCommitRecoveryRequired) {
      return Promise.reject(
        new Error(
          'TSDB compaction recovery is required before accepting writes',
        ),
      );
    }
    return new Promise<number>((resolve, reject) => {
      const request: AppendRequest = {
        samples: samples.slice(),
        exemplars: exemplars.slice(),
        metadata: metadata.slice(),
        source: metadataSource,
        resolve,
        reject,
      };
      let batch = this.pendingBatch;
      if (
        !batch ||
        batch.started ||
        batch.token !== this.runtime.state.appendQueue ||
        batch.requests.length >= 128 ||
        batch.sampleCount + samples.length > 100_000
      ) {
        const preceding = this.runtime.state.appendQueue;
        const next: AppendBatch = {
          requests: [],
          sampleCount: 0,
          token: preceding,
          started: false,
        };
        const operation = preceding.then(async () => {
          await yieldToEventLoop();
          next.started = true;
          if (this.pendingBatch === next) {
            this.pendingBatch = undefined;
          }
          try {
            await this.persistBatch(next.requests);
          } catch (error) {
            for (const entry of next.requests) {
              entry.reject(error);
            }
          }
        });
        next.token = operation.then(
          () => undefined,
          () => undefined,
        );
        this.runtime.state.appendQueue = next.token;
        this.pendingBatch = next;
        batch = next;
      }
      batch.requests.push(request);
      batch.sampleCount += samples.length;
    });
  }

  private async persistBatch(
    requests: readonly AppendRequest[],
  ): Promise<void> {
    if (this.runtime.state.compactionCommitRecoveryRequired) {
      throw new Error(
        'TSDB compaction recovery is required before accepting writes',
      );
    }
    const validation = this.runtime.headInsert.createBatchValidationState();
    const prepared: Array<{
      request: AppendRequest;
      accepted: Readonly<{ samples: Sample[]; fingerprints: string[] }>;
      exemplars: Exemplar[];
      metadata: StoredMetricMetadata[];
    }> = [];
    const metadataKeys = new Set<string>();
    for (const request of requests) {
      try {
        const validated = await this.validateAppendInputs(
          request.samples,
          request.exemplars,
          request.metadata,
          request.source,
        );
        const exemplars = await this.filterAcceptedExemplars(
          validated.exemplars,
        );
        const metadata = (
          await this.filterNewMetadata(validated.metadata)
        ).filter((entry) => {
          const key = this.runtime.headRead.metricMetadataKey(entry);
          if (metadataKeys.has(key)) {
            return false;
          }
          return true;
        });
        const unpersisted = await this.excludePersistedSamples(
          validated.samples,
        );
        const accepted = await this.runtime.headInsert.validateBatchInto(
          unpersisted,
          validation,
        );
        this.runtime.headInsert.advanceBatchValidation(
          validation,
          accepted.samples,
        );
        for (const entry of metadata) {
          metadataKeys.add(this.runtime.headRead.metricMetadataKey(entry));
        }
        prepared.push({ request, accepted, exemplars, metadata });
      } catch (error) {
        request.reject(error);
      }
    }
    if (prepared.length === 0) {
      return;
    }
    const samples: Sample[] = [];
    const fingerprints: string[] = [];
    const metadata: StoredMetricMetadata[] = [];
    const { state } = this.runtime;
    const exemplars = state.exemplarIndex.prepare(
      state.exemplars, state.exemplarCursor, state.maxExemplars, prepared,
    );
    for (const entry of prepared) {
      for (const sample of entry.accepted.samples) {
        samples.push(sample);
      }
      for (const key of entry.accepted.fingerprints) {
        fingerprints.push(key);
      }
      for (const item of entry.metadata) {
        metadata.push(item);
      }
    }
    await this.persistAcceptedAppend(
      { samples, fingerprints },
      exemplars,
      metadata,
    );
    for (const entry of prepared) {
      const exemplarCount = this.runtime.state.maxExemplars === 0
        ? 0 : entry.exemplars.length;
      const complete = (): void => {
        entry.request.resolve(exemplarCount);
      };
      if (this.runtime.state.appendListeners.size === 0) {
        complete();
        continue;
      }
      // Release the write queue so listeners can append to this database.
      void this.notifyAppendListeners(
        entry.accepted.samples,
        entry.exemplars,
        entry.metadata,
      ).then(complete, (error: unknown) => {
        log('warn', `TSDB append listener failed: ${
          error instanceof Error ? error.message : String(error)
        }`);
        complete();
      });
    }
  }

  async validateAppendInputs(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    metadata: readonly MetricMetadata[],
    metadataSource: MetricMetadataSource,
  ): Promise<
    Readonly<{
      samples: { sample: Sample; bestEffort: boolean }[];
      exemplars: Exemplar[];
      metadata: StoredMetricMetadata[];
    }>
  > {
    const validatedSamples = await this.validateAppendSamples(
      samples,
      metadataSource,
    );
    const validatedExemplars = await this.validateAppendExemplars(exemplars);
    const validatedMetadata = await this.validateAppendMetadata(
      metadata,
      metadataSource,
    );
    return {
      samples: validatedSamples,
      exemplars: validatedExemplars,
      metadata: validatedMetadata,
    };
  }

  private async excludePersistedSamples(
    samples: { sample: Sample; bestEffort: boolean }[],
  ): Promise<{ sample: Sample; bestEffort: boolean }[]> {
    const { blocks } = this.runtime.state;
    if (blocks.length === 0 || samples.length === 0) {return samples;}
    let minTime = Number.MAX_SAFE_INTEGER;
    let maxTime = Number.MIN_SAFE_INTEGER;
    for (const block of blocks) {
      minTime = Math.min(minTime, block.meta.minTime);
      maxTime = Math.max(maxTime, block.meta.maxTime);
    }
    const store = new HeadSampleStore();
    for (const { sample } of samples) {
      if (sample.timestamp >= minTime && sample.timestamp < maxTime) {
        store.append(sample);
      }
    }
    if (store.length === 0) {return samples;}
    const persisted = await this.runtime.headRead.findPersistedHeadSamples(
      headSampleStoreIndexes(store.length), store,
    );
    return samples.filter(({ sample, bestEffort }) => {
      const previous = persisted.get(compactionSampleKey(sample,
        store))?.sample;
      if (!previous) {return true;}
      if (!bestEffort && !samplesEqual(previous, sample)) {
        throw new DuplicateSampleError(sample);
      }
      return false;
    });
  }

  async validateAppendSamples(
    samples: readonly Sample[],
    metadataSource: MetricMetadataSource,
  ): Promise<{ sample: Sample; bestEffort: boolean }[]> {
    const validated: { sample: Sample; bestEffort: boolean }[] = [];
    const latest = latestAllowedTimestamp(this.runtime.state.maxFutureTimeMs);
    let droppedFuture = 0;
    for (let index = 0; index < samples.length; index += 1) {
      if (index > 0 && index % 1_024 === 0) {
        await yieldToEventLoop();
      }
      const input = samples[index]!;
      if (input.timestamp > latest) {
        if (metadataSource !== 'scrape') {
          throw new FutureSampleError(input, latest);
        }
        droppedFuture += 1;
        continue;
      }
      // Like the Prometheus head appender, never store empty-valued labels.
      const labels = withoutEmptyLabels(input.labels);
      const storedSample = createStoredSample(
        labels === input.labels ? input : { ...input, labels },
      );
      const sample = this.storageSample(storedSample);
      if (
        this.runtime.state.enableCreatedTimestampZeroIngestion &&
        sample.startTimestamp !== undefined &&
        sample.startTimestamp !== 0 &&
        sample.startTimestamp < sample.timestamp &&
        !sample.stale
      ) {
        validated.push({
          sample: zeroSampleAtStart(
            sample,
            sample.startTimestamp,
            this.runtime.state.storeStartTimestamps,
          ),
          bestEffort: true,
        });
      }
      validated.push({
        sample: this.runtime.state.storeStartTimestamps
          ? sample
          : withoutStartTimestamp(sample),
        bestEffort: metadataSource === 'scrape',
      });
    }
    if (droppedFuture > 0) {
      log('warn', `Dropped ${droppedFuture} scraped samples ` +
        'with timestamps too far in the future');
    }
    return validated;
  }

  storageSample(sample: Sample): Sample {
    if (
      !isNativeHistogramSample(sample) ||
      sample.histogram.schema === CUSTOM_BUCKET_SCHEMA ||
      sample.histogram.schema <= MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA
    ) {
      return sample;
    }
    return createNativeHistogramSample({
      ...sample,
      histogram: reduceNativeHistogramResolution(
        sample.histogram,
        MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA,
      ),
    });
  }

  async validateAppendExemplars(
    exemplars: readonly Exemplar[],
  ): Promise<Exemplar[]> {
    const result: Exemplar[] = [];
    for (let index = 0; index < exemplars.length; index += 1) {
      if (index > 0 && index % 1_024 === 0) {
        await yieldToEventLoop();
      }
      result.push(createExemplar(exemplars[index]!));
    }
    return result;
  }

  async validateAppendMetadata(
    metadata: readonly MetricMetadata[],
    metadataSource: MetricMetadataSource,
  ): Promise<StoredMetricMetadata[]> {
    const result: StoredMetricMetadata[] = [];
    for (let index = 0; index < metadata.length; index += 1) {
      if (index > 0 && index % 1_024 === 0) {
        await yieldToEventLoop();
      }
      result.push(
        createStoredMetricMetadata({
          metadata: createMetricMetadata(metadata[index]!),
          source: metadataSource,
        }),
      );
    }
    return result;
  }

  async filterAcceptedExemplars(
    exemplars: readonly Exemplar[],
  ): Promise<Exemplar[]> {
    const accepted: Exemplar[] = [];
    for (let index = 0; index < exemplars.length; index += 1) {
      const exemplar = exemplars[index]!;
      if (!this.runtime.storageState.isDeletedExemplar(exemplar)) {
        accepted.push(exemplar);
      }
      if ((index + 1) % 1_024 === 0) {
        await yieldToEventLoop();
      }
    }
    return accepted;
  }

  async filterNewMetadata(
    metadata: readonly StoredMetricMetadata[],
  ): Promise<StoredMetricMetadata[]> {
    const seen = new Set<string>();
    const result: StoredMetricMetadata[] = [];
    for (let index = 0; index < metadata.length; index += 1) {
      const entry = metadata[index]!;
      const key = this.runtime.headRead.metricMetadataKey(entry);
      if (!this.runtime.headRead.hasMetricMetadata(entry) && !seen.has(key)) {
        seen.add(key);
        result.push(entry);
      }
      if ((index + 1) % 1_024 === 0) {
        await yieldToEventLoop();
      }
    }
    return result;
  }

  async persistAcceptedAppend(
    accepted: Readonly<{ samples: Sample[]; fingerprints: string[] }>,
    exemplars: readonly Exemplar[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<number> {
    const acceptedSamples = accepted.samples;
    const timestampUpdate =
      await this.runtime.storageState.prepareLatestTimestampObservation(
        acceptedSamples,
      );
    await this.runtime.state.wal.append(acceptedSamples, exemplars, metadata);
    this.runtime.state.latestTimestamp = timestampUpdate.latestTimestamp;
    this.runtime.state.earliestTimestamp = timestampUpdate.earliestTimestamp;
    this.runtime.state.nextCompactionBoundary =
      timestampUpdate.nextCompactionBoundary;
    this.runtime.state.maintenanceNeeded = timestampUpdate.maintenanceNeeded;
    for (let index = 0; index < acceptedSamples.length; index += 1) {
      this.runtime.headInsert.insert(
        acceptedSamples[index]!,
        undefined,
        undefined,
        accepted.fingerprints[index]!,
        true,
      );
    }
    if (acceptedSamples.length > 0) {
      this.runtime.stats.invalidateTsdbStatus();
    }
    if (this.runtime.headRead.addExemplars(exemplars)) {
      this.runtime.state.exemplarCheckpointNeeded = true;
    }
    this.runtime.headRead.storeMetricMetadata(metadata);
    return this.runtime.state.maxExemplars === 0 ? 0 : exemplars.length;
  }

  async notifyAppendListeners(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<void> {
    if (this.runtime.state.appendListeners.size === 0) {
      return;
    }
    const event: DatabaseAppendEvent = Object.freeze({
      samples: Object.freeze([...samples]),
      exemplars: Object.freeze([...exemplars]),
      metadata: Object.freeze(metadata.map((entry) => entry.metadata)),
    });
    const notifications = [...this.runtime.state.appendListeners].map(
      (listener) => {
        const result = runAppendListener(
          this.runtime.state, () => listener(event),
        );
        const settled = result.then(() => undefined, () => undefined);
        this.runtime.state.appendNotifications.add(settled);
        void settled.then(() => {
          this.runtime.state.appendNotifications.delete(settled);
        });
        return result;
      },
    );
    await Promise.all(notifications);
  }

  onAppend(listener: DatabaseAppendListener): () => void {
    if (this.runtime.state.closed) {
      throw new Error('TSDB is closed');
    }
    this.runtime.state.appendListeners.add(listener);
    return () => this.runtime.state.appendListeners.delete(listener);
  }

  metricMetadata(options: MetricMetadataQuery = {}): readonly MetricMetadata[] {
    const limit = options.limit ?? 0;
    const limitPerMetric = options.limitPerMetric ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError(
        'Metadata limit must be a non-negative safe integer',
      );
    }
    if (!Number.isSafeInteger(limitPerMetric) || limitPerMetric < 0) {
      throw new RangeError(
        'Per-metric metadata limit must be a non-negative safe integer',
      );
    }
    const names =
      options.metricNames === undefined
        ? undefined
        : new Set(options.metricNames);
    const source = options.source ?? 'all';
    const families = [...this.runtime.state.metadata]
      .filter(([name]) => !names || names.has(name))
      .map(
        ([name, entries]) =>
          [
            name,
            [...entries.values()]
              .filter((entry) => source === 'all' || entry.source === source)
              .map((entry) => entry.metadata)
              .sort(
                (left, right) =>
                  compareUtf8Strings(left.type, right.type) ||
                  compareUtf8Strings(left.help, right.help) ||
                  compareUtf8Strings(left.unit, right.unit),
              ),
          ] as const,
      )
      .filter(([, entries]) => entries.length > 0)
      .sort(([left], [right]) => compareUtf8Strings(left, right));
    const selectedFamilies = limit === 0 ? families : families.slice(0, limit);
    const result = selectedFamilies.flatMap(([, entries]) =>
      limitPerMetric === 0 ? entries : entries.slice(0, limitPerMetric),
    );
    return Object.freeze(result);
  }

  async metricMetadataAsync(
    options: MetricMetadataQuery = {},
    signal?: AbortSignal,
  ): Promise<readonly MetricMetadata[]> {
    const limit = options.limit ?? 0;
    const limitPerMetric = options.limitPerMetric ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError(
        'Metadata limit must be a non-negative safe integer',
      );
    }
    if (!Number.isSafeInteger(limitPerMetric) || limitPerMetric < 0) {
      throw new RangeError(
        'Per-metric metadata limit must be a non-negative safe integer',
      );
    }
    const names =
      options.metricNames === undefined
        ? undefined
        : new Set(options.metricNames);
    const source = options.source ?? 'all';
    const checkCancelled = (): void => {
      if (signal?.aborted) {
        throw (
          signal.reason ??
          new DOMException('Metric metadata query was cancelled', 'AbortError')
        );
      }
    };
    checkCancelled();

    const metadataSnapshot: Array<
      readonly [string, readonly StoredMetricMetadata[]]
    > = [];
    for (const [name, entries] of this.runtime.state.metadata) {
      if (names && !names.has(name)) {
        continue;
      }
      metadataSnapshot.push([name, [...entries.values()]]);
    }
    checkCancelled();

    const families: Array<[string, MetricMetadata[]]> = [];
    let processed = 0;
    for (const [name, entries] of metadataSnapshot) {
      const variants: MetricMetadata[] = [];
      for (const entry of entries) {
        if (source === 'all' || entry.source === source) {
          variants.push(entry.metadata);
        }
        processed += 1;
        if (processed % 1_024 === 0) {
          checkCancelled();
          await yieldToEventLoop();
          checkCancelled();
        }
      }
      if (variants.length > 0) {
        await sortCooperatively(
          variants,
          (left, right) =>
            compareUtf8Strings(left.type, right.type) ||
            compareUtf8Strings(left.help, right.help) ||
            compareUtf8Strings(left.unit, right.unit),
          checkCancelled,
        );
        families.push([name, variants]);
      }
      processed += 1;
      if (processed % 1_024 === 0) {
        checkCancelled();
        await yieldToEventLoop();
        checkCancelled();
      }
    }
    await sortCooperatively(
      families,
      ([left], [right]) => compareUtf8Strings(left, right),
      checkCancelled,
    );
    const selectedFamilies = limit === 0 ? families : families.slice(0, limit);
    const result: MetricMetadata[] = [];
    for (const [, entries] of selectedFamilies) {
      const selectedEntries =
        limitPerMetric === 0 ? entries : entries.slice(0, limitPerMetric);
      for (const entry of selectedEntries) {
        result.push(entry);
        processed += 1;
        if (processed % 1_024 === 0) {
          checkCancelled();
          await yieldToEventLoop();
          checkCancelled();
        }
      }
    }
    checkCancelled();
    return Object.freeze(result);
  }

  async remoteWriteReplayData(): Promise<DatabaseAppendEvent> {
    return this.withRemoteWriteReplay((data) => data);
  }

  async withRemoteWriteReplay<T>(
    operation: (data: DatabaseAppendEvent) => T,
  ): Promise<Awaited<T>> {
    const appendGate = this.runtime.storageState.holdAppendQueue();
    try {
      await appendGate.preceding;
      const replay = this.runtime.state.agentMode
        ? await this.runtime.state.wal.read()
        : undefined;
      const samples = replay?.samples
        ? [...replay.samples]
        : await this.runtime.headState.snapshotWalSamples(
            this.runtime.state.walSamples,
            this.runtime.state.walSamples.length,
            (sample) => !this.runtime.storageState.isDeleted(sample),
          );
      const data = Object.freeze({
        samples: Object.freeze(samples),
        exemplars: Object.freeze([
          ...(replay?.exemplars ?? this.runtime.headRead.exemplarValues()),
        ]),
        metadata: this.metricMetadata(),
      });
      return await operation(data);
    } finally {
      appendGate.release();
    }
  }
}
