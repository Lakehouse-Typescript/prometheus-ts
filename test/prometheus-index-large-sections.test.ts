import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { normalizeLabels } from '../src/model/labels.js';
import {
  readBlockToc, readIndexSymbols,
} from '../src/tsdb/prometheus-block/index-reading.js';
import {
  verifyIndexPostings,
} from '../src/tsdb/prometheus-block/index-postings.js';
import { writeIndex } from '../src/tsdb/prometheus-block/index-writing.js';

test('round trips indexes with large symbol and postings tables', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-large-index-'));
  const path = join(directory, 'index');
  const suffix = 'x'.repeat(8_192);
  const series = Array.from({ length: 520 }, (_, index) => {
    const labels = normalizeLabels([
      { name: '__name__', value: 'requests' },
      {
        name: 'instance', value: `${String(index).padStart(4, '0')}${suffix}`,
      },
    ]);
    return { labels, indexLabels: labels };
  });
  try {
    await writeIndex(series, series.map(() => []), path);
    const file = await open(path, 'r');
    try {
      const toc = await readBlockToc(file, (await file.stat()).size);
      const symbols = await readIndexSymbols(file, toc);
      expect(symbols).toContain(series[0]!.labels[1]!.value);
      expect(symbols).toContain(series.at(-1)!.labels[1]!.value);
      const postings = await verifyIndexPostings(file, toc);
      expect(postings.entryCount).toBe(series.length + 2);
    } finally {
      await file.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
