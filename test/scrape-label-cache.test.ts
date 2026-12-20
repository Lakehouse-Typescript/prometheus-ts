import { expect, test } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import type { Label } from '../src/model/labels.js';
import { ScrapeManager } from '../src/scrape/manager.js';
import { createTargetLists, type Target } from '../src/scrape/targets.js';

test('bounds label caches and evicts the least recently used target', () => {
  const config = parsePrometheusConfig({ scrape_configs: [{
    job_name: 'services', static_configs: [{
      targets: ['a:80', 'b:80', 'c:80', 'd:80', 'e:80'],
    }],
  }] });
  const targets = createTargetLists(config).activeTargets;
  const manager = new ScrapeManager(config, { append: async () => undefined });
  const cache = manager as unknown as {
    targetLabelCache(target: Target): Map<string, readonly Label[] | null>;
    cacheTargetLabels(
      target: Target, cache: Map<string, readonly Label[] | null>,
      key: string, labels: readonly Label[] | null,
    ): void;
  };
  const original = targets.slice(0, 4).map((target) => {
    const labels = cache.targetLabelCache(target);
    for (let index = 0; index < 16_385; index += 1) {
      cache.cacheTargetLabels(target, labels, String(index), null);
    }
    expect(labels.size).toBe(16_384);
    return labels;
  });
  expect(cache.targetLabelCache(targets[0]!)).toBe(original[0]);
  const fifth = cache.targetLabelCache(targets[4]!);
  cache.cacheTargetLabels(targets[4]!, fifth, 'new', null);
  expect(cache.targetLabelCache(targets[1]!)).not.toBe(original[1]);
  expect(cache.targetLabelCache(targets[0]!)).toBe(original[0]);
});
