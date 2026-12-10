import { CUSTOM_BUCKET_SCHEMA } from '../model/histogram.js';
import { compareLabelSets, labelsFingerprint, type Label } from '../model/labels.js';
import { createSample, isNativeHistogramSample, sampleReadUnits, type FloatSample, type Sample, type TimeSeries } from '../model/sample.js';
import type { QueryCostEstimate, QueryExecutionContext, Queryable, QuerySelectorRange } from './interfaces.js';
import { sortByTimestamp, sortCooperatively } from '../util/sort.js';
import { checkpointCooperatively, projectedSamples, projectedSamplesCooperatively, type ClassicHistogramSelector } from './native-histograms-as-classic-projection.js';

export function staleSample(labels: readonly Label[], source: Sample): FloatSample {
  return createSample({
    labels,
    timestamp: source.timestamp,
    ...(source.startTimestamp === undefined ? {} : { startTimestamp: source.startTimestamp }),
    value: Number.NaN,
    stale: true,
  });
}

type SeriesAccumulator = {
  labels: readonly Label[];
  samplesByTimestamp: Map<number, Readonly<{ sample: Sample; priority: number }>>;
};

function samplePriority(sample: Sample, origin: 'classic' | 'converted'): number {
  return (sample.stale ? 2 : 0) + (origin === 'classic' ? 0 : 1);
}

export function mergeTimeSeries(
  classic: readonly TimeSeries[],
  converted: readonly TimeSeries[],
  context?: QueryExecutionContext,
): readonly TimeSeries[] {
  const seriesByLabels = new Map<string, SeriesAccumulator>();
  const add = (series: TimeSeries, origin: 'classic' | 'converted'): void => {
    context?.checkTimeout();
    const key = labelsFingerprint(series.labels);
    let target = seriesByLabels.get(key);
    if (!target) {
      target = { labels: series.labels, samplesByTimestamp: new Map() };
      seriesByLabels.set(key, target);
    }
    for (const sample of series.samples) {
      context?.checkTimeout();
      const previous = target.samplesByTimestamp.get(sample.timestamp);
      const priority = samplePriority(sample, origin);
      if (!previous || priority < previous.priority) {
        target.samplesByTimestamp.set(sample.timestamp, { sample, priority });
      }
    }
  };

  for (const series of classic) {add(series, 'classic');}
  for (const series of converted) {add(series, 'converted');}
  return Object.freeze([...seriesByLabels.values()]
    .map(({ labels, samplesByTimestamp }) => ({
      labels,
      samples: Object.freeze([...samplesByTimestamp.values()]
        .map(({ sample }) => sample)
        .sort((left, right) => left.timestamp - right.timestamp)),
    }))
    .filter((series) => series.samples.length > 0)
    .sort((left, right) => compareLabelSets(left.labels, right.labels)));
}

export function mergeInstantSamples(
  classic: readonly Sample[],
  converted: readonly Sample[],
  context?: QueryExecutionContext,
): readonly Sample[] {
  const samplesByLabels = new Map<string, Readonly<{ sample: Sample; priority: number }>>();
  const add = (sample: Sample, origin: 'classic' | 'converted'): void => {
    context?.checkTimeout();
    const key = labelsFingerprint(sample.labels);
    const previous = samplesByLabels.get(key);
    const priority = samplePriority(sample, origin);
    if (!previous || sample.timestamp > previous.sample.timestamp
      || (sample.timestamp === previous.sample.timestamp && priority < previous.priority)) {
      samplesByLabels.set(key, { sample, priority });
    }
  };
  for (const sample of classic) {add(sample, 'classic');}
  for (const sample of converted) {add(sample, 'converted');}
  return Object.freeze([...samplesByLabels.values()]
    .map(({ sample }) => sample)
    .sort((left, right) => compareLabelSets(left.labels, right.labels)));
}

export function withoutReadCallbacks(context: QueryExecutionContext | undefined): QueryExecutionContext | undefined {
  if (!context) {return undefined;}
  return {
    checkTimeout: context.checkTimeout,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  };
}

export function recordRead(context: QueryExecutionContext | undefined, series: readonly TimeSeries[]): void {
  for (const item of series) {
    context?.checkTimeout();
    context?.onSeriesRead?.(item.labels);
    for (const sample of item.samples) {
      context?.checkTimeout();
      context?.onSampleRead?.(sample);
    }
  }
}

export function estimateSelectedRanges(
  storage: Queryable,
  selectors: readonly QuerySelectorRange[],
  context: QueryExecutionContext,
): QueryCostEstimate {
  let seriesTouched = 0;
  let samplesRead = 0;
  for (const selector of selectors) {
    context.checkTimeout();
    const series = storage.selectRange(selector.matchers, { start: selector.start, end: selector.end }, context);
    seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + series.length);
    const evaluations = selector.estimatedEvaluations ?? 1;
    if (selector.instantSamplesPerEvaluation !== undefined) {
      for (const item of series) {
        context.checkTimeout();
        const sample = item.samples.at(-1);
        if (sample) {
          samplesRead = Math.min(
            Number.MAX_SAFE_INTEGER,
            samplesRead + sampleReadUnits(sample) * evaluations * selector.instantSamplesPerEvaluation,
          );
        }
      }
      continue;
    }
    let selectorSamplesRead = 0;
    for (const item of series) {
      context.checkTimeout();
      for (const sample of item.samples) {selectorSamplesRead += sampleReadUnits(sample);}
    }
    const coverageMs = Math.max(1, selector.end - selector.start + 1);
    const sampleWindowMs = selector.sampleWindowMs ?? coverageMs;
    const evaluationScale = evaluations * Math.min(1, sampleWindowMs / coverageMs);
    samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + Math.round(selectorSamplesRead * evaluationScale));
  }
  context.checkTimeout(true);
  return Object.freeze({ seriesTouched, samplesRead });
}

export async function estimateSelectedRangesCooperatively(
  storage: Queryable,
  selectors: readonly QuerySelectorRange[],
  context: QueryExecutionContext,
): Promise<QueryCostEstimate> {
  if (!storage.iterateRawRange) {return estimateSelectedRanges(storage, selectors, context);}

  let seriesTouched = 0;
  let samplesRead = 0;
  let processed = 0;
  for (const selector of selectors) {
    context.checkTimeout();
    const range = { start: selector.start, end: selector.end };
    const evaluations = selector.estimatedEvaluations ?? 1;
    if (selector.instantSamplesPerEvaluation !== undefined) {
      for await (const series of storage.iterateRawRange(selector.matchers, range, context)) {
        context.checkTimeout();
        seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + 1);
        const sample = series.samples.at(-1);
        if (sample) {
          samplesRead = Math.min(
            Number.MAX_SAFE_INTEGER,
            samplesRead + sampleReadUnits(sample) * evaluations * selector.instantSamplesPerEvaluation,
          );
        }
        processed += 1;
        await checkpointCooperatively(context, processed);
      }
      continue;
    }

    let selectorSamplesRead = 0;
    for await (const series of storage.iterateRawRange(selector.matchers, range, context)) {
      context.checkTimeout();
      seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + 1);
      for (const sample of series.samples) {
        selectorSamplesRead += sampleReadUnits(sample);
        processed += 1;
        await checkpointCooperatively(context, processed);
      }
      processed += 1;
      await checkpointCooperatively(context, processed);
    }
    const coverageMs = Math.max(1, selector.end - selector.start + 1);
    const sampleWindowMs = selector.sampleWindowMs ?? coverageMs;
    const evaluationScale = evaluations * Math.min(1, sampleWindowMs / coverageMs);
    samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + Math.round(selectorSamplesRead * evaluationScale));
  }
  context.checkTimeout(true);
  return Object.freeze({ seriesTouched, samplesRead });
}

export function convertedSeries(
  source: TimeSeries,
  selector: ClassicHistogramSelector,
  context?: QueryExecutionContext,
): readonly TimeSeries[] {
  const output = new Map<string, { labels: readonly Label[]; samples: FloatSample[] }>();
  let previousBucketLabels = new Map<string, readonly Label[]>();
  const add = (sample: FloatSample): void => {
    context?.checkTimeout();
    const key = labelsFingerprint(sample.labels);
    const item = output.get(key) ?? { labels: sample.labels, samples: [] };
    item.samples.push(sample);
    output.set(key, item);
  };

  for (const sample of [...source.samples].sort((left, right) => left.timestamp - right.timestamp)) {
    context?.checkTimeout();
    if (isNativeHistogramSample(sample) && sample.histogram.schema === CUSTOM_BUCKET_SCHEMA) {
      const projected = projectedSamples(sample, selector, () => context?.checkTimeout());
      const currentBucketLabels = new Map(projected.map((item) => [labelsFingerprint(item.labels), item.labels]));
      if (sample.stale) {
        const staleLabels = new Map([...previousBucketLabels, ...currentBucketLabels]);
        for (const labels of staleLabels.values()) {add(staleSample(labels, sample));}
        previousBucketLabels = new Map();
        continue;
      }
      for (const [key, labels] of previousBucketLabels) {
        if (!currentBucketLabels.has(key)) {add(staleSample(labels, sample));}
      }
      for (const item of projected) {add(item);}
      previousBucketLabels = currentBucketLabels;
      continue;
    }

    for (const labels of previousBucketLabels.values()) {add(staleSample(labels, sample));}
    previousBucketLabels = new Map();
  }

  return Object.freeze([...output.values()].map(({ labels, samples }) => ({
    labels,
    samples: Object.freeze(samples),
  })));
}

export async function convertedSeriesCooperatively(
  source: TimeSeries,
  selector: ClassicHistogramSelector,
  context?: QueryExecutionContext,
): Promise<readonly TimeSeries[]> {
  const output = new Map<string, { labels: readonly Label[]; samples: FloatSample[] }>();
  let previousBucketLabels = new Map<string, readonly Label[]>();
  let processed = 0;
  const add = async (sample: FloatSample): Promise<void> => {
    context?.checkTimeout();
    const key = labelsFingerprint(sample.labels);
    const item = output.get(key) ?? { labels: sample.labels, samples: [] };
    item.samples.push(sample);
    output.set(key, item);
    processed += 1;
    await checkpointCooperatively(context, processed);
  };

  const sourceSamples = [...source.samples];
  await sortByTimestamp(sourceSamples, context?.checkTimeout);
  for (const sample of sourceSamples) {
    context?.checkTimeout();
    if (isNativeHistogramSample(sample) && sample.histogram.schema === CUSTOM_BUCKET_SCHEMA) {
      const projected: FloatSample[] = [];
      const currentBucketLabels = new Map<string, readonly Label[]>();
      for await (const item of projectedSamplesCooperatively(sample, selector, context)) {
        projected.push(item);
        currentBucketLabels.set(labelsFingerprint(item.labels), item.labels);
        processed += 1;
        await checkpointCooperatively(context, processed);
      }
      if (sample.stale) {
        const staleLabels = new Map([...previousBucketLabels, ...currentBucketLabels]);
        for (const labels of staleLabels.values()) {await add(staleSample(labels, sample));}
        previousBucketLabels = new Map();
        continue;
      }
      for (const [key, labels] of previousBucketLabels) {
        if (!currentBucketLabels.has(key)) {await add(staleSample(labels, sample));}
      }
      for (const item of projected) {await add(item);}
      previousBucketLabels = currentBucketLabels;
      continue;
    }

    for (const labels of previousBucketLabels.values()) {await add(staleSample(labels, sample));}
    previousBucketLabels = new Map();
    processed += 1;
    await checkpointCooperatively(context, processed);
  }

  const result: TimeSeries[] = [];
  for (const { labels, samples } of output.values()) {
    result.push({ labels, samples: Object.freeze(samples) });
    processed += samples.length;
    await checkpointCooperatively(context, processed);
  }
  return Object.freeze(result);
}

export async function mergeTimeSeriesCooperatively(
  classic: readonly TimeSeries[],
  converted: readonly TimeSeries[],
  context?: QueryExecutionContext,
): Promise<readonly TimeSeries[]> {
  const seriesByLabels = new Map<string, SeriesAccumulator>();
  let processed = 0;
  const add = async (series: TimeSeries, origin: 'classic' | 'converted'): Promise<void> => {
    context?.checkTimeout();
    const key = labelsFingerprint(series.labels);
    let target = seriesByLabels.get(key);
    if (!target) {
      target = { labels: series.labels, samplesByTimestamp: new Map() };
      seriesByLabels.set(key, target);
    }
    for (const sample of series.samples) {
      context?.checkTimeout();
      const previous = target.samplesByTimestamp.get(sample.timestamp);
      const priority = samplePriority(sample, origin);
      if (!previous || priority < previous.priority) {
        target.samplesByTimestamp.set(sample.timestamp, { sample, priority });
      }
      processed += 1;
      await checkpointCooperatively(context, processed);
    }
  };

  for (const series of classic) {await add(series, 'classic');}
  for (const series of converted) {await add(series, 'converted');}

  const result: TimeSeries[] = [];
  for (const { labels, samplesByTimestamp } of seriesByLabels.values()) {
    const samples: Sample[] = [];
    for (const { sample } of samplesByTimestamp.values()) {
      samples.push(sample);
      processed += 1;
      await checkpointCooperatively(context, processed);
    }
    await sortByTimestamp(samples, context?.checkTimeout);
    if (samples.length > 0) {result.push({ labels, samples: Object.freeze(samples) });}
  }
  await sortCooperatively(result, (left, right) => compareLabelSets(left.labels, right.labels), context?.checkTimeout);
  return Object.freeze(result);
}

export async function mergeInstantSamplesCooperatively(
  classic: readonly Sample[],
  converted: readonly Sample[],
  context?: QueryExecutionContext,
): Promise<readonly Sample[]> {
  const samplesByLabels = new Map<string, Readonly<{ sample: Sample; priority: number }>>();
  let processed = 0;
  for (const [samples, origin] of [[classic, 'classic'], [converted, 'converted']] as const) {
    for (const sample of samples) {
      context?.checkTimeout();
      const key = labelsFingerprint(sample.labels);
      const previous = samplesByLabels.get(key);
      const priority = samplePriority(sample, origin);
      if (!previous || sample.timestamp > previous.sample.timestamp
        || (sample.timestamp === previous.sample.timestamp && priority < previous.priority)) {
        samplesByLabels.set(key, { sample, priority });
      }
      processed += 1;
      await checkpointCooperatively(context, processed);
    }
  }
  const result: Sample[] = [];
  for (const { sample } of samplesByLabels.values()) {
    result.push(sample);
    processed += 1;
    await checkpointCooperatively(context, processed);
  }
  await sortCooperatively(result, (left, right) => compareLabelSets(left.labels, right.labels), context?.checkTimeout);
  return Object.freeze(result);
}

export function withReadCallbacks(context: QueryExecutionContext | undefined, samples: readonly Sample[]): void {
  for (const sample of samples) {
    context?.checkTimeout();
    context?.onSeriesRead?.(sample.labels);
    context?.onSampleRead?.(sample);
  }
}

