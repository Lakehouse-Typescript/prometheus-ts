import {
  getLabel,
  labelsFingerprint,
  matchesLabels,
  type LabelMatcher,
} from '../../src/model/labels.js';
import type { Sample, TimeSeries } from '../../src/model/sample.js';
import type { Queryable, TimeRange } from '../../src/storage/interfaces.js';

export class UpstreamStorage implements Queryable {
  private readonly series = new Map<string, Sample[]>();

  add(sample: Sample): void {
    const key = labelsFingerprint(sample.labels);
    const samples = this.series.get(key) ?? [];
    samples.push(sample);
    this.series.set(key, samples);
  }

  finishLoad(): void {
    for (const samples of this.series.values()) {
      samples.sort((left, right) => left.timestamp - right.timestamp);
    }
  }

  selectRange(matchers: readonly LabelMatcher[], range: TimeRange) {
    return this.range(matchers, range, false);
  }

  selectRawRange(matchers: readonly LabelMatcher[], range: TimeRange) {
    return this.range(matchers, range, true);
  }

  private range(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    raw: boolean,
  ) {
    const result: TimeSeries[] = [];
    for (const samples of this.series.values()) {
      const labels = samples[0]!.labels;
      if (!matchesLabels(labels, matchers)) {
        continue;
      }
      const selected = samples.filter(
        (sample) =>
          sample.timestamp >= range.start &&
          sample.timestamp <= range.end &&
          (raw || !sample.stale),
      );
      if (selected.length > 0) {
        result.push({ labels, samples: selected });
      }
    }
    return result;
  }

  selectInstant(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
  ): readonly Sample[] {
    const result: Sample[] = [];
    for (const samples of this.series.values()) {
      if (!matchesLabels(samples[0]!.labels, matchers)) {
        continue;
      }
      const latest = samples.findLast(
        (sample) => sample.timestamp <= timestamp,
      );
      if (
        latest &&
        !latest.stale &&
        latest.timestamp > timestamp - lookbackMs
      ) {
        result.push(latest);
      }
    }
    return result;
  }

  selectSeries(matchers: readonly LabelMatcher[], range?: TimeRange) {
    if (range) {
      return this.selectRange(matchers, range);
    }
    return [...this.series.values()]
      .filter((samples) => matchesLabels(samples[0]!.labels, matchers))
      .map((samples) => ({ labels: samples[0]!.labels, samples }));
  }

  labelNames(matchers: readonly LabelMatcher[] = []): readonly string[] {
    const names = new Set<string>();
    for (const { labels } of this.selectSeries(matchers)) {
      for (const label of labels) {
        names.add(label.name);
      }
    }
    return [...names].sort();
  }

  labelValues(name: string, matchers: readonly LabelMatcher[] = []) {
    const values = new Set<string>();
    for (const series of this.selectSeries(matchers)) {
      const value = getLabel(series.labels, name);
      if (value !== undefined) {
        values.add(value);
      }
    }
    return [...values].sort();
  }
}
