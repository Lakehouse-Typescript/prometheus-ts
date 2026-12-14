import type { DatabaseAppendContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { createExemplar, type Exemplar } from '../../../model/exemplar.js';
import { CUSTOM_BUCKET_SCHEMA, createNativeHistogramSample, MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA, reduceNativeHistogramResolution } from '../../../model/histogram.js';
import { createMetricMetadata, createStoredMetricMetadata, type MetricMetadata, type MetricMetadataSource, type StoredMetricMetadata } from '../../../model/metadata.js';
import { withoutEmptyLabels } from '../../../model/labels.js';
import { createStoredSample, isNativeHistogramSample, type Sample } from '../../../model/sample.js';
import { sortCooperatively } from '../../../util/sort.js';
import { compareUtf8Strings } from '../../../util/utf8.js';
import { zeroSampleAtStart, withoutStartTimestamp, type DatabaseAppendEvent, type DatabaseAppendListener, type MetricMetadataQuery } from '../options.js';

export class DatabaseAppendService {
  constructor(private readonly runtime: DatabaseAppendContext) {}
append(samples: readonly Sample[]): Promise<void> {
    return this.appendWithExemplars(samples).then(() => undefined);
  }

appendWithExemplars(samples: readonly Sample[], exemplars: readonly Exemplar[] = []): Promise<number> {
    return this.appendWithData(samples, exemplars, []);
  }

appendWithMetadata(
    samples: readonly Sample[],
    metadata: readonly MetricMetadata[],
    metadataSource: MetricMetadataSource = 'scrape',
  ): Promise<void> {
    return this.appendWithData(samples, [], metadata, metadataSource).then(() => undefined);
  }

appendWithData(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[] = [],
    metadata: readonly MetricMetadata[] = [],
    metadataSource: MetricMetadataSource = 'remote_write',
  ): Promise<number> {
    if (this.runtime.state.closed) {return Promise.reject(new Error('TSDB is closed'));}
    if (this.runtime.state.compactionCommitRecoveryRequired) {
      return Promise.reject(new Error('TSDB compaction recovery is required before accepting writes'));
    }
    const sampleInputs = samples.slice();
    const exemplarInputs = exemplars.slice();
    const metadataInputs = metadata.slice();
    const operation = this.runtime.state.appendQueue.then(async () => {
      if (this.runtime.state.compactionCommitRecoveryRequired) {
        throw new Error('TSDB compaction recovery is required before accepting writes');
      }
      const validated = await this.validateAppendInputs(sampleInputs, exemplarInputs, metadataInputs, metadataSource);
      const accepted = await this.runtime.headInsert.validateBatch(validated.samples);
      const acceptedExemplars = await this.filterAcceptedExemplars(validated.exemplars);
      const newMetadata = await this.filterNewMetadata(validated.metadata);
      return this.persistAcceptedAppend(accepted, acceptedExemplars, newMetadata);
    });
    this.runtime.state.appendQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

async validateAppendInputs(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    metadata: readonly MetricMetadata[],
    metadataSource: MetricMetadataSource,
  ): Promise<Readonly<{ samples: { sample: Sample; bestEffort: boolean }[]; exemplars: Exemplar[]; metadata: StoredMetricMetadata[] }>> {
    const validatedSamples = await this.validateAppendSamples(samples, metadataSource);
    const validatedExemplars = await this.validateAppendExemplars(exemplars);
    const validatedMetadata = await this.validateAppendMetadata(metadata, metadataSource);
    return { samples: validatedSamples, exemplars: validatedExemplars, metadata: validatedMetadata };
  }

async validateAppendSamples(
    samples: readonly Sample[],
    metadataSource: MetricMetadataSource,
  ): Promise<{ sample: Sample; bestEffort: boolean }[]> {
    const validated: { sample: Sample; bestEffort: boolean }[] = [];
    for (let index = 0; index < samples.length; index += 1) {
      if (index > 0 && index % 1_024 === 0) {await yieldToEventLoop();}
      const input = samples[index]!;
      // Like the Prometheus head appender, never store empty-valued labels.
      const labels = withoutEmptyLabels(input.labels);
      const storedSample = createStoredSample(labels === input.labels ? input : { ...input, labels });
      const sample = this.storageSample(storedSample);
      if (this.runtime.state.enableCreatedTimestampZeroIngestion
        && sample.startTimestamp !== undefined
        && sample.startTimestamp !== 0
        && sample.startTimestamp < sample.timestamp
        && !sample.stale) {
        validated.push({
          sample: zeroSampleAtStart(sample, sample.startTimestamp, this.runtime.state.storeStartTimestamps),
          bestEffort: true,
        });
      }
      validated.push({
        sample: this.runtime.state.storeStartTimestamps ? sample : withoutStartTimestamp(sample),
        bestEffort: metadataSource === 'scrape',
      });
    }
    return validated;
  }

storageSample(sample: Sample): Sample {
    if (!isNativeHistogramSample(sample)
      || sample.histogram.schema === CUSTOM_BUCKET_SCHEMA
      || sample.histogram.schema <= MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA) {return sample;}
    return createNativeHistogramSample({
      ...sample,
      histogram: reduceNativeHistogramResolution(sample.histogram, MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA),
    });
  }

async validateAppendExemplars(exemplars: readonly Exemplar[]): Promise<Exemplar[]> {
    const result: Exemplar[] = [];
    for (let index = 0; index < exemplars.length; index += 1) {
      if (index > 0 && index % 1_024 === 0) {await yieldToEventLoop();}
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
      if (index > 0 && index % 1_024 === 0) {await yieldToEventLoop();}
      result.push(createStoredMetricMetadata({
        metadata: createMetricMetadata(metadata[index]!),
        source: metadataSource,
      }));
    }
    return result;
  }

async filterAcceptedExemplars(exemplars: readonly Exemplar[]): Promise<Exemplar[]> {
    const accepted: Exemplar[] = [];
    for (let index = 0; index < exemplars.length; index += 1) {
      const exemplar = exemplars[index]!;
      if (!this.runtime.storageState.isDeletedExemplar(exemplar)) {accepted.push(exemplar);}
      if ((index + 1) % 1_024 === 0) {await yieldToEventLoop();}
    }
    return accepted;
  }

async filterNewMetadata(metadata: readonly StoredMetricMetadata[]): Promise<StoredMetricMetadata[]> {
    const seen = new Set<string>();
    const result: StoredMetricMetadata[] = [];
    for (let index = 0; index < metadata.length; index += 1) {
      const entry = metadata[index]!;
      const key = this.runtime.headRead.metricMetadataKey(entry);
      if (!this.runtime.headRead.hasMetricMetadata(entry) && !seen.has(key)) {
        seen.add(key);
        result.push(entry);
      }
      if ((index + 1) % 1_024 === 0) {await yieldToEventLoop();}
    }
    return result;
  }

async persistAcceptedAppend(
    accepted: Readonly<{ samples: Sample[]; fingerprints: string[] }>,
    exemplars: readonly Exemplar[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<number> {
    const acceptedSamples = accepted.samples;
    const timestampUpdate = await this.runtime.storageState.prepareLatestTimestampObservation(acceptedSamples);
    await this.runtime.state.wal.append(acceptedSamples, exemplars, metadata);
    this.runtime.state.latestTimestamp = timestampUpdate.latestTimestamp;
    this.runtime.state.nextCompactionBoundary = timestampUpdate.nextCompactionBoundary;
    this.runtime.state.maintenanceNeeded = timestampUpdate.maintenanceNeeded;
    for (let index = 0; index < acceptedSamples.length; index += 1) {
      this.runtime.headInsert.insert(acceptedSamples[index]!, undefined, undefined, accepted.fingerprints[index]!, true);
    }
    if (acceptedSamples.length > 0) {this.runtime.stats.invalidateTsdbStatus();}
    if (this.runtime.headRead.addExemplars(exemplars)) {this.runtime.state.exemplarCheckpointNeeded = true;}
    this.runtime.headRead.storeMetricMetadata(metadata);
    await this.notifyAppendListeners(acceptedSamples, exemplars, metadata);
    return this.runtime.state.maxExemplars === 0 ? 0 : exemplars.length;
  }

async notifyAppendListeners(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    metadata: readonly StoredMetricMetadata[],
  ): Promise<void> {
    if (this.runtime.state.appendListeners.size === 0) {return;}
    const event: DatabaseAppendEvent = Object.freeze({
      samples: Object.freeze([...samples]),
      exemplars: Object.freeze([...exemplars]),
      metadata: Object.freeze(metadata.map((entry) => entry.metadata)),
    });
    await Promise.all([...this.runtime.state.appendListeners].map((listener) => listener(event)));
  }

onAppend(listener: DatabaseAppendListener): () => void {
    if (this.runtime.state.closed) {throw new Error('TSDB is closed');}
    this.runtime.state.appendListeners.add(listener);
    return () => this.runtime.state.appendListeners.delete(listener);
  }

metricMetadata(options: MetricMetadataQuery = {}): readonly MetricMetadata[] {
    const limit = options.limit ?? 0;
    const limitPerMetric = options.limitPerMetric ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0) {throw new RangeError('Metadata limit must be a non-negative safe integer');}
    if (!Number.isSafeInteger(limitPerMetric) || limitPerMetric < 0) {
      throw new RangeError('Per-metric metadata limit must be a non-negative safe integer');
    }
    const names = options.metricNames === undefined ? undefined : new Set(options.metricNames);
    const source = options.source ?? 'all';
    const families = [...this.runtime.state.metadata]
      .filter(([name]) => !names || names.has(name))
      .map(([name, entries]) => [name, [...entries.values()]
        .filter((entry) => source === 'all' || entry.source === source)
        .map((entry) => entry.metadata)
        .sort((left, right) => compareUtf8Strings(left.type, right.type)
          || compareUtf8Strings(left.help, right.help)
          || compareUtf8Strings(left.unit, right.unit))] as const)
      .filter(([, entries]) => entries.length > 0)
      .sort(([left], [right]) => compareUtf8Strings(left, right));
    const selectedFamilies = limit === 0 ? families : families.slice(0, limit);
    const result = selectedFamilies.flatMap(([, entries]) =>
      limitPerMetric === 0 ? entries : entries.slice(0, limitPerMetric));
    return Object.freeze(result);
  }

async metricMetadataAsync(
    options: MetricMetadataQuery = {},
    signal?: AbortSignal,
  ): Promise<readonly MetricMetadata[]> {
    const limit = options.limit ?? 0;
    const limitPerMetric = options.limitPerMetric ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0) {throw new RangeError('Metadata limit must be a non-negative safe integer');}
    if (!Number.isSafeInteger(limitPerMetric) || limitPerMetric < 0) {
      throw new RangeError('Per-metric metadata limit must be a non-negative safe integer');
    }
    const names = options.metricNames === undefined ? undefined : new Set(options.metricNames);
    const source = options.source ?? 'all';
    const checkCancelled = (): void => {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Metric metadata query was cancelled', 'AbortError');
      }
    };
    checkCancelled();

    const metadataSnapshot: Array<readonly [string, readonly StoredMetricMetadata[]]> = [];
    for (const [name, entries] of this.runtime.state.metadata) {
      if (names && !names.has(name)) {continue;}
      metadataSnapshot.push([name, [...entries.values()]]);
    }
    checkCancelled();

    const families: Array<[string, MetricMetadata[]]> = [];
    let processed = 0;
    for (const [name, entries] of metadataSnapshot) {
      const variants: MetricMetadata[] = [];
      for (const entry of entries) {
        if (source === 'all' || entry.source === source) {variants.push(entry.metadata);}
        processed += 1;
        if (processed % 1_024 === 0) {
          checkCancelled();
          await yieldToEventLoop();
          checkCancelled();
        }
      }
      if (variants.length > 0) {
        await sortCooperatively(variants, (left, right) => compareUtf8Strings(left.type, right.type)
          || compareUtf8Strings(left.help, right.help)
          || compareUtf8Strings(left.unit, right.unit), checkCancelled);
        families.push([name, variants]);
      }
      processed += 1;
      if (processed % 1_024 === 0) {
        checkCancelled();
        await yieldToEventLoop();
        checkCancelled();
      }
    }
      await sortCooperatively(families, ([left], [right]) => compareUtf8Strings(left, right), checkCancelled);
    const selectedFamilies = limit === 0 ? families : families.slice(0, limit);
    const result: MetricMetadata[] = [];
    for (const [, entries] of selectedFamilies) {
      const selectedEntries = limitPerMetric === 0 ? entries : entries.slice(0, limitPerMetric);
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

async withRemoteWriteReplay<T>(operation: (data: DatabaseAppendEvent) => T): Promise<Awaited<T>> {
    const appendGate = this.runtime.storageState.holdAppendQueue();
    try {
      await appendGate.preceding;
      const replay = this.runtime.state.agentMode ? await this.runtime.state.wal.read() : undefined;
      const samples = replay?.samples
        ? [...replay.samples]
        : await this.runtime.headState.snapshotWalSamples(
          this.runtime.state.walSamples,
          this.runtime.state.walSamples.length,
          (sample) => !this.runtime.storageState.isDeleted(sample),
        );
      const data = Object.freeze({
        samples: Object.freeze(samples),
        exemplars: Object.freeze([...(replay?.exemplars ?? this.runtime.headRead.exemplarValues())]),
        metadata: this.metricMetadata(),
      });
      return operation(data) as Awaited<T>;
    } finally {
      appendGate.release();
    }
  }
}
