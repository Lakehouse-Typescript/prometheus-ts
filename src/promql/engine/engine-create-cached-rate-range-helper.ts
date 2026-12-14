import type { PromQLCachedRateHelperContext } from './engine-runtime.js';
import type { PromQLVectorSample } from '../ast.js';
import { incrementCompensatedSum } from './engine-statistics.js';
import { withDropMetricNameMarker } from './engine-query-context.js';
import type { CachedRateRangeCall, CachedRateRangeSeries } from './engine-query-cost.js';

export class PromQLCachedRateHelperService {
  constructor(private readonly runtime: PromQLCachedRateHelperContext) {}

  appendCachedRateSample(
    cache: CachedRateRangeCall,
    series: CachedRateRangeSeries,
    seriesIndex: number,
    timestamp: number,
    value: number,
    samples: PromQLVectorSample[],
    activeGroupIndexes: number[],
  ): void {
    if (cache.aggregate) {
      const groupIndex = cache.aggregate.groupIndexes[seriesIndex]!;
      const group = cache.aggregate.groups[groupIndex]!;
      if (group.count === 0) {activeGroupIndexes.push(groupIndex);}
      group.count += 1;
      group.dropName ||= this.runtime.state.enableDelayedNameRemoval;
      incrementCompensatedSum(group.sum, value);
      return;
    }
    samples.push(withDropMetricNameMarker({ labels: series.outputLabels, timestamp, value }, this.runtime.state.enableDelayedNameRemoval));
  }
}
