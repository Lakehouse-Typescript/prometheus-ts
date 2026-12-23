import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { runFile } from '../benchmarks/promql/upstream-suite.js';

const benchmarkDirectory = new URL('../benchmarks/promql/', import.meta.url);
const fixtureDirectory = new URL(
  './fixtures/promql-upstream-v3.17.0/', import.meta.url,
);
const manifest = JSON.parse(await readFile(
  new URL('upstream-manifest.json', benchmarkDirectory), 'utf8',
)) as Record<string, readonly string[]>;
const baseline = JSON.parse(await readFile(
  new URL('upstream-baseline.json', benchmarkDirectory), 'utf8',
)) as Record<string, string>;

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

const cases = Object.entries(manifest).flatMap(([name, hash]) =>
  (['sync', 'async'] as const).map((execution) => ({ name, hash, execution })));

test.each(cases)('matches upstream $name in $execution mode', async ({
  name, hash, execution,
}) => {
  const bytes = await readFile(new URL(name, fixtureDirectory));
  expect(sha256(bytes), name).toBe(hash.join(''));
  const { passed, failures } = await runFile(
    name, bytes.toString('utf8'), execution,
  );
  expect(passed, name).toBeGreaterThan(0);
  for (const failure of failures) {
    const key = /^[^\s]+:\d+/u.exec(failure)?.[0];
    expect(key, failure).toBeDefined();
    expect(sha256(failure).slice(0, 16), failure).toBe(baseline[key!]);
  }
}, 120_000);
