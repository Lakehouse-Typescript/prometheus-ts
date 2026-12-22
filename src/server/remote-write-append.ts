import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Exemplar } from '../model/exemplar.js';
import { labelsFingerprint } from '../model/labels.js';
import type { MetricMetadata } from '../model/metadata.js';
import { isNativeHistogramSample, type Sample } from '../model/sample.js';
import {
  DuplicateSampleError,
  FutureSampleError,
  OutOfOrderSampleError,
  type TimeSeriesDatabase,
} from '../tsdb/database.js';

type WriteResult = Readonly<{
  floats: number;
  histograms: number;
  exemplars: number;
  error?: Error;
}>;

function isSampleError(error: unknown): error is Error {
  return error instanceof DuplicateSampleError
    || error instanceof FutureSampleError
    || error instanceof OutOfOrderSampleError;
}

async function appendIndividualExemplars(
  database: TimeSeriesDatabase, exemplars: readonly Exemplar[],
): Promise<number> {
  let written = 0;
  for (const exemplar of exemplars) {
    try {
      written += await database.appendWithData([], [exemplar]);
    } catch (error) {
      if (!isSampleError(error)) {throw error;}
    }
  }
  return written;
}

export async function appendRemoteWrite(
  database: TimeSeriesDatabase,
  samples: readonly Sample[],
  exemplars: readonly Exemplar[],
  metadata: readonly MetricMetadata[],
): Promise<WriteResult> {
  let floats = 0;
  let histograms = 0;
  const count = (entries: readonly Sample[]): void => {
    for (const sample of entries) {
      if (isNativeHistogramSample(sample)) {histograms += 1;}
      else {floats += 1;}
    }
  };
  try {
    const written = await database.appendWithData(samples, exemplars, metadata);
    count(samples);
    return { floats, histograms, exemplars: written };
  } catch (error) {
    if (!isSampleError(error)) {throw error;}
  }

  const groups = new Map<string, {
    samples: Sample[]; exemplars: Exemplar[];
  }>();
  const group = (key: string) => {
    let value = groups.get(key);
    if (!value) {
      value = { samples: [], exemplars: [] };
      groups.set(key, value);
    }
    return value;
  };
  for (const sample of samples) {
    group(labelsFingerprint(sample.labels)).samples.push(sample);
  }
  for (const exemplar of exemplars) {
    group(labelsFingerprint(exemplar.seriesLabels)).exemplars.push(exemplar);
  }
  await database.appendWithData([], [], metadata);
  let writtenExemplars = 0;
  let firstError: Error | undefined;
  const appendSamples = async (batch: readonly Sample[]): Promise<void> => {
    if (batch.length === 0) {return;}
    try {
      await database.appendWithData(batch);
      count(batch);
    } catch (error) {
      if (!isSampleError(error)) {throw error;}
      if (batch.length === 1) {firstError ??= error; return;}
      const middle = Math.floor(batch.length / 2);
      await appendSamples(batch.slice(0, middle));
      await appendSamples(batch.slice(middle));
    }
  };
  let processed = 0;
  for (const entry of groups.values()) {
    try {
      writtenExemplars += await database.appendWithData(
        entry.samples, entry.exemplars,
      );
      count(entry.samples);
    } catch (error) {
      if (!isSampleError(error)) {throw error;}
      firstError ??= error;
      await appendSamples(entry.samples);
      writtenExemplars += await appendIndividualExemplars(
        database, entry.exemplars,
      );
    }
    if (++processed % 1_024 === 0) {await yieldToEventLoop();}
  }
  return {
    floats, histograms, exemplars: writtenExemplars,
    ...(firstError === undefined ? {} : { error: firstError }),
  };
}
