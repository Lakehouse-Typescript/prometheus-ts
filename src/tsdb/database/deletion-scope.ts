import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  labelsFingerprint,
  matchesLabels,
  type Label,
} from '../../model/labels.js';
import type { Sample } from '../../model/sample.js';
import {
  iteratePrometheusBlockIndexSeries,
  type PrometheusBlock,
  type PrometheusBlockIndex,
} from '../prometheus-block.js';
import type { DeletionRecord } from './options.js';

const deletionIndexes = new WeakMap<
  readonly DeletionRecord[],
  {
    length: number;
    bySeries: Map<string, DeletionRecord[]>;
    unscoped: DeletionRecord[];
  }
>();

export function deletionMatchesLabels(
  deletion: DeletionRecord,
  labels: readonly Label[],
): boolean {
  return (
    (deletion.seriesKey === undefined ||
      deletion.seriesKey === labelsFingerprint(labels)) &&
    deletion.matchers.some((matchers) => matchesLabels(labels, matchers))
  );
}

export function matchingDeletions(
  deletions: readonly DeletionRecord[],
  labels: readonly Label[],
): readonly DeletionRecord[] {
  if (deletions.length === 0) {
    return [];
  }
  let index = deletionIndexes.get(deletions);
  if (!index || index.length !== deletions.length) {
    const bySeries = new Map<string, DeletionRecord[]>();
    const unscoped: DeletionRecord[] = [];
    for (const deletion of deletions) {
      if (deletion.seriesKey === undefined) {
        unscoped.push(deletion);
        continue;
      }
      const entries = bySeries.get(deletion.seriesKey) ?? [];
      entries.push(deletion);
      bySeries.set(deletion.seriesKey, entries);
    }
    index = { length: deletions.length, bySeries, unscoped };
    deletionIndexes.set(deletions, index);
  }
  const scoped =
    index.bySeries.size === 0
      ? []
      : (index.bySeries.get(labelsFingerprint(labels)) ?? []);
  return [
    ...scoped,
    ...index.unscoped.filter((deletion) =>
      deletionMatchesLabels(deletion, labels),
    ),
  ];
}

export function isDeletedAt(
  deletions: readonly DeletionRecord[],
  timestamp: number,
  labels: readonly Label[],
): boolean {
  return matchingDeletions(deletions, labels).some(
    ({ start, end }) => timestamp >= start && timestamp <= end,
  );
}

export async function scopeDeletionRecords(
  deletions: readonly DeletionRecord[],
  samples: Iterable<Sample>,
  blocks: readonly PrometheusBlock[],
  indexes: ReadonlyMap<string, PrometheusBlockIndex>,
): Promise<DeletionRecord[]> {
  const scoped = deletions.map(
    () => new Map<string, { start: number; end: number }>(),
  );
  const observe = (
    labels: readonly Label[],
    minTime: number,
    maxTime: number,
  ): void => {
    let seriesKey: string | undefined;
    for (let index = 0; index < deletions.length; index += 1) {
      const deletion = deletions[index]!;
      if (
        maxTime < deletion.start ||
        minTime > deletion.end ||
        !deletionMatchesLabels(deletion, labels)
      ) {
        continue;
      }
      seriesKey ??= labelsFingerprint(labels);
      const start = Math.max(minTime, deletion.start);
      const end = Math.min(maxTime, deletion.end);
      const previous = scoped[index]!.get(seriesKey);
      scoped[index]!.set(
        seriesKey,
        previous
          ? {
              start: Math.min(previous.start, start),
              end: Math.max(previous.end, end),
            }
          : { start, end },
      );
    }
  };
  let processed = 0;
  for (const sample of samples) {
    observe(sample.labels, sample.timestamp, sample.timestamp);
    if (++processed % 4_096 === 0) {
      await yieldToEventLoop();
    }
  }
  for (const block of blocks) {
    const index = indexes.get(block.meta.ulid);
    if (!index) {
      throw new Error(`Missing query index for TSDB block ${block.meta.ulid}`);
    }
    for await (const series of iteratePrometheusBlockIndexSeries(index)) {
      observe(series.labels, series.minTime, series.maxTime);
      if (++processed % 4_096 === 0) {
        await yieldToEventLoop();
      }
    }
  }
  return deletions.flatMap((deletion, index) =>
    [...scoped[index]!].map(([seriesKey, range]) =>
      Object.freeze({ ...deletion, ...range, seriesKey }),
    ),
  );
}
