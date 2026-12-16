import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PromQLQueryEngine } from '../../src/promql/engine.js';
import { compareResult } from './upstream-compare.js';
import { loadSamples, milliseconds } from './upstream-fixture.js';
import { UpstreamStorage } from './upstream-storage.js';

const execute = promisify(execFile);
const version = 'v3.16.0';
const manifest = JSON.parse(
  await readFile(new URL('./upstream-manifest.json', import.meta.url), 'utf8'),
) as Record<string, readonly string[]>;
const directory =
  process.env.PROMQL_UPSTREAM_DIR ??
  join(tmpdir(), `prometheus-ts-promql-${version}`);
await mkdir(directory, { recursive: true });

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fixture(name: string, hash: string): Promise<string> {
  const path = join(directory, name);
  let bytes = await readFile(path).catch(() => undefined);
  if (!bytes || digest(bytes) !== hash) {
    if (process.env.PROMQL_UPSTREAM_DIR) {
      throw new Error(`Missing or changed upstream fixture ${name}`);
    }
    const base = 'https://raw.githubusercontent.com/prometheus/prometheus';
    const url = `${base}/${version}` + `/promql/promqltest/testdata/${name}`;
    const response = await execute('curl', ['-fsSL', '--retry', '3', url], {
      encoding: 'buffer',
      maxBuffer: 2 * 1024 * 1024,
    });
    bytes = response.stdout;
    if (digest(bytes) !== hash) {
      throw new Error(`Invalid checksum for ${name}`);
    }
    await writeFile(path, bytes);
  }
  return bytes.toString('utf8');
}

function commands(source: string) {
  const lines = source.split('\n');
  const result: { line: number; command: string; body: string[] }[] = [];
  let current: (typeof result)[number] | undefined;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.startsWith('#')) {
      current = undefined;
      continue;
    }
    if (!line) {
      current = undefined;
      continue;
    }
    if (/^(?:clear$|load(?:_with_nhcb)?\s|eval(?:_|\s))/u.test(raw)) {
      current = { line: index + 1, command: line, body: [] };
      result.push(current);
      continue;
    }
    if (!current) {
      current = { line: index + 1, command: line, body: [] };
      result.push(current);
    } else {
      current.body.push(line);
    }
  }
  return result;
}

function runFile(name: string, source: string) {
  let storage = new UpstreamStorage();
  let engine = createEngine(storage);
  let passed = 0;
  const failures: string[] = [];
  for (const { line, command, body } of commands(source)) {
    try {
      if (command === 'clear') {
        storage = new UpstreamStorage();
        engine = createEngine(storage);
        continue;
      }
      const load = /^load(_with_nhcb)?\s+(\S+)$/u.exec(command);
      if (load) {
        for (const sample of loadSamples(
          body,
          milliseconds(load[2]!),
          load[1] !== undefined,
        )) {
          storage.add(sample);
        }
        storage.finishLoad();
        continue;
      }
      const instantPattern =
        /^eval(?:_(fail|warn|ordered|info))? instant at (\S+) (.+)$/u;
      const instant = instantPattern.exec(command);
      const rangePattern = new RegExp(
        String.raw`^eval(?:_(fail|warn|info))? range from (\S+)` +
          String.raw` to (\S+) step (\S+) (.+)$`,
        'u',
      );
      const range = rangePattern.exec(command);
      if (!instant && !range) {
        throw new Error('Unknown command');
      }
      const mode = instant?.[1] ?? range?.[1];
      const annotations: { level: string; message: string }[] = [];
      const options = {
        useStartTimestamps: true,
        onAnnotation: (annotation: { level: string; message: string }) => {
          annotations.push(annotation);
        },
      };
      const expectFailure =
        mode === 'fail' ||
        body.some((line) => /^expect fail(?:\s|$)/u.test(line));
      if (expectFailure) {
        let failure: unknown;
        try {
          if (instant) {
            engine.evaluate(instant[3]!, milliseconds(instant[2]!), options);
          } else if (range) {
            engine.evaluateRange(
              range[5]!,
              milliseconds(range[2]!),
              milliseconds(range[3]!),
              milliseconds(range[4]!),
              options,
            );
          }
        } catch (error) {
          failure = error;
        }
        if (!failure) {
          throw new Error('Expected query to fail');
        }
        const message = String(
          failure instanceof Error ? failure.message : failure,
        );
        for (const line of body) {
          const pattern = new RegExp(
            String.raw`^(?:expect fail (msg|regex):` +
              String.raw`|expected_fail_(message|regexp)\s+)(.+)$`,
            'u',
          );
          const expected = pattern.exec(line);
          if (!expected) {
            continue;
          }
          const regex = expected[1] === 'regex' || expected[2] === 'regexp';
          const target = expected[3]!.trim();
          if (
            regex ? !new RegExp(target, 'u').test(message) : target !== message
          ) {
            throw new Error(`Unexpected failure: ${message}`);
          }
        }
      } else {
        const start = milliseconds(instant?.[2] ?? range![2]!);
        const step = range ? milliseconds(range[4]!) : 1;
        const result = instant
          ? engine.evaluate(instant[3]!, start, options)
          : engine.evaluateRange(
              range![5]!,
              start,
              milliseconds(range![3]!),
              step,
              options,
            );
        const levels = annotations.map((annotation) => annotation.level);
        if (mode === 'warn' && !levels.includes('warning')) {
          throw new Error(`Expected ${mode} annotation`);
        }
        if (mode === 'info' && !levels.includes('info')) {
          throw new Error(`Expected ${mode} annotation`);
        }
        for (const [name, level] of [
          ['warn', 'warning'],
          ['info', 'info'],
        ]) {
          if (body.includes(`expect no_${name}`) && levels.includes(level!)) {
            throw new Error(`Unexpected ${name} annotation`);
          }
          const expectations = body.filter((line) =>
            new RegExp(`^expect ${name}(?:\\s|$)`, 'u').test(line),
          );
          if (expectations.length && !levels.includes(level!)) {
            throw new Error(`Expected ${name} annotation`);
          }
          for (const expectation of expectations) {
            const match = / (msg|regex):\s*(.+)$/u.exec(expectation);
            if (!match) {
              continue;
            }
            const messages = annotations.filter((item) => item.level === level);
            const found = messages.some(({ message }) => {
              if (match[1] === 'regex') {
                return new RegExp(match[2]!, 'u').test(message);
              }
              return message === match[2];
            });
            if (!found) {
              throw new Error(`Expected ${name} message`);
            }
          }
        }
        compareResult(result, body, start, step, mode === 'ordered');
      }
      passed += 1;
    } catch (error) {
      if (command.startsWith('load')) {
        throw error;
      }
      const query = command.slice(0, 100);
      failures.push(`${name}:${line} ${query} — ${String(error)}`);
    }
  }
  return { passed, failures };
}

function createEngine(storage: UpstreamStorage): PromQLQueryEngine {
  return new PromQLQueryEngine(storage, {
    enableExperimentalFunctions: true,
    enableUnquotedUTF8Names: true,
    enablePromQLBinopFillModifiers: true,
    enableTypeAndUnitLabels: true,
    enableDelayedNameRemoval: true,
  });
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
  const result = runFile(name, await fixture(name, hash.join('')));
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
