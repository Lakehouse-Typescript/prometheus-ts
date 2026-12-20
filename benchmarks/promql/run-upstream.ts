import { runFile } from './upstream-suite.js';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(
  await readFile(new URL('./upstream-manifest.json', import.meta.url), 'utf8'),
) as Record<string, readonly string[]>;
const directory =
  process.env.PROMQL_UPSTREAM_DIR ??
  fileURLToPath(new URL(
    '../../test/fixtures/promql-upstream-v3.16.0/', import.meta.url,
  ));

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fixture(name: string, hash: string): Promise<string> {
  const path = join(directory, name);
  const bytes = await readFile(path).catch(() => undefined);
  if (!bytes || digest(bytes) !== hash) {
    throw new Error(`Missing or changed upstream fixture ${name}`);
  }
  return bytes.toString('utf8');
}

let passed = 0;
const failures: string[] = [];
for (const [name, hash] of Object.entries(manifest)) {
  if (
    process.env.PROMQL_UPSTREAM_FILTER &&
    !name.includes(process.env.PROMQL_UPSTREAM_FILTER)
  ) {
    continue;
  }
  const result = await runFile(name, await fixture(name, hash.join('')));
  passed += result.passed;
  failures.push(...result.failures);
  console.log(
    `${name}: ${result.passed} passed, ${result.failures.length} failed`,
  );
}
console.log(`${passed} passed, ${failures.length} failures`);
const baseline = JSON.parse(
  await readFile(new URL('./upstream-baseline.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const observed = new Set<string>();
const regressions: string[] = [];
for (const failure of failures) {
  const key = /^[^\s]+:\d+/u.exec(failure)?.[0];
  if (!key) {
    throw new Error(`Invalid failure identifier: ${failure}`);
  }
  observed.add(key);
  const fingerprint = createHash('sha256').update(failure).digest('hex');
  if (baseline[key] !== fingerprint.slice(0, 16)) {
    regressions.push(failure);
  }
}
if (passed + failures.length === 0) {
  throw new Error('No queries selected');
}
const resolved = Object.keys(baseline).filter(
  (key) =>
    !observed.has(key) &&
    (!process.env.PROMQL_UPSTREAM_FILTER ||
      key.includes(process.env.PROMQL_UPSTREAM_FILTER)),
);
console.log(
  `${failures.length - regressions.length} known failures, ` +
    `${regressions.length} regressions, ${resolved.length} resolved`,
);
if (process.env.PROMQL_UPSTREAM_REPORT) {
  await writeFile(
    process.env.PROMQL_UPSTREAM_REPORT,
    JSON.stringify(failures, null, 2) + '\n',
  );
}
const reported = process.env.PROMQL_UPSTREAM_STRICT ? failures : regressions;
for (const failure of reported.slice(0, 50)) {
  console.error(failure);
}
if (reported.length > 0) {
  process.exitCode = 1;
}
