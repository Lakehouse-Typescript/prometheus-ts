import { expect, test } from 'vitest';
import {
  parseRemoteWriteQueueConfig,
} from '../src/config/config-remote-write-parsers.js';
import {
  parseBlockMeta,
} from '../src/tsdb/prometheus-block/meta-validation.js';

test.each([
  [{ max_shards: 257 }, 'max_shards must not exceed 256'],
  [{ min_shards: 3, max_shards: 2 }, 'min_shards must not exceed max_shards'],
  [{ shard_by_labels: 'job' }, 'shard_by_labels must be a sequence'],
  [{ shard_by_labels: [42] }, 'must be a non-empty string'],
  [{ shard_by_labels: [''] }, 'must be a non-empty string'],
  [{ shard_by_labels: ['\udc80'] }, 'Invalid label name'],
  [{ shard_by_labels: ['job', 'job'] }, 'contains duplicate label name'],
])('validates remote write queue settings %j', (config, message) => {
  expect(() => parseRemoteWriteQueueConfig(config, 'queue'))
    .toThrow(message);
});

const blockId = '01M9BH47982007ZE1E0YA4SYVA';
const parentId = '01M9BH47982007ZE1E0YA4SYVB';
const base = {
  ulid: blockId, minTime: 0, maxTime: 100, version: 1,
  stats: { numSamples: 2, numFloatSamples: 2 },
  compaction: { level: 1, sources: [] },
};

test.each([
  [{ stats: { numSamples: -1 } }, 'must be non-negative'],
  [{ stats: { numSamples: 2, numFloatSamples: 1 } }, 'do not add up'],
  [{ compaction: { level: 1, parents: 'parent' } },
    'parents must be a sequence'],
  [{ compaction: { level: 1, parents: [null] } }, 'must be an object'],
  [{ compaction: { level: 1, parents: [{ ulid: 'bad' }] } }, 'valid ULID'],
  [{ compaction: { level: 1, parents: [{ ulid: blockId }] } },
    'cannot be its own compaction parent'],
  [{ compaction: { level: 1, parents: [{
    ulid: parentId, minTime: 5, maxTime: 5,
  }] } }, 'maxTime must be greater than minTime'],
  [{ compaction: { level: 1, parents: [
    { ulid: parentId, minTime: 0, maxTime: 5 },
    { ulid: parentId, minTime: 5, maxTime: 10 },
  ] } }, 'Duplicate TSDB compaction parent'],
  [{ compaction: { level: 1, deletable: 'yes' } },
    'deletable must be a boolean'],
  [{ compaction: { level: 1, failed: 'yes' } }, 'failed must be a boolean'],
  [{ compaction: { level: 1, hints: [1] } }, 'hints must be a sequence'],
])('validates block metadata %j', (changes, message) => {
  expect(() => parseBlockMeta({ ...base, ...changes })).toThrow(message);
});

test('preserves valid compaction metadata and sorts shard labels', () => {
  const parent = { ulid: parentId, minTime: 0, maxTime: 50 };
  const result = parseBlockMeta({ ...base, compaction: {
    level: 2, sources: [parentId], parents: [parent],
    deletable: true, failed: true, hints: ['from-out-of-order'],
  } });
  expect(result.compaction).toMatchObject({ parents: [parent],
    deletable: true, failed: true, hints: ['from-out-of-order'] });
  const queue = { shard_by_labels: ['zone', 'job'] };
  expect(parseRemoteWriteQueueConfig(queue, 'queue'))
    .toMatchObject({ shardByLabels: ['job', 'zone'] });
});
