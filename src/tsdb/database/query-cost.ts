import type { LabelMatcher } from '../../model/labels.js';
import { sampleReadUnits, type Sample } from '../../model/sample.js';
import type { QueryCostEstimate, QueryExecutionContext, QuerySelectorRange, TimeRange } from '../../storage/interfaces.js';
import type { MutableSeries } from './early.js';
import { lowerBound } from './options.js';
import { upperBound } from './bounded-set.js';

export type SeriesQuery = (
  matchers: readonly LabelMatcher[],
  range: TimeRange,
  context?: QueryExecutionContext,
) => readonly MutableSeries[];

type QuerySampleCandidate = Readonly<{ samples: readonly Sample[]; start: number; end: number }>;

export function estimateQueryCostFromSeries(
  selectors: readonly QuerySelectorRange[],
  context: QueryExecutionContext,
  querySeries: SeriesQuery,
): QueryCostEstimate {
  let seriesTouched = 0;
  let samplesRead = 0;
  for (const selector of selectors) {
    context.checkTimeout();
    const candidates = collectQueryCandidates(selector, context, querySeries);
    seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + candidates.length);
    if (candidates.length === 0) {continue;}
    const sampleEstimate = selector.instantSamplesPerEvaluation !== undefined
      ? estimateInstantQueryCost(selector, candidates, context)
      : estimateRangeQueryCost(selector, candidates, context);
    samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + sampleEstimate);
  }
  context.checkTimeout(true);
  return Object.freeze({ seriesTouched, samplesRead });
}

function collectQueryCandidates(
  selector: QuerySelectorRange,
  context: QueryExecutionContext,
  querySeries: SeriesQuery,
): QuerySampleCandidate[] {
  const candidates: QuerySampleCandidate[] = [];
  for (const series of querySeries(selector.matchers, { start: selector.start, end: selector.end }, context)) {
    context.checkTimeout();
    const start = lowerBound(series.samples, selector.start);
    const end = upperBound(series.samples, selector.end);
    if (start < end) {candidates.push({ samples: series.samples, start, end });}
  }
  return candidates;
}

function estimateInstantQueryCost(
  selector: QuerySelectorRange,
  candidates: readonly QuerySampleCandidate[],
  context: QueryExecutionContext,
): number {
  const sampledSeriesCount = Math.min(candidates.length, 50);
  let sampledUnits = 0;
  let sampledPresent = 0;
  for (let sampleIndex = 0; sampleIndex < sampledSeriesCount; sampleIndex += 1) {
    context.checkTimeout();
    const candidate = candidates[Math.floor(sampleIndex * candidates.length / sampledSeriesCount)]!;
    const sample = lastPresentSample(candidate, context);
    if (!sample) {continue;}
    sampledPresent += 1;
    sampledUnits += sampleReadUnits(sample);
  }
  if (sampledPresent === 0) {return 0;}
  const averageUnits = sampledUnits / sampledPresent;
  const evaluations = selector.estimatedEvaluations ?? 1;
  return Math.round(candidates.length * evaluations * selector.instantSamplesPerEvaluation! * averageUnits);
}

function lastPresentSample(candidate: QuerySampleCandidate, context: QueryExecutionContext): Sample | undefined {
  for (let index = candidate.end - 1; index >= candidate.start; index -= 1) {
    context.checkTimeout();
    const sample = candidate.samples[index]!;
    if (!sample.stale) {return sample;}
  }
  return undefined;
}

function estimateRangeQueryCost(
  selector: QuerySelectorRange,
  candidates: readonly QuerySampleCandidate[],
  context: QueryExecutionContext,
): number {
  const sampledSeriesCount = Math.min(candidates.length, 50);
  let sampledUnits = 0;
  let sampledPresent = 0;
  let sampledPositions = 0;
  let totalSamplePositions = 0;
  for (let sampleIndex = 0; sampleIndex < sampledSeriesCount; sampleIndex += 1) {
    context.checkTimeout();
    const candidate = candidates[Math.floor(sampleIndex * candidates.length / sampledSeriesCount)]!;
    const stats = sampleRangeCandidate(candidate, context);
    totalSamplePositions += stats.totalPositions;
    sampledPositions += stats.sampledPositions;
    sampledPresent += stats.present;
    sampledUnits += stats.units;
  }
  if (sampledPositions === 0 || sampledPresent === 0) {return 0;}
  const averagePresence = sampledPresent / sampledPositions;
  const averageUnits = sampledUnits / sampledPresent;
  const estimatedPositions = totalSamplePositions * candidates.length / sampledSeriesCount;
  const coverageMs = Math.max(1, selector.end - selector.start + 1);
  const sampleWindowMs = selector.sampleWindowMs ?? coverageMs;
  const evaluationScale = (selector.estimatedEvaluations ?? 1) * Math.min(1, sampleWindowMs / coverageMs);
  return Math.round(estimatedPositions * averagePresence * averageUnits * evaluationScale);
}

function sampleRangeCandidate(
  candidate: QuerySampleCandidate,
  context: QueryExecutionContext,
): Readonly<{ totalPositions: number; sampledPositions: number; present: number; units: number }> {
  const count = candidate.end - candidate.start;
  const sampleCount = Math.min(count, 100);
  let present = 0;
  let units = 0;
  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
    context.checkTimeout();
    const offset = sampleCount === count ? sampleIndex : Math.floor(sampleIndex * count / sampleCount);
    const sample = candidate.samples[candidate.start + offset]!;
    if (!sample.stale) {
      present += 1;
      units += sampleReadUnits(sample);
    }
  }
  return { totalPositions: count, sampledPositions: sampleCount, present, units };
}
