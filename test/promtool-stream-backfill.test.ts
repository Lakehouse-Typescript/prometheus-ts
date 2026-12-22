import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createBlocksFromOpenMetrics,
  createBlocksFromOpenMetricsStream,
} from '../src/promtool/openmetrics-import.js';
import { readTsdbDumpData } from '../src/promtool/tsdb-dump.js';

const directories: string[] = [];
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'prometheus-stream-test-'));
  directories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function* pieces(text: string, size = 17): AsyncGenerator<Uint8Array> {
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length; offset += size) {
    yield bytes.subarray(offset, offset + size);
  }
}

describe('streamed OpenMetrics backfill', () => {
  test('matches the in-memory importer with unsorted, multi-block and created samples', async () => {
    const original = await directory();
    const streamed = await directory();
    const samples = Array.from(
      { length: 300 },
      (_, index) =>
        `requests_total{job="é𐀀"} ${index} ${1_700_000_299 - index}`,
    );
    const input = [
      ...samples,
      'requests_created{job="é𐀀"} 1699999900 1700000000',
      'requests_total{job="é𐀀"} 0 1700000299',
      'other{job="x\0y"} -0 1700010000 # {trace_id="abc"} 1 1700010000',
      'other{job="x"} NaN 1700010000',
      '# TYPE requests counter',
      '# HELP requests Requests',
      '# EOF',
      '',
    ].join('\n');
    const labels = [{ name: 'cluster', value: 'west' }];
    const expected = await createBlocksFromOpenMetrics(
      input,
      original,
      labels,
    );
    const result = await createBlocksFromOpenMetricsStream(
      pieces(input, 7),
      streamed,
      labels,
    );
    expect(result).toMatchObject({
      importedSamples: expected.importedSamples,
      importedExemplars: expected.importedExemplars,
      importedMetadataFamilies: expected.importedMetadataFamilies,
    });
    expect(
      result.blocks.map(({ numSamples, numSeries }) => [
        numSamples,
        numSeries,
      ]),
    ).toEqual(
      expected.blocks.map(({ numSamples, numSeries }) => [
        numSamples,
        numSeries,
      ]),
    );
    expect(await readTsdbDumpData({ path: streamed })).toEqual(
      await readTsdbDumpData({ path: original }),
    );
  });

  test('matches OpenMetrics 2 composite expansion and metadata', async () => {
    const original = await directory();
    const streamed = await directory();
    const input = [
      '# TYPE latency histogram',
      'latency {count:2,sum:3,bucket:[1:1,+Inf:2]} 1700000100',
      '# EOF',
    ].join('\n');
    await createBlocksFromOpenMetrics(input, original, [], {
      enableOpenMetrics2: true,
    });
    await createBlocksFromOpenMetricsStream(pieces(input), streamed, [], {
      enableOpenMetrics2: true,
    });
    expect(await readTsdbDumpData({ path: streamed })).toEqual(
      await readTsdbDumpData({ path: original }),
    );
  });

  test('rejects conflicting samples after label overrides and removes previously written blocks', async () => {
    const path = await directory();
    const input = [
      'metric{job="a"} 1 1700000000',
      'metric{job="a"} 1 1700010000',
      'metric{job="b"} 2 1700010000',
      '# EOF',
    ].join('\n');
    await expect(
      createBlocksFromOpenMetricsStream(pieces(input), path, [
        { name: 'job', value: 'merged' },
      ]),
    ).rejects.toThrow('contains conflicting samples');
    expect(await readdir(join(path, 'blocks'))).toEqual([]);
  });

  test('preserves created timestamp validation and rejects incomplete or cancelled input', async () => {
    const path = await directory();
    const duplicate = [
      '# TYPE requests counter',
      'requests_created 1 1700000000',
      'requests_created 2 1700000001',
      '# EOF',
    ].join('\n');
    await expect(
      createBlocksFromOpenMetricsStream(pieces(duplicate), path),
    ).rejects.toThrow('more than one created timestamp');
    const exemplar = [
      '# TYPE requests counter',
      'requests_created 1 1700000000 # {trace_id="a"} 1',
      '# EOF',
    ].join('\n');
    await expect(
      createBlocksFromOpenMetricsStream(pieces(exemplar), path),
    ).rejects.toThrow('Exemplars are not allowed');
    await expect(
      createBlocksFromOpenMetricsStream(pieces('metric 1 1700000000'), path),
    ).rejects.toThrow('# EOF');
    const controller = new AbortController();
    controller.abort();
    await expect(
      createBlocksFromOpenMetricsStream(pieces('# EOF'), path, [], {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await readdir(path)).toEqual([]);
  });

  test('accepts empty input and streams without a trailing newline', async () => {
    const path = await directory();
    await expect(
      createBlocksFromOpenMetricsStream(pieces('# EOF'), path),
    ).resolves.toMatchObject({ blocks: [], importedSamples: 0 });
    await expect(
      createBlocksFromOpenMetricsStream(pieces('metric 1 1\n# EOF'), path),
    ).resolves.toMatchObject({ importedSamples: 1 });
  });
});
