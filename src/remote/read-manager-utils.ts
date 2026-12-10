import type { RemoteReadConfig } from "../config/index.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { labelsFingerprint, matchesLabels, type Label, type LabelMatcher } from "../model/labels.js";
import { type Sample, type TimeSeries } from "../model/sample.js";
import type { PreparedQueryByteLease, QueryExecutionContext, QuerySelectorRange, TimeRange } from "../storage/interfaces.js";
import { sortByTimestamp, sortCooperatively } from "../util/sort.js";
import { type Response } from "undici";
import { type PreparedRemoteQuery } from './read-manager-types.js';

export function endpointIdentity(config: RemoteReadConfig): string {
  return config.name ?? config.url;
}

export function readBody(
  response: Response,
  byteLimit: number,
  reservePreparedQueryBytes?: (byteLength: number) => () => void,
  createPreparedQueryByteLease?: () => PreparedQueryByteLease,
): Promise<Readonly<{ body: Buffer; release: () => void }>> {
  return (async () => {
    if (!response.body) {return Object.freeze({ body: Buffer.alloc(0), release: () => undefined });}
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    const chunkReleases: (() => void)[] = [];
    let inputLease: PreparedQueryByteLease | undefined;
    let bodyRelease = (): void => undefined;
    let reservedInputUnits = 0;
    let size = 0;
    try {
      inputLease = createPreparedQueryByteLease?.();
      while (true) {
        const { done, value } = await reader.read();
        if (done) {break;}
        if (!value) {continue;}
        size += value.byteLength;
        if (size > byteLimit) {
          throw new RangeError(`Remote read response exceeds ${byteLimit} bytes`);
        }
        const requiredInputUnits = Math.ceil(size / 1_024);
        const additionalInputUnits = requiredInputUnits - reservedInputUnits;
        if (inputLease) {
          inputLease.reserve(value.byteLength);
        } else if (additionalInputUnits > 0 && reservePreparedQueryBytes) {
          chunkReleases.push(reservePreparedQueryBytes(additionalInputUnits * 1_024));
          reservedInputUnits = requiredInputUnits;
        }
        chunks.push(value);
      }
      bodyRelease = reservePreparedQueryBytes?.(size) ?? (() => undefined);
      const body = Buffer.concat(chunks, size);
      if (inputLease) {inputLease.release();}
      for (const release of chunkReleases) {release();}
      chunkReleases.length = 0;
      return Object.freeze({ body, release: bodyRelease });
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      bodyRelease();
      inputLease?.release();
      for (const release of chunkReleases) {release();}
      throw error;
    } finally {
      reader.releaseLock();
    }
  })();
}

export function clipRemoteReadRange(
  config: RemoteReadConfig,
  query: QuerySelectorRange,
  localStartTime: number | undefined,
): QuerySelectorRange | undefined {
  if (config.readRecent || localStartTime === undefined) {return query;}
  if (query.start >= localStartTime || localStartTime === Number.MIN_SAFE_INTEGER) {return undefined;}
  return Object.freeze({ ...query, end: Math.min(query.end, localStartTime) });
}

export function prepareRemoteQueries(
  config: RemoteReadConfig,
  selectors: readonly QuerySelectorRange[],
  externalLabels: Readonly<Record<string, string>>,
  localStartTime: number | undefined,
): readonly PreparedRemoteQuery[] {
  const result: PreparedRemoteQuery[] = [];
  for (const selector of selectors) {
    const eligible = Object.entries(config.requiredMatchers).every(([name, value]) =>
      selector.matchers.some((matcher) => matcher.name === name && matcher.operator === '=' && matcher.value === value));
    if (!eligible) {continue;}
    const range = clipRemoteReadRange(config, selector, localStartTime);
    if (!range) {continue;}
    const matchers: LabelMatcher[] = [...selector.matchers];
    const stripLabelNames = new Set<string>();
    if (config.filterExternalLabels) {
      for (const [name, value] of Object.entries(externalLabels)) {
        if (matchers.some((matcher) => matcher.name === name)) {continue;}
        matchers.push(Object.freeze({ name, operator: '=', value }));
        stripLabelNames.add(name);
      }
    }
    result.push(Object.freeze({
      query: Object.freeze({ start: range.start, end: range.end, matchers: Object.freeze(matchers) }),
      stripLabelNames,
    }));
  }
  return Object.freeze(result);
}

export function seriesKey(labels: readonly Label[]): string {
  return labelsFingerprint(labels);
}

export function mergeSeries(
  preferred: readonly TimeSeries[],
  fallback: readonly TimeSeries[],
  context?: QueryExecutionContext,
): readonly TimeSeries[] {
  const groups = new Map<string, { labels: readonly Label[]; samples: Map<number, Sample> }>();
  const add = (series: readonly TimeSeries[]): void => {
    for (const item of series) {
      context?.checkTimeout();
      const key = seriesKey(item.labels);
      const group = groups.get(key) ?? { labels: item.labels, samples: new Map<number, Sample>() };
      group.labels = item.labels;
      for (const sample of item.samples) {group.samples.set(sample.timestamp, sample);}
      groups.set(key, group);
    }
  };
  add(fallback);
  add(preferred);
  return Object.freeze([...groups.values()].map(({ labels, samples }) => {
    context?.checkTimeout();
    return Object.freeze({
      labels,
      samples: Object.freeze([...samples.values()].sort((left, right) => left.timestamp - right.timestamp)),
    });
  }));
}

export function inRange(sample: Sample, range: TimeRange): boolean {
  return sample.timestamp >= range.start && sample.timestamp <= range.end;
}

export function withoutCostCallbacks(context?: QueryExecutionContext): QueryExecutionContext | undefined {
  if (!context) {return undefined;}
  return {
    checkTimeout: context.checkTimeout,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  };
}

export function selectedRemoteSeries(
  series: readonly TimeSeries[],
  matchers: readonly LabelMatcher[],
  range?: TimeRange,
  context?: QueryExecutionContext,
): readonly TimeSeries[] {
  return series.filter((item) => {
    context?.checkTimeout();
    return matchesLabels(item.labels, matchers);
  }).map((item) => Object.freeze({
    labels: item.labels,
    samples: Object.freeze(item.samples.filter((sample) => {
      context?.checkTimeout();
      return !range || inRange(sample, range);
    })),
  })).filter((item) => item.samples.length > 0);
}

export async function yieldRemoteRead(context: QueryExecutionContext | undefined): Promise<void> {
  context?.checkTimeout();
  await yieldToEventLoop();
  context?.checkTimeout();
}

export async function mergeSeriesCooperatively(
  preferred: AsyncIterable<TimeSeries>,
  fallback: readonly TimeSeries[],
  matchers: readonly LabelMatcher[],
  range: TimeRange,
  context?: QueryExecutionContext,
): Promise<readonly TimeSeries[]> {
  const groups = new Map<string, { labels: readonly Label[]; samples: Map<number, Sample> }>();
  let processedSamples = 0;
  let processedSeries = 0;
  const addSeries = async (item: TimeSeries, preferredSource: boolean): Promise<void> => {
    context?.checkTimeout();
    if (preferredSource || matchesLabels(item.labels, matchers)) {
      const key = seriesKey(item.labels);
      const group = groups.get(key) ?? { labels: item.labels, samples: new Map<number, Sample>() };
      group.labels = item.labels;
      for (const sample of item.samples) {
        if (preferredSource || inRange(sample, range)) {
          group.samples.set(sample.timestamp, sample);
          processedSamples += 1;
          if (processedSamples % 4_096 === 0) {await yieldRemoteRead(context);}
        }
      }
      groups.set(key, group);
    }
    processedSeries += 1;
    if (processedSeries % 512 === 0) {await yieldRemoteRead(context);}
  };
  for (const item of fallback) {
    await addSeries(item, false);
  }
  for await (const item of preferred) {
    await addSeries(item, true);
  }

  const result: TimeSeries[] = [];
  let processed = 0;
  for (const { labels, samples: samplesByTimestamp } of groups.values()) {
    const samples: Sample[] = [];
    for (const sample of samplesByTimestamp.values()) {
      samples.push(sample);
      processed += 1;
      if (processed % 4_096 === 0) {await yieldRemoteRead(context);}
    }
    await sortByTimestamp(samples, context?.checkTimeout);
    if (samples.length > 0) {result.push({ labels, samples: Object.freeze(samples) });}
  }
  await sortCooperatively(result, (left, right) =>
    seriesKey(left.labels).localeCompare(seriesKey(right.labels)), context?.checkTimeout);
  return Object.freeze(result);
}
