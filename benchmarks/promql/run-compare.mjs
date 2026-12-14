import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = join(scriptDirectory, '..', '..');
const goDirectory = join(scriptDirectory, 'go');
const environment = {
  ...process.env,
  PROMQL_BENCH_TARGET_MS: process.env.PROMQL_BENCH_TARGET_MS ?? '75',
  PROMQL_BENCH_TRIALS: process.env.PROMQL_BENCH_TRIALS ?? '7',
};

function run(command, args, cwd, env = environment, parseJson = true) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {stdout += chunk;});
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on('error', reject);
    child.on('close', (status) => {
      if (status !== 0) {
        reject(
          new Error(
            `${command} failed with status ${status ?? 'unknown'}\n` +
              `${stderr}${stdout}`,
          ),
        );
        return;
      }
      if (!parseJson) {
        resolve(stdout);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(
          new Error(
            `Unable to parse ${command} benchmark output: ${String(error)}\n` +
              stdout,
          ),
        );
      }
    });
  });
}

function sameResult(left, right) {
  if (left.count !== right.count) {return false;}
  const tolerance = Math.max(1, Math.abs(left.sum), Math.abs(right.sum)) * 1e-8;
  return Math.abs(left.sum - right.sum) <= tolerance;
}

const temporaryDirectory = await mkdtemp(
  join(tmpdir(), 'prometheus-ts-promql-compare-'),
);
let goSourceDirectory = process.env.PROMETHEUS_GO_DIR;
try {
  if (!goSourceDirectory) {
    goSourceDirectory = join(temporaryDirectory, 'prometheus-go');
    await run('git', [
      'clone', '--filter=blob:none', '--depth=1', '--branch=v3.16.0',
      'https://github.com/prometheus/prometheus.git', goSourceDirectory,
    ], repositoryRoot, environment, false);
  }

  const modulePath = join(temporaryDirectory, 'benchmark.mod');
  const moduleContents = await readFile(join(goDirectory, 'go.mod'), 'utf8');
  await writeFile(
    modulePath,
    `${moduleContents}\nreplace github.com/prometheus/prometheus => ` +
      `${goSourceDirectory}\n`,
  );
  const goEnvironment = { ...environment, GOWORK: 'off' };
  const go = await run(
    'go',
    ['run', '-mod=mod', `-modfile=${modulePath}`, '.'],
    goDirectory,
    goEnvironment,
  );
  const typescript = await run(
    process.execPath,
    [
      join(repositoryRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      'benchmarks/promql/run-typescript.ts',
    ],
    repositoryRoot,
  );

  const configuredWorkloads = JSON.parse(
    await readFile(join(scriptDirectory, 'workloads.json'), 'utf8'),
  );
  const expectedCount = environment.PROMQL_BENCH_FILTER
    ? configuredWorkloads.filter((workload) =>
        workload.name.includes(environment.PROMQL_BENCH_FILTER),
      ).length
    : configuredWorkloads.length;
  if (
    expectedCount === 0 ||
    go.results.length !== expectedCount ||
    typescript.results.length !== expectedCount
  ) {
    throw new Error(
      `Expected ${expectedCount} workloads; Go=${go.results.length}, ` +
        `TypeScript=${typescript.results.length}`,
    );
  }

  const goByName = new Map(go.results.map((result) => [result.name, result]));
  const typescriptByName = new Map(
    typescript.results.map((result) => [result.name, result]),
  );
  const ratios = [];
  let wins = 0;

  process.stdout.write(`Workload${' '.repeat(24)}Go ms     TS ms    speedup\n`);
  for (const [name, goResult] of goByName) {
    const tsResult = typescriptByName.get(name);
    if (!tsResult) {throw new Error(`Missing TypeScript result for ${name}`);}
    if (!sameResult(goResult, tsResult)) {
      throw new Error(
        `Result mismatch for ${name}: Go count=${goResult.count} ` +
          `sum=${goResult.sum}; ` +
          `TypeScript count=${tsResult.count} sum=${tsResult.sum}`,
      );
    }
    const speedup = goResult.medianMs / tsResult.medianMs;
    ratios.push(speedup);
    if (speedup > 1) {wins += 1;}
    process.stdout.write(
      `${name.padEnd(32)}${goResult.medianMs.toFixed(3).padStart(7)}  ` +
        `${tsResult.medianMs.toFixed(3).padStart(7)}  ` +
          `${speedup.toFixed(2).padStart(7)}x\n`,
    );
  }

  const geometricMean = Math.exp(
    ratios.reduce((sum, ratio) => sum + Math.log(ratio), 0) / ratios.length,
  );
  process.stdout.write(`\nTypeScript wins: ${wins}/${ratios.length}\n`);
  process.stdout.write(
    `Geometric-mean speedup: ${geometricMean.toFixed(3)}x\n`,
  );
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
