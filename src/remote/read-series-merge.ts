import { labelsFingerprint } from '../model/labels.js';
import type { Sample, TimeSeries } from '../model/sample.js';
import { sortCooperatively } from '../util/sort.js';

type Entry = { original: TimeSeries; merged?: Sample[] };

export class RemoteReadSeriesMerger {
  private readonly entries = new Map<string, Entry>();

  add(series: TimeSeries): void {
    const key = labelsFingerprint(series.labels);
    const entry = this.entries.get(key);
    if (!entry) {
      this.entries.set(key, { original: series });
      return;
    }
    const merged = (entry.merged ??= [...entry.original.samples]);
    for (const sample of series.samples) {
      merged.push(sample);
    }
  }

  finish(): readonly TimeSeries[] {
    return Object.freeze(
      [...this.entries.values()].map(({ original, merged }) =>
        merged
          ? Object.freeze({
              labels: original.labels,
              samples: Object.freeze(
                merged.sort((a, b) => a.timestamp - b.timestamp),
              ),
            })
          : original,
      ),
    );
  }

  async finishAsync(checkTimeout?: () => void): Promise<readonly TimeSeries[]> {
    const result: TimeSeries[] = [];
    for (const { original, merged } of this.entries.values()) {
      checkTimeout?.();
      if (!merged) {
        result.push(original);
        continue;
      }
      await sortCooperatively(
        merged,
        (a, b) => a.timestamp - b.timestamp,
        checkTimeout,
      );
      result.push(
        Object.freeze({
          labels: original.labels,
          samples: Object.freeze(merged),
        }),
      );
    }
    return Object.freeze(result);
  }
}
