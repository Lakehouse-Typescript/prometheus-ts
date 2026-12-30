import type { Exemplar } from '../../model/exemplar.js';
import { compareLabelSets, labelsFingerprint } from '../../model/labels.js';

/** Keep the most recently inserted exemplar of each series in the ring. */
export class ExemplarIndex {
  private readonly latest = new Map<string, Exemplar>();

  get seriesCount(): number {
    return this.latest.size;
  }

  replace(values: readonly Exemplar[]): void {
    this.latest.clear();
    for (const value of values) {this.add(value);}
  }

  add(value: Exemplar, evicted?: Exemplar): void {
    if (evicted) {
      const key = labelsFingerprint(evicted.seriesLabels);
      if (this.latest.get(key) === evicted) {this.latest.delete(key);}
    }
    this.latest.set(labelsFingerprint(value.seriesLabels), value);
  }

  // Simulate the ring across requests that share one WAL flush. Only a
  // successful write advances the committed index through add().
  prepare(
    ring: readonly Exemplar[], cursor: number, capacity: number,
    requests: readonly { exemplars: Exemplar[] }[],
  ): Exemplar[] {
    if (!requests.some(({ exemplars }) => exemplars.length)) {return [];}
    if (capacity === 0) {return requests.flatMap(({ exemplars }) => exemplars);}
    const accepted: Exemplar[] = [];
    const staged = new Map<string, Exemplar | undefined>();
    const newest = (key: string) => staged.has(key)
      ? staged.get(key) : this.latest.get(key);

    for (const { exemplars } of requests) {
      let retained = 0;
      for (const value of exemplars) {
        const key = labelsFingerprint(value.seriesLabels);
        const last = newest(key);
        if (last && last.timestamp === value.timestamp && last.value === value.value
          && compareLabelSets(last.labels, value.labels) === 0) {
          continue;
        }
        // The virtual queue consists of the old ring followed by this batch.
        const offset = ring.length + accepted.length - capacity;
        if (offset >= 0) {
          const old = offset < ring.length
            ? ring[(cursor + offset) % ring.length]!
            : accepted[offset - ring.length]!;
          const oldKey = labelsFingerprint(old.seriesLabels);
          if (newest(oldKey) === old) {staged.set(oldKey, undefined);}
        }
        staged.set(key, value);
        accepted.push(value);
        exemplars[retained++] = value;
      }
      exemplars.length = retained;
    }
    return accepted;
  }
}
