import { cp, mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import { createSample } from '../src/model/sample.js';
import { FutureSampleError, TimeSeriesDatabase } from '../src/tsdb/index.js';
import {
  decodeNativeHistogramChunk,
  encodeNativeHistogramChunk,
} from '../src/tsdb/histogram-chunk.js';

const labels = (name: string, instance = 'a') =>
  normalizeLabels([
    { name: '__name__', value: name },
    { name: 'instance', value: instance },
  ]);
const sample = (
  name: string,
  timestamp: number,
  value: number,
  instance = 'a',
) => createSample({ labels: labels(name, instance), timestamp, value });
const match = (value: string) => [
  [{ name: '__name__', operator: '=' as const, value }],
];

test('drops future scrape samples and rejects future remote writes without advancing the head', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-future-'));
  const db = await TimeSeriesDatabase.open({ directory });
  try {
    const now = Date.now();
    const future = sample('clock_skew', now + 90 * 60_000, 1);
    await db.appendWithData(
      [future, sample('healthy', now, 2)],
      [],
      [],
      'scrape',
    );
    expect(db.stats().samples).toBe(1);
    await expect(db.append([future])).rejects.toBeInstanceOf(FutureSampleError);
    await db.append([sample('healthy', now + 1, 3)]);
    expect(db.stats().endTime).toBe(now + 1);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('recovers a legacy future WAL sample and keeps later restarts healthy', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-future-replay-'),
  );
  const now = Date.now();
  try {
    const legacy = await TimeSeriesDatabase.open({
      directory,
      maxFutureTimeMs: Number.MAX_SAFE_INTEGER,
    });
    await legacy.append([
      sample('healthy', now, 1),
      sample('clock_skew', now + 90 * 60_000, 2),
    ]);
    await legacy.close();
    const recovered = await TimeSeriesDatabase.open({ directory });
    expect(recovered.stats().endTime).toBe(now);
    await recovered.append([sample('healthy', now + 1, 3)]);
    await recovered.close();
    const reopened = await TimeSeriesDatabase.open({ directory });
    try {
      expect(
        reopened.selectRange(match('healthy')[0]!, {
          start: now,
          end: now + 1,
        })[0]?.samples,
      ).toMatchObject([{ value: 1 }, { value: 3 }]);
      expect(reopened.selectSeries(match('clock_skew')[0]!)).toHaveLength(0);
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('keeps subsequent writes and new series after deleting through the maximum timestamp', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-delete-scope-'),
  );
  let db = await TimeSeriesDatabase.open({
    directory,
    outOfOrderTimeWindowMs: 10_000,
  });
  try {
    await db.append([sample('requests', 1_000, 1)]);
    await db.exportBlock();
    await db.deleteSeries({
      matchers: match('requests'),
      start: 0,
      end: Number.MAX_SAFE_INTEGER,
    });
    await db.append([
      sample('requests', 2_000, 2),
      sample('requests', 1_500, 3, 'new'),
    ]);
    await db.cleanTombstones();
    await db.close();
    db = await TimeSeriesDatabase.open({
      directory,
      outOfOrderTimeWindowMs: 10_000,
    });
    const result = db.selectRange(match('requests')[0]!, {
      start: 0,
      end: 3_000,
    });
    expect(
      result.flatMap((series) => series.samples.map((entry) => entry.value)),
    ).toEqual(expect.arrayContaining([2, 3]));
    expect(result.flatMap((series) => series.samples)).toHaveLength(2);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('reads and writes Prometheus 3.17 histogram chunk fixtures', () => {
  const fixtures = JSON.parse(
    readFileSync(
      new URL(
        './fixtures/prometheus-3.17/histogram-chunks.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as Record<string, string>;
  for (const [name, hex] of Object.entries(fixtures)) {
    const encoding = name.endsWith('-integer') ? 2 : 3;
    const [decoded] = decodeNativeHistogramChunk(
      encoding,
      Buffer.from(hex, 'hex'),
      labels(name),
    );
    expect(decoded?.timestamp).toBe(1_700_000_000_000);
    expect(decoded?.histogram.customValues).toEqual(
      name.startsWith('custom') ? [-2, 0, 0.125, 1.5, 12345.6789] : [],
    );
    expect(encodeNativeHistogramChunk(decoded!).data.toString('hex')).toBe(hex);
  }
});

test('reads custom buckets written by the earlier chunk format', () => {
  const legacyChunk = Buffer.from([
    '00010000ee5c645580000000000000018f8fdf2ee90320735b98c7e287f8000',
    '62f3f95a002a4000000000000000944',
  ].join(''), 'hex');
  const [decoded] = decodeNativeHistogramChunk(
    2, legacyChunk, labels('legacy'),
  );
  expect(decoded?.histogram.customValues).toEqual([
    -2, 0, 0.125, 1.5, 12345.6789,
  ]);
});

test('opens a Prometheus 3.17 block with native histogram series', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'prometheus-ts-native-block-'),
  );
  try {
    await cp(
      new URL('./fixtures/prometheus-3.17/block', import.meta.url),
      join(directory, 'blocks'),
      { recursive: true },
    );
    const db = await TimeSeriesDatabase.open({ directory });
    try {
      const result = db.selectRawRange([], {
        start: 1_700_000_000_000,
        end: 1_700_000_002_000,
      });
      expect(result).toHaveLength(2);
      expect(result.map((series) => series.samples.length)).toEqual([3, 3]);
      expect(result[0]?.samples[0]).toMatchObject({
        kind: 'histogram',
        histogram: {
          schema: -53,
          customValues: [-2, 0, 0.125, 1.5, 12345.6789],
        },
      });
    } finally {
      await db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
