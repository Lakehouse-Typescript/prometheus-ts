import { matchesLabels } from '../model/labels.js';
import { parsePromQL } from '../promql/parser.js';
import { readPrometheusBlockIndex, type PrometheusBlockIndex } from '../tsdb/prometheus-block.js';
import { findTsdbBlockDirectory } from './tsdb.js';

export type TsdbAnalyzeRankedValue = Readonly<{
  name: string;
  value: number;
}>;

export type TsdbAnalyzeDistribution = Readonly<{
  count: number;
  min: number;
  average: number;
  max: number;
}>;

export type TsdbAnalyzeMetricBytes = Readonly<{
  name: string;
  bytes: number;
  percentage: number;
}>;

export type TsdbAnalyzeResult = Readonly<{
  block: Readonly<{
    id: string;
    minTime: number;
    maxTime: number;
    durationMs: number;
    totalSeries: number;
    totalSamples: number;
    totalChunks: number;
  }>;
  matcher?: string;
  matchedSeries: number;
  labelNames: number;
  postings: Readonly<{ uniqueLabelPairs: number; totalEntries: number }>;
  labelPairsMostInvolvedInChurning: readonly TsdbAnalyzeRankedValue[];
  labelNamesMostInvolvedInChurning: readonly TsdbAnalyzeRankedValue[];
  mostCommonLabelPairs: readonly TsdbAnalyzeRankedValue[];
  labelNamesByCumulativeValueLength: readonly TsdbAnalyzeRankedValue[];
  highestCardinalityLabels: readonly TsdbAnalyzeRankedValue[];
  highestCardinalityMetricNames: readonly TsdbAnalyzeRankedValue[];
  extended?: Readonly<{
    floatChunks: Readonly<{ samplesPerChunk: TsdbAnalyzeDistribution | null; bytesPerChunk: TsdbAnalyzeDistribution | null }>;
    histogramChunks: Readonly<{
      samplesPerChunk: TsdbAnalyzeDistribution | null;
      bytesPerChunk: TsdbAnalyzeDistribution | null;
      bucketsPerChunk: TsdbAnalyzeDistribution | null;
    }>;
    totalEncodedChunkBytes: number;
    topMetricNamesByEncodedChunkBytes: readonly TsdbAnalyzeMetricBytes[];
  }>;
}>;

type AnalyzeOptions = Readonly<{
  path?: string | undefined;
  blockId?: string | undefined;
  limit?: number;
  matcher?: string | undefined;
  extended?: boolean;
  allowUnquotedUTF8Names?: boolean;
}>;

function rank(values: ReadonlyMap<string, number>, limit: number): readonly TsdbAnalyzeRankedValue[] {
  return Object.freeze([...values]
    .map(([name, value]) => Object.freeze({ name, value }))
    .sort((left, right) => right.value - left.value || left.name.localeCompare(right.name))
    .slice(0, limit));
}

function distribution(values: readonly number[]): TsdbAnalyzeDistribution | null {
  if (values.length === 0) {return null;}
  const ordered = [...values].sort((left, right) => left - right);
  const total = ordered.reduce((sum, value) => sum + value, 0);
  return Object.freeze({
    count: ordered.length,
    min: ordered[0]!,
    average: Math.floor(total / ordered.length),
    max: ordered.at(-1)!,
  });
}

function parseMatcher(
  source: string | undefined,
  allowUnquotedUTF8Names: boolean,
): Readonly<{ source: string; matchers: Parameters<typeof matchesLabels>[1] }> | undefined {
  if (source === undefined) {return undefined;}
  const expression = parsePromQL(source, { allowUnquotedUTF8Names });
  if (expression.kind !== 'selector' || expression.rangeMs !== undefined || expression.offsetMs !== 0
    || expression.offsetExpression !== undefined || expression.at !== undefined) {
    throw new TypeError('--match must be a single instant metric selector');
  }
  return Object.freeze({ source, matchers: expression.matchers });
}

function extendedAnalysis(
  selectedSeries: PrometheusBlockIndex['series'],
  limit: number,
): NonNullable<TsdbAnalyzeResult['extended']> {
  const floatChunkSamples: number[] = [];
  const floatChunkBytes: number[] = [];
  const histogramChunkSamples: number[] = [];
  const histogramChunkBytes: number[] = [];
  const histogramChunkBuckets: number[] = [];
  const encodedBytesByMetric = new Map<string, number>();
  let totalEncodedChunkBytes = 0;

  for (const series of selectedSeries) {
    const metricName = series.labels.find(({ name }) => name === '__name__')?.value ?? '';
    for (const chunk of series.chunks) {
      const sampleCount = chunk.numSamples;
      const dataBytes = chunk.dataBytes;
      const recordBytes = chunk.recordBytes;
      if (sampleCount === undefined || dataBytes === undefined || recordBytes === undefined || chunk.encoding === undefined) {
        throw new TypeError('Extended TSDB analysis requires decoded chunk details');
      }
      const histogram = chunk.encoding === 2 || chunk.encoding === 3 || chunk.encoding === 5 || chunk.encoding === 6;
      if (histogram) {
        histogramChunkSamples.push(sampleCount);
        histogramChunkBytes.push(dataBytes);
        histogramChunkBuckets.push(chunk.histogramBucketCount ?? 0);
      } else {
        floatChunkSamples.push(sampleCount);
        floatChunkBytes.push(dataBytes);
      }
      totalEncodedChunkBytes += recordBytes;
      encodedBytesByMetric.set(metricName, (encodedBytesByMetric.get(metricName) ?? 0) + recordBytes);
    }
  }

  const topMetrics = [...encodedBytesByMetric]
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((left, right) => right.bytes - left.bytes || left.name.localeCompare(right.name))
    .slice(0, limit)
    .map(({ name, bytes }) => Object.freeze({
      name,
      bytes,
      percentage: totalEncodedChunkBytes === 0 ? 0 : bytes / totalEncodedChunkBytes * 100,
    }));

  return Object.freeze({
    floatChunks: Object.freeze({
      samplesPerChunk: distribution(floatChunkSamples),
      bytesPerChunk: distribution(floatChunkBytes),
    }),
    histogramChunks: Object.freeze({
      samplesPerChunk: distribution(histogramChunkSamples),
      bytesPerChunk: distribution(histogramChunkBytes),
      bucketsPerChunk: distribution(histogramChunkBuckets),
    }),
    totalEncodedChunkBytes,
    topMetricNamesByEncodedChunkBytes: Object.freeze(topMetrics),
  });
}

export async function analyzeTsdbBlock(options: AnalyzeOptions = {}): Promise<TsdbAnalyzeResult> {
  const path = options.path ?? 'data';
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 0) {throw new RangeError('--limit must be a non-negative safe integer');}
  const parsedMatcher = parseMatcher(options.matcher, options.allowUnquotedUTF8Names ?? false);
  const directory = await findTsdbBlockDirectory(path, options.blockId);
  const block = await readPrometheusBlockIndex(directory, { includeChunkDetails: options.extended ?? false });
  const durationMs = block.meta.maxTime - block.meta.minTime;
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new RangeError(`Block ${block.meta.ulid} duration exceeds the supported integer range`);
  }

  const selectedSeries = block.series.filter((series) =>
    parsedMatcher === undefined || matchesLabels(series.labels, parsedMatcher.matchers));
  const labelValues = new Map<string, Set<string>>();
  const pairFrequency = new Map<string, number>();
  const pairChurn = new Map<string, number>();
  const labelChurn = new Map<string, number>();
  const metricFrequency = new Map<string, number>();
  let totalEntries = 0;

  for (const series of selectedSeries) {
    const uncoveredTime = durationMs - (series.maxTime - series.minTime);
    if (uncoveredTime < 0) {throw new TypeError(`Series in block ${block.meta.ulid} falls outside the block time range`);}
    for (const label of series.labels) {
      const values = labelValues.get(label.name) ?? new Set<string>();
      values.add(label.value);
      labelValues.set(label.name, values);
      const key = `${label.name}=${label.value}`;
      pairFrequency.set(key, (pairFrequency.get(key) ?? 0) + 1);
      const churnContribution = uncoveredTime / durationMs;
      pairChurn.set(key, (pairChurn.get(key) ?? 0) + churnContribution);
      labelChurn.set(label.name, (labelChurn.get(label.name) ?? 0) + churnContribution);
      totalEntries += 1;
    }
    const metricName = series.labels.find(({ name }) => name === '__name__')?.value;
    if (metricName !== undefined) {metricFrequency.set(metricName, (metricFrequency.get(metricName) ?? 0) + 1);}
  }

  const cumulativeLength = new Map<string, number>();
  for (const [name, values] of labelValues) {
    cumulativeLength.set(name, [...values].reduce((total, value) => total + Buffer.byteLength(value), 0));
  }

  const base = {
    block: Object.freeze({
      id: block.meta.ulid,
      minTime: block.meta.minTime,
      maxTime: block.meta.maxTime,
      durationMs,
      totalSeries: block.meta.stats.numSeries,
      totalSamples: block.meta.stats.numSamples,
      totalChunks: block.meta.stats.numChunks,
    }),
    matchedSeries: selectedSeries.length,
    labelNames: labelValues.size,
    postings: Object.freeze({ uniqueLabelPairs: pairFrequency.size, totalEntries }),
    labelPairsMostInvolvedInChurning: rank(new Map([...pairChurn].map(([name, value]) => [name, Math.floor(value)])), limit),
    labelNamesMostInvolvedInChurning: rank(new Map([...labelChurn].map(([name, value]) => [name, Math.floor(value)])), limit),
    mostCommonLabelPairs: rank(pairFrequency, limit),
    labelNamesByCumulativeValueLength: rank(cumulativeLength, limit),
    highestCardinalityLabels: rank(new Map([...labelValues].map(([name, values]) => [name, values.size])), limit),
    highestCardinalityMetricNames: rank(metricFrequency, limit),
  };
  const extended = options.extended ? extendedAnalysis(selectedSeries, limit) : undefined;
  return Object.freeze({
    ...base,
    ...(parsedMatcher ? { matcher: parsedMatcher.source } : {}),
    ...(extended ? { extended } : {}),
  });
}

function formatDistribution(name: string, value: TsdbAnalyzeDistribution | null): string {
  return value
    ? `${name} (min/avg/max): ${value.min}/${value.average}/${value.max}`
    : `${name}: N/A`;
}

function formatDuration(durationMs: number): string {
  if (durationMs === 0) {return '0s';}
  if (durationMs < 1_000) {return `${durationMs}ms`;}
  const hours = Math.floor(durationMs / 3_600_000);
  const minutes = Math.floor((durationMs % 3_600_000) / 60_000);
  const seconds = (durationMs % 60_000) / 1_000;
  const secondsText = Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(3).replace(/0+$/u, '').replace(/\.$/u, '')}s`;
  if (hours > 0) {return `${hours}h${minutes}m${secondsText}`;}
  if (minutes > 0) {return `${minutes}m${secondsText}`;}
  return secondsText;
}

function formatRanked(title: string, values: readonly TsdbAnalyzeRankedValue[]): string[] {
  return [title, ...(values.length > 0 ? values.map(({ name, value }) => `${value} ${name}`) : ['N/A'])];
}

export function formatTsdbAnalyze(result: TsdbAnalyzeResult): string {
  const lines = [
    `Block ID: ${result.block.id}`,
    `Duration: ${formatDuration(result.block.durationMs)}`,
    `Total Series: ${result.block.totalSeries}`,
    ...(result.matcher ? [`Matched Series: ${result.matchedSeries}`, `Matcher: ${result.matcher}`] : []),
    `Label names: ${result.labelNames}`,
    `Postings (unique label pairs): ${result.postings.uniqueLabelPairs}`,
    `Postings entries (total label pairs): ${result.postings.totalEntries}`,
    '',
    ...formatRanked('Label pairs most involved in churning:', result.labelPairsMostInvolvedInChurning),
    '',
    ...formatRanked('Label names most involved in churning:', result.labelNamesMostInvolvedInChurning),
    '',
    ...formatRanked('Most common label pairs:', result.mostCommonLabelPairs),
    '',
    ...formatRanked('Label names with highest cumulative label value length:', result.labelNamesByCumulativeValueLength),
    '',
    ...formatRanked('Highest cardinality labels:', result.highestCardinalityLabels),
    '',
    ...formatRanked('Highest cardinality metric names:', result.highestCardinalityMetricNames),
  ];
  if (result.extended) {
    lines.push(
      '',
      'Compaction analysis:',
      '',
      formatDistribution('samples per float chunk', result.extended.floatChunks.samplesPerChunk),
      formatDistribution('bytes per float chunk', result.extended.floatChunks.bytesPerChunk),
      formatDistribution('samples per histogram chunk', result.extended.histogramChunks.samplesPerChunk),
      formatDistribution('bytes per histogram chunk', result.extended.histogramChunks.bytesPerChunk),
      formatDistribution('buckets per histogram chunk', result.extended.histogramChunks.bucketsPerChunk),
      '',
      'Top metric names by encoded chunk bytes:',
    );
    lines.push(...(result.extended.topMetricNamesByEncodedChunkBytes.length > 0
      ? result.extended.topMetricNamesByEncodedChunkBytes.map(({ name, bytes, percentage }) =>
        `${bytes} bytes (${percentage.toFixed(2)}%) ${name}`)
      : ['N/A']));
    lines.push(`Total encoded chunk bytes: ${result.extended.totalEncodedChunkBytes}`);
  }
  return lines.join('\n');
}
