import type { FileHandle } from 'node:fs/promises';
import { sampleReadUnits, type Sample } from '../../model/sample.js';
import type { Label } from '../../model/labels.js';
import type { PrometheusBlockIndex, PrometheusBlockIndexSeries } from './index-cache.js';
import type { PrometheusBlockSelector, PrometheusBlockTimeRange } from './binary-format.js';

export type BlockSelectionContext = {
  directory: string;
  index: PrometheusBlockIndex;
  selectors: readonly PrometheusBlockSelector[];
  checkTimeout: (() => void) | undefined;
  shouldYield: () => boolean;
  yieldForQueryWork: () => Promise<void>;
  processedSampleWorkUnits: number;
  indexFile: FileHandle | undefined;
  indexSeriesReadBuffer: Buffer | undefined;
  rangesBySeriesRef: Map<number, PrometheusBlockTimeRange[]>;
  selectedSeriesByRef: Map<number, PrometheusBlockIndexSeries>;
  selectedSeriesAreOrdered: boolean;
  latestSampleOnly: boolean;
  lastSelectedSeriesRef: number | undefined;
  onSamplePreparedUnits: ((units: number) => void) | undefined;
  onSeriesSelected?: ((labels: readonly Label[]) => void) | undefined;
  pendingPreparedSampleUnits: number;
};

export function reportPreparedSample(
  context: BlockSelectionContext,
  sample: Sample,
  onSamplePrepared: ((sample: Sample) => void) | undefined,
): void {
  onSamplePrepared?.(sample);
  if (!context.onSamplePreparedUnits) {return;}
  context.pendingPreparedSampleUnits += sampleReadUnits(sample);
  if (context.pendingPreparedSampleUnits >= 64) {flushPreparedSampleUnits(context);}
}

export function flushPreparedSampleUnits(context: BlockSelectionContext): void {
  const units = context.pendingPreparedSampleUnits;
  context.pendingPreparedSampleUnits = 0;
  if (units > 0) {context.onSamplePreparedUnits?.(units);}
}

export function reportPreparedSampleUnitCount(context: BlockSelectionContext, units: number): void {
  if (!context.onSamplePreparedUnits) {return;}
  context.pendingPreparedSampleUnits += units;
  if (context.pendingPreparedSampleUnits >= 64) {flushPreparedSampleUnits(context);}
}
