import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  compareLabelSets,
  labelsFingerprint,
  withLabels,
  type Label,
  type LabelMatcher,
} from "../model/labels.js";
import type { Exemplar } from "../model/exemplar.js";
import { isNativeHistogramSample, type FloatSample, type Sample, type TimeSeries } from "../model/sample.js";
import type { TimeSeriesDatabase } from "../tsdb/database.js";
import type { QueryExecutionContext, Queryable } from "../storage/interfaces.js";
import { sortCooperatively } from "../util/sort.js";
import {
  MAX_REMOTE_READ_RESPONSE_BYTES,
  createRemoteReadResponseBudget,
  maxRemoteReadLabelsPerSeries,
  type RemoteReadQuery,
  type RemoteReadResponseBudget,
} from './read-types.js';
import { encodeVarint, encodeTag, encodeVarintField, encodeBytesField, encodeStringField, concatBuffersCooperatively, encodeBytesFieldAsync, encodeSnappyLiteralBlock, encodeSnappyLiteralBlockAsync } from './read-wire.js';

export function encodeDoubleField(fieldNumber: number, value: number, stale = false): Buffer {
  const bytes = Buffer.allocUnsafe(8);
  if (stale) {bytes.writeBigUInt64LE(0x7ff0000000000002n);}
  else {bytes.writeDoubleLE(value);}
  return Buffer.concat([encodeTag(fieldNumber, 1), bytes]);
}

export function encodeLabel(label: Label): Buffer {
  return Buffer.concat([encodeStringField(1, label.name), encodeStringField(2, label.value)]);
}

export function encodeSample(sample: FloatSample): Buffer {
  return Buffer.concat([
    encodeDoubleField(1, sample.value, sample.stale === true),
    encodeVarintField(2, sample.timestamp),
  ]);
}

export function encodeExemplar(exemplar: Exemplar): Buffer {
  return Buffer.concat([
    ...exemplar.labels.map((label) => encodeBytesField(1, encodeLabel(label))),
    encodeDoubleField(2, exemplar.value),
    encodeVarintField(3, exemplar.timestamp),
  ]);
}

export function zigZag(value: bigint): bigint {
  return (value << 1n) ^ (value >> 63n);
}

export function encodePackedVarintsField(fieldNumber: number, values: readonly bigint[]): Buffer {
  if (values.length === 0) {return Buffer.alloc(0);}
  return encodeBytesField(fieldNumber, Buffer.concat(values.map(encodeVarint)));
}

export function encodePackedDoublesField(fieldNumber: number, values: readonly number[]): Buffer {
  if (values.length === 0) {return Buffer.alloc(0);}
  const bytes = Buffer.allocUnsafe(values.length * 8);
  values.forEach((value, index) => bytes.writeDoubleLE(value, index * 8));
  return encodeBytesField(fieldNumber, bytes);
}

export function encodeHistogramSpan(span: Readonly<{ offset: number; length: number }>): Buffer {
  return Buffer.concat([
    encodeVarintField(1, zigZag(BigInt(span.offset))),
    encodeVarintField(2, span.length),
  ]);
}

export function encodeHistogramSample(sample: Extract<Sample, { kind: 'histogram' }>): Buffer {
  const histogram = sample.histogram;
  const parts: Buffer[] = [];
  if (histogram.representation === 'integer') {
    parts.push(encodeVarintField(1, histogram.count));
    parts.push(encodeVarintField(6, histogram.zeroCount));
  } else {
    parts.push(encodeDoubleField(2, histogram.count));
    parts.push(encodeDoubleField(7, histogram.zeroCount));
  }
  parts.push(encodeDoubleField(3, histogram.sum, sample.stale === true));
  parts.push(encodeVarintField(4, zigZag(BigInt(histogram.schema))));
  parts.push(encodeDoubleField(5, histogram.zeroThreshold));
  for (const span of histogram.negativeSpans) {parts.push(encodeBytesField(8, encodeHistogramSpan(span)));}
  if (histogram.representation === 'integer') {
    parts.push(encodePackedVarintsField(9, histogram.negativeDeltas.map(zigZag)));
  } else {
    parts.push(encodePackedDoublesField(10, histogram.negativeCounts));
  }
  for (const span of histogram.positiveSpans) {parts.push(encodeBytesField(11, encodeHistogramSpan(span)));}
  if (histogram.representation === 'integer') {
    parts.push(encodePackedVarintsField(12, histogram.positiveDeltas.map(zigZag)));
  } else {
    parts.push(encodePackedDoublesField(13, histogram.positiveCounts));
  }
  const resetHint = { unknown: 0, reset: 1, 'no-reset': 2, gauge: 3 } as const;
  parts.push(encodeVarintField(14, resetHint[histogram.counterResetHint]));
  parts.push(encodeVarintField(15, sample.timestamp));
  parts.push(encodePackedDoublesField(16, histogram.customValues));
  return Buffer.concat(parts);
}

export type SeriesGroup = {
  labels: readonly Label[];
  samples: Sample[];
  exemplars: Exemplar[];
};

export function queryMatchers(
  query: RemoteReadQuery,
  externalLabels: Readonly<Record<string, string>>,
): Readonly<{ matchers: readonly LabelMatcher[] }> {
  const matchers: LabelMatcher[] = [];
  for (const matcher of query.matchers) {
    const externalValue = Object.hasOwn(externalLabels, matcher.name)
      ? externalLabels[matcher.name]
      : undefined;
    if (
      matcher.operator === '='
      && externalValue !== undefined
      && matcher.value === externalValue
    ) {
      matchers.push(Object.freeze({
        name: matcher.name,
        operator: '=',
        value: '',
      }));
    } else {
      matchers.push(matcher);
    }
  }
  return Object.freeze({ matchers: Object.freeze(matchers) });
}

export function querySeries(
  database: TimeSeriesDatabase,
  query: RemoteReadQuery,
  externalLabels: Readonly<Record<string, string>>,
  budget: RemoteReadResponseBudget = createRemoteReadResponseBudget(),
  includeExemplars = true,
): readonly SeriesGroup[] {
  const prepared = queryMatchers(query, externalLabels);
  const range = { start: query.start, end: query.end };
  const externalLabelValues = Object.entries(externalLabels).map(([name, value]) => ({ name, value }));
  const grouped = new Map<string, SeriesGroup>();
  const getGroup = (labels: readonly Label[]): SeriesGroup => {
    const outputLabels = withLabels(labels, externalLabelValues);
    const key = labelsFingerprint(outputLabels);
    let group = grouped.get(key);
    if (!group) {
      if (budget.remainingSeries <= 0) {
        throw new RangeError('Remote read response exceeds its series limit');
      }
      if (outputLabels.length > maxRemoteReadLabelsPerSeries) {
        throw new RangeError('Remote read series exceeds its label limit');
      }
      if (outputLabels.length > budget.remainingLabels) {
        throw new RangeError('Remote read response exceeds its label limit');
      }
      budget.remainingSeries -= 1;
      budget.remainingLabels -= outputLabels.length;
      group = { labels: outputLabels, samples: [], exemplars: [] };
      grouped.set(key, group);
    }
    return group;
  };
  for (const series of database.selectRawRange(prepared.matchers, range)) {
    const samples = series.samples;
    if (samples.length === 0) {continue;}
    const output = getGroup(series.labels).samples;
    for (const sample of samples) {
      if (budget.remainingSamples <= 0) {
        throw new RangeError('Remote read response exceeds its sample limit');
      }
      output.push(sample);
      budget.remainingSamples -= 1;
    }
  }
  if (includeExemplars) {
    for (const exemplar of database.selectExemplars(prepared.matchers, range)) {
      getGroup(exemplar.seriesLabels).exemplars.push(exemplar);
    }
  }
  return Object.freeze([...grouped.values()].sort((left, right) => compareLabelSets(left.labels, right.labels)));
}

export function remoteReadContext(signal?: AbortSignal): QueryExecutionContext {
  const checkTimeout = (): void => {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Remote read request was cancelled', 'AbortError');
    }
  };
  return Object.freeze({
    checkTimeout,
    ...(signal ? { signal } : {}),
  });
}

export async function* iterateRawRange(
  queryable: Queryable,
  matchers: readonly LabelMatcher[],
  range: Readonly<{ start: number; end: number }>,
  context: QueryExecutionContext,
): AsyncGenerator<TimeSeries> {
  if (queryable.iterateRawRange) {
    for await (const series of queryable.iterateRawRange(matchers, range, context)) {
      context.checkTimeout();
      yield series;
    }
    return;
  }
  const series = queryable.selectRawRange?.(matchers, range, context)
    ?? queryable.selectRange(matchers, range, context);
  let processed = 0;
  for (const item of series) {
    context.checkTimeout();
    yield item;
    processed += 1;
    if (processed % 4_096 === 0) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
}

export async function querySeriesAsync(
  database: TimeSeriesDatabase,
  query: RemoteReadQuery,
  externalLabels: Readonly<Record<string, string>>,
  signal?: AbortSignal,
  budget: RemoteReadResponseBudget = createRemoteReadResponseBudget(),
  includeExemplars = true,
): Promise<readonly SeriesGroup[]> {
  const prepared = queryMatchers(query, externalLabels);
  const context = remoteReadContext(signal);
  const range = Object.freeze({ start: query.start, end: query.end });
  const queryable = await database.prepareQuery([{
    start: query.start,
    end: query.end,
    matchers: prepared.matchers,
  }], context);
  context.checkTimeout();
  const externalLabelValues = Object.entries(externalLabels).map(([name, value]) => ({ name, value }));
  const grouped = new Map<string, SeriesGroup>();
  const getGroup = (labels: readonly Label[]): SeriesGroup => {
    const outputLabels = withLabels(labels, externalLabelValues);
    const key = labelsFingerprint(outputLabels);
    let group = grouped.get(key);
    if (!group) {
      if (budget.remainingSeries <= 0) {
        throw new RangeError('Remote read response exceeds its series limit');
      }
      if (outputLabels.length > maxRemoteReadLabelsPerSeries) {
        throw new RangeError('Remote read series exceeds its label limit');
      }
      if (outputLabels.length > budget.remainingLabels) {
        throw new RangeError('Remote read response exceeds its label limit');
      }
      budget.remainingSeries -= 1;
      budget.remainingLabels -= outputLabels.length;
      group = { labels: outputLabels, samples: [], exemplars: [] };
      grouped.set(key, group);
    }
    return group;
  };
  let processedSamples = 0;
  let processedSeries = 0;
  for await (const series of iterateRawRange(queryable, prepared.matchers, range, context)) {
    if (series.samples.length === 0) {continue;}
    const output = getGroup(series.labels).samples;
    for (const sample of series.samples) {
      if (budget.remainingSamples <= 0) {
        throw new RangeError('Remote read response exceeds its sample limit');
      }
      output.push(sample);
      budget.remainingSamples -= 1;
      processedSamples += 1;
      if (processedSamples % 4_096 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
    processedSeries += 1;
    if (processedSeries % 512 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
  if (includeExemplars) {
    const exemplars = await database.selectExemplarsAsync(
      prepared.matchers,
      range,
      context,
    );
    let processedExemplars = 0;
    for (const exemplar of exemplars) {
      getGroup(exemplar.seriesLabels).exemplars.push(exemplar);
      processedExemplars += 1;
      if (processedExemplars % 4_096 === 0) {
        context.checkTimeout();
        await yieldToEventLoop();
        context.checkTimeout();
      }
    }
  }
  const result = [...grouped.values()];
  await sortCooperatively(result, (left, right) => compareLabelSets(left.labels, right.labels), context.checkTimeout);
  context.checkTimeout(true);
  return Object.freeze(result);
}

function remoteReadResponseTooLarge(): RangeError {
  return new RangeError(
    `Remote read response exceeds ${MAX_REMOTE_READ_RESPONSE_BYTES} bytes`,
  );
}

export function encodeReadTimeSeries(
  series: SeriesGroup,
  maximumBytes = MAX_REMOTE_READ_RESPONSE_BYTES,
): Buffer {
  const parts: Buffer[] = [];
  let totalBytes = 0;
  const append = (part: Buffer): void => {
    if (part.length > maximumBytes - totalBytes) {
      throw remoteReadResponseTooLarge();
    }
    parts.push(part);
    totalBytes += part.length;
  };
  for (const label of series.labels) {
    append(encodeBytesField(1, encodeLabel(label)));
  }
  for (const sample of series.samples) {
    if (isNativeHistogramSample(sample)) {
      append(encodeBytesField(4, encodeHistogramSample(sample)));
    } else {
      append(encodeBytesField(2, encodeSample(sample)));
    }
  }
  for (const exemplar of series.exemplars) {
    append(encodeBytesField(3, encodeExemplar(exemplar)));
  }
  return Buffer.concat(parts, totalBytes);
}

export async function encodeReadTimeSeriesAsync(
  series: SeriesGroup,
  context: QueryExecutionContext,
  maximumBytes = MAX_REMOTE_READ_RESPONSE_BYTES,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  let totalBytes = 0;
  const append = (part: Buffer): void => {
    if (part.length > maximumBytes - totalBytes) {
      throw remoteReadResponseTooLarge();
    }
    parts.push(part);
    totalBytes += part.length;
  };
  for (const label of series.labels) {
    append(encodeBytesField(1, encodeLabel(label)));
  }
  let processed = 0;
  for (const sample of series.samples) {
    if (isNativeHistogramSample(sample)) {
      append(encodeBytesField(4, encodeHistogramSample(sample)));
    } else {
      append(encodeBytesField(2, encodeSample(sample)));
    }
    processed += 1;
    if (processed % 4_096 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
  for (const exemplar of series.exemplars) {
    append(encodeBytesField(3, encodeExemplar(exemplar)));
    processed += 1;
    if (processed % 4_096 === 0) {
      context.checkTimeout();
      await yieldToEventLoop();
      context.checkTimeout();
    }
  }
  return concatBuffersCooperatively(parts, context);
}

export function encodeRemoteReadSamplesResponse(
  database: TimeSeriesDatabase,
  queries: readonly RemoteReadQuery[],
  externalLabels: Readonly<Record<string, string>>,
): Buffer {
  const results: Buffer[] = [];
  const budget = createRemoteReadResponseBudget();
  let totalBytes = 0;
  for (const query of queries) {
    const timeSeries: Buffer[] = [];
    let seriesBytes = 0;
    for (const series of querySeries(database, query, externalLabels, budget)) {
      const remainingBytes = MAX_REMOTE_READ_RESPONSE_BYTES
        - totalBytes - seriesBytes;
      const encodedSeries = encodeReadTimeSeries(series, remainingBytes);
      const encodedField = encodeBytesField(1, encodedSeries);
      seriesBytes += encodedField.length;
      if (totalBytes + seriesBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
        throw remoteReadResponseTooLarge();
      }
      timeSeries.push(encodedField);
    }
    const result = encodeBytesField(1, Buffer.concat(timeSeries, seriesBytes));
    results.push(result);
    totalBytes += result.length;
    if (totalBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
      throw remoteReadResponseTooLarge();
    }
  }
  return Buffer.concat(results, totalBytes);
}

export async function encodeRemoteReadSamplesResponseAsync(
  database: TimeSeriesDatabase,
  queries: readonly RemoteReadQuery[],
  externalLabels: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<Buffer> {
  const context = remoteReadContext(signal);
  const results: Buffer[] = [];
  const budget = createRemoteReadResponseBudget();
  let totalBytes = 0;
  for (const query of queries) {
    context.checkTimeout();
    const seriesResults: Buffer[] = [];
    let seriesBytes = 0;
    for (const series of await querySeriesAsync(
      database, query, externalLabels, signal, budget,
    )) {
      const remainingBytes = MAX_REMOTE_READ_RESPONSE_BYTES
        - totalBytes - seriesBytes;
      const encodedSeries = await encodeReadTimeSeriesAsync(
        series, context, remainingBytes,
      );
      const encodedField = await encodeBytesFieldAsync(1, encodedSeries, context);
      seriesResults.push(encodedField);
      seriesBytes += encodedField.length;
      if (totalBytes + seriesBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
        throw remoteReadResponseTooLarge();
      }
    }
    const queryResult = await encodeBytesFieldAsync(
      1,
      await concatBuffersCooperatively(seriesResults, context),
      context,
    );
    totalBytes += queryResult.length;
    if (totalBytes > MAX_REMOTE_READ_RESPONSE_BYTES) {
      throw remoteReadResponseTooLarge();
    }
    results.push(queryResult);
  }
  return concatBuffersCooperatively(results, context);
}

export function encodeRemoteReadSamplesBody(
  database: TimeSeriesDatabase,
  queries: readonly RemoteReadQuery[],
  externalLabels: Readonly<Record<string, string>>,
): Buffer {
  const body = encodeSnappyLiteralBlock(
    encodeRemoteReadSamplesResponse(database, queries, externalLabels),
  );
  if (body.length > MAX_REMOTE_READ_RESPONSE_BYTES) {
    throw remoteReadResponseTooLarge();
  }
  return body;
}

export async function encodeRemoteReadSamplesBodyAsync(
  database: TimeSeriesDatabase,
  queries: readonly RemoteReadQuery[],
  externalLabels: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<Buffer> {
  const context = remoteReadContext(signal);
  const response = await encodeRemoteReadSamplesResponseAsync(database, queries, externalLabels, signal);
  const body = await encodeSnappyLiteralBlockAsync(response, context);
  if (body.length > MAX_REMOTE_READ_RESPONSE_BYTES) {
    throw remoteReadResponseTooLarge();
  }
  return body;
}
