import type { DatabaseQueryPreparationCostContext } from '../runtime.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { Sample } from '../../../model/sample.js';
import type { QueryExecutionContext, QuerySelectorRange } from '../../../storage/interfaces.js';
import type { PreparedQueryState } from './query-preparation-state.js';
import { lowerBound } from '../options.js';
import { upperBound } from '../bounded-set.js';
import { sampleReadUnits } from '../../../model/sample.js';

type CostProgress = { processedSeries: number; processedSamples: number };
type QuerySampleCandidate = Readonly<{ samples: readonly Sample[]; start: number; end: number }>;

export class DatabaseQueryPreparationCostService {
  constructor(private readonly runtime: DatabaseQueryPreparationCostContext) {}
  async estimatePreparedQueryCostAsync(
    state: PreparedQueryState,
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): Promise<Readonly<{ seriesTouched: number; samplesRead: number }>> {
    const progress: CostProgress = { processedSeries: 0, processedSamples: 0 };
    let seriesTouched = 0;
    let samplesRead = 0;
    for (const selector of selectors) {
      context.checkTimeout();
      const candidates = await this.queryCostCandidates(state, selector, context, progress);
      seriesTouched = Math.min(Number.MAX_SAFE_INTEGER, seriesTouched + candidates.length);
      if (candidates.length === 0) {continue;}
      const estimates = selector.instantSamplesPerEvaluation !== undefined
        ? await this.estimateInstantSamples(candidates, selector, context, progress)
        : await this.estimateRangeSamples(candidates, selector, context, progress);
      samplesRead = Math.min(Number.MAX_SAFE_INTEGER, samplesRead + estimates);
    }
    context.checkTimeout(true);
    return Object.freeze({ seriesTouched, samplesRead });
  }

  async queryCostCandidates(
    state: PreparedQueryState,
    selector: QuerySelectorRange,
    context: QueryExecutionContext,
    progress: CostProgress,
  ): Promise<QuerySampleCandidate[]> {
    const candidates: QuerySampleCandidate[] = [];
    const series = await this.runtime.queryPreparationCache.matchingPreparedSeriesAsync(state, selector.matchers, context);
    for (const item of series) {
      context.checkTimeout();
      const start = lowerBound(item.samples, selector.start);
      const end = upperBound(item.samples, selector.end);
      if (start < end) {candidates.push({ samples: item.samples, start, end });}
      progress.processedSeries += 1;
      if (progress.processedSeries % 512 === 0) {await this.yieldForCost(progress, context);}
    }
    return candidates;
  }

  async estimateInstantSamples(
    candidates: readonly QuerySampleCandidate[],
    selector: QuerySelectorRange,
    context: QueryExecutionContext,
    progress: CostProgress,
  ): Promise<number> {
    const sampledSeriesCount = Math.min(candidates.length, 50);
    let sampledUnits = 0;
    let sampledPresent = 0;
    const evaluations = selector.estimatedEvaluations ?? 1;
    for (let sampleIndex = 0; sampleIndex < sampledSeriesCount; sampleIndex += 1) {
      context.checkTimeout();
      const candidate = candidates[Math.floor(sampleIndex * candidates.length / sampledSeriesCount)]!;
      for (let index = candidate.end - 1; index >= candidate.start; index -= 1) {
        context.checkTimeout();
        const sample = candidate.samples[index]!;
        progress.processedSamples += 1;
        if (!sample.stale) {
          sampledPresent += 1;
          sampledUnits += sampleReadUnits(sample);
          break;
        }
        if (progress.processedSamples >= 4_096) {await this.yieldForCost(progress, context);}
      }
    }
    if (sampledPresent === 0) {return 0;}
    const averageUnits = sampledUnits / sampledPresent;
    return Math.round(candidates.length * evaluations * selector.instantSamplesPerEvaluation! * averageUnits);
  }

  async estimateRangeSamples(
    candidates: readonly QuerySampleCandidate[],
    selector: QuerySelectorRange,
    context: QueryExecutionContext,
    progress: CostProgress,
  ): Promise<number> {
    const sampledSeriesCount = Math.min(candidates.length, 50);
    let sampledUnits = 0;
    let sampledPresent = 0;
    let sampledPositions = 0;
    let totalSamplePositions = 0;
    for (let sampleIndex = 0; sampleIndex < sampledSeriesCount; sampleIndex += 1) {
      context.checkTimeout();
      const candidate = candidates[Math.floor(sampleIndex * candidates.length / sampledSeriesCount)]!;
      const count = candidate.end - candidate.start;
      totalSamplePositions += count;
      const sampleCount = Math.min(count, 100);
      for (let position = 0; position < sampleCount; position += 1) {
        context.checkTimeout();
        const offset = sampleCount === count ? position : Math.floor(position * count / sampleCount);
        const sample = candidate.samples[candidate.start + offset]!;
        progress.processedSamples += 1;
        sampledPositions += 1;
        if (!sample.stale) {
          sampledPresent += 1;
          sampledUnits += sampleReadUnits(sample);
        }
        if (progress.processedSamples >= 4_096) {await this.yieldForCost(progress, context);}
      }
    }
    if (sampledPositions === 0 || sampledPresent === 0) {return 0;}
    return this.estimateRangeUnits(selector, candidates.length, sampledUnits, sampledPresent, sampledPositions, totalSamplePositions);
  }

  estimateRangeUnits(
    selector: QuerySelectorRange,
    candidateCount: number,
    sampledUnits: number,
    sampledPresent: number,
    sampledPositions: number,
    totalSamplePositions: number,
  ): number {
    const averagePresence = sampledPresent / sampledPositions;
    const averageUnits = sampledUnits / sampledPresent;
    const estimatedPositions = totalSamplePositions * candidateCount / Math.min(candidateCount, 50);
    const coverageMs = Math.max(1, selector.end - selector.start + 1);
    const sampleWindowMs = selector.sampleWindowMs ?? coverageMs;
    const evaluationScale = (selector.estimatedEvaluations ?? 1) * Math.min(1, sampleWindowMs / coverageMs);
    return Math.round(estimatedPositions * averagePresence * averageUnits * evaluationScale);
  }

  async yieldForCost(progress: CostProgress, context: QueryExecutionContext): Promise<void> {
    progress.processedSamples = 0;
    await yieldToEventLoop();
    context.checkTimeout();
  }
}
