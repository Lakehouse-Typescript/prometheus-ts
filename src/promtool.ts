#!/usr/bin/env node
import { createReadStream, realpathSync } from 'node:fs';
import {
  openMetrics2FeatureArguments,
  openMetricsImportArguments,
  positionalArguments,
  ruleCheckFeatureArguments,
  ruleTestArguments,
  serviceDiscoveryArguments,
  tsdbAnalyzeArguments,
  tsdbDumpArguments,
  tsdbListArguments,
} from './promtool/arguments.js';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { loadPrometheusConfig } from './config/index.js';
import { parsePrometheusText } from './exposition/prometheus-text.js';
import { parseOpenMetrics2 } from './exposition/openmetrics2.js';
import { loadRuleGroups, resolveRuleFiles } from './rules/parser.js';
import { loadPrometheusWebConfig } from './server/web-config.js';
import { runRuleTestFiles } from './promtool/rule-tests.js';
import {
  analyzeTsdbBlock,
  formatTsdbAnalyze,
  type TsdbAnalyzeResult,
} from './promtool/tsdb-analyze.js';
import {
  formatTsdbDump,
  formatTsdbDumpOpenMetrics,
  formatTsdbDumpOpenMetrics2,
  readTsdbDumpData,
  readTsdbDumpSeries,
} from './promtool/tsdb-dump.js';
import {
  createBlocksFromOpenMetricsStream,
} from './promtool/openmetrics-import.js';
import { formatTsdbBlockList, listTsdbBlocks } from './promtool/tsdb.js';
import { PROMETHEUS_TS_VERSION } from './version.js';
import { pathToFileURL } from 'node:url';

function help(): void {
  process.stdout.write(
    'promtool ' +
      `${PROMETHEUS_TS_VERSION}` +
      '\n\nUsage: promtool <command> [options]\n' +
      '  -h, --help  Show this help\n' +
      '  --version   Print the installed version\n' +
      '\nCommands:\n  promtool check config ' +
      '[FILE] [--enable-feature=openmetrics2]\n' +
      '  promtool check service-discovery ' +
      'CONFIG JOB [--timeout DURATION] ' +
      '[--enable-feature=openmetrics2]\n  ' +
      'promtool check web-config FILE\n  ' +
      'promtool check rules FILE... ' +
      '[--ignore-unknown-fields]\n  promtool ' +
      'check metrics [FILE|-] ' +
      '[--enable-feature=openmetrics2]\n  ' +
      'promtool test rules FILE... [--run ' +
      'REGEX] [--debug] [--ignore-unknown-fie' +
      'lds]\n  promtool tsdb list [PATH] ' +
      '[--human-readable] [--json]\n  promtool ' +
      'tsdb analyze [PATH] [BLOCK_ULID] ' +
      '[--limit N] [--match SELECTOR] ' +
      '[--extended] [--json]\n  promtool tsdb ' +
      'dump [PATH] [--min-time MS] ' +
      '[--max-time MS] [--match SELECTOR...] ' +
      '[--format prom|seriesjson]\n  promtool ' +
      'tsdb dump-openmetrics [PATH] ' +
      '[--min-time MS] [--max-time MS] ' +
      '[--match SELECTOR...] ' +
      '[--enable-feature=openmetrics2]\n  ' +
      'promtool tsdb create-blocks-from ' +
      'openmetrics INPUT [OUTPUT_DIR] ' +
      '[--label NAME=VALUE...] ' +
      '[--human-readable] [--quiet]\n  ' +
      'promtool query instant QUERY [--server ' +
      'URL]\n  promtool query range QUERY ' +
      'START END STEP [--server URL]\n',
  );
  process.stdout.write(
    '  --enable-feature=promql-unquoted-utf8-names  ' +
      'Print Unicode and dotted PromQL names as identifiers\n',
  );
  process.stdout.write(
    '  --enable-feature=promql-delayed-name' +
      '-removal  Preserve metric names during ' +
      'rule test evaluation\n',
  );
  process.stdout.write(
    '  --enable-feature=promql-native-histo' +
      'grams-as-classic  Project NHCB ' +
      'histograms into classic series during ' +
      'rule tests\n',
  );
  process.stdout.write(
    '  --enable-feature=concurrent-rule-eva' +
      'l         Evaluate independent rules ' +
      'concurrently during rule tests\n',
  );
  process.stdout.write(
    '  --enable-feature=openmetrics2        ' +
      '           Parse OpenMetrics 2.0 input ' +
      'and emit OM2 TSDB dumps\n' +
      '\nExamples:\n' +
      '  promtool check config prometheus.yml\n' +
      '  promtool query instant up --server http://localhost:9090\n',
  );
}

function optionValue(
  args: readonly string[],
  name: string,
  fallback: string,
): string {
  const inline = args.find((argument) => argument?.startsWith(`--${name}=`));
  if (inline) {
    return inline.slice(name.length + 3);
  }
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
}

async function readInput(path: string): Promise<string> {
  if (path !== '-') {
    return readFile(path, 'utf8');
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function runCheckConfig(rest: readonly string[]): Promise<void> {
  const featureOptions = ruleCheckFeatureArguments(rest, 'Config check', true);
  const paths = featureOptions.arguments.filter(
    (argument) => !argument.startsWith('--'),
  );
  if (paths.length === 0) {
    paths.push('prometheus.yml');
  }
  const errors: Error[] = [];
  for (const path of paths) {
    try {
      const config = await loadPrometheusConfig(path, {
        enableOpenMetrics2: featureOptions.enableOpenMetrics2,
      });
      const ruleFiles = await resolveRuleFiles(
        dirname(resolve(path)), config.ruleFiles,
      );
      await loadRuleGroups(ruleFiles, config.evaluationIntervalMs, {
        defaultQueryOffsetMs: config.ruleQueryOffsetMs,
        allowUnquotedUTF8Names: featureOptions.allowUnquotedUTF8Names,
        enableExperimentalFunctions: featureOptions.enableExperimentalFunctions,
        enableBinopFillModifiers: featureOptions.enableBinopFillModifiers,
      });
      process.stdout.write(
        `SUCCESS: ${path} contains ` +
          `${config.scrapeConfigs.length} scrape job(s).\n`,
      );
    } catch (error) {
      errors.push(
        new Error(
          `${path}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        ),
      );
    }
  }
  if (errors.length > 0) {
    throw new Error(errors.map((error) => error.message).join('\n'));
  }
}

async function runCheckServiceDiscovery(
  rest: readonly string[],
): Promise<void> {
  const featureOptions = openMetrics2FeatureArguments(
    rest,
    'Service discovery',
  );
  const { configPath, jobName, timeoutMs } = serviceDiscoveryArguments(
    featureOptions.arguments,
  );
  const config = await loadPrometheusConfig(configPath, {
    enableOpenMetrics2: featureOptions.enabled,
  });
  const { checkServiceDiscovery } = await import('./discovery/check.js');
  const result = await checkServiceDiscovery(
    config,
    jobName,
    dirname(resolve(configPath)),
    timeoutMs,
  );
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function runCheckMetrics(rest: readonly string[]): Promise<void> {
  const featureOptions = openMetrics2FeatureArguments(rest, 'Metrics check');
  const path =
    featureOptions.arguments.find((argument) => !argument.startsWith('--')) ??
    '-';
  const source = await readInput(path);
  const timestamp = Date.now();
  const samples = featureOptions.enabled
    ? parseOpenMetrics2(source, {
        timestamp,
        scrapeNativeHistograms: true,
        alwaysScrapeClassicHistograms: true,
      }).samples
    : parsePrometheusText(source, { timestamp });
  process.stdout.write(`SUCCESS: parsed ${samples.length} sample(s).\n`);
}

async function runCheckWebConfig(rest: readonly string[]): Promise<void> {
  const path = rest.find((argument) => !argument.startsWith('--'));
  if (!path) {
    throw new TypeError('A web configuration file is required');
  }
  const config = await loadPrometheusWebConfig(path);
  const features = [
    config.tlsEnabled ? 'TLS' : undefined,
    Object.keys(config.basicAuthUsers).length > 0 ? 'Basic Auth' : undefined,
    config.rateLimit.intervalMs > 0 ? 'rate limiting' : undefined,
  ].filter((feature): feature is string => feature !== undefined);
  process.stdout.write(
    'SUCCESS: ' +
      `${path}` +
      ' web config is valid' +
      `${features.length ? ` (${features.join(', ')})` : ''}` +
      '.\n',
  );
}

async function runCheckRules(rest: readonly string[]): Promise<void> {
  const featureOptions = ruleCheckFeatureArguments(rest, 'Rule check');
  const patterns = featureOptions.arguments.filter(
    (argument) => !argument.startsWith('--'),
  );
  if (patterns.length === 0) {
    throw new TypeError('At least one rule file is required');
  }
  const files = await resolveRuleFiles(process.cwd(), patterns);
  if (files.length === 0) {
    throw new TypeError('No rule files matched the supplied patterns');
  }
  const groups = await loadRuleGroups(files, 60_000, {
    ignoreUnknownFields: featureOptions.arguments.includes(
      '--ignore-unknown-fields',
    ),
    allowUnquotedUTF8Names: featureOptions.allowUnquotedUTF8Names,
    enableExperimentalFunctions: featureOptions.enableExperimentalFunctions,
    enableBinopFillModifiers: featureOptions.enableBinopFillModifiers,
  });
  process.stdout.write(
    'SUCCESS: loaded ' +
      `${groups.length}` +
      ' rule group(s) from ' +
      `${files.length}` +
      ' file(s).\n',
  );
}

async function runRuleTests(rest: readonly string[]): Promise<void> {
  const options = ruleTestArguments(rest);
  if (options.files.length === 0) {
    throw new TypeError('At least one rule test file is required');
  }
  const results = await runRuleTestFiles(options.files, {
    debug: options.debug,
    run: options.runPatterns,
    ignoreUnknownFields: options.ignoreUnknownFields,
    allowUnquotedUTF8Names: options.allowUnquotedUTF8Names,
    enableDelayedNameRemoval: options.enableDelayedNameRemoval,
    enableNativeHistogramsAsClassic: options.enableNativeHistogramsAsClassic,
    enableConcurrentRuleEval: options.enableConcurrentRuleEval,
    enableExperimentalFunctions: options.enableExperimentalFunctions,
    enableBinopFillModifiers: options.enableBinopFillModifiers,
  });
  const testsRun = results.reduce(
    (total, result) => total + result.testsRun,
    0,
  );
  if (options.runPatterns.length > 0 && testsRun === 0) {
    throw new TypeError('--run did not match any rule test groups');
  }
  const failures = results.flatMap((result) =>
    result.failures.map((failure) => `${result.file}: ${failure}`),
  );
  for (const failure of failures) {
    process.stderr.write(`FAIL: ${failure}\n`);
  }
  if (failures.length > 0) {
    process.stdout.write(
      'FAIL: ' +
        `${failures.length}` +
        ' failure(s) across ' +
        `${testsRun}` +
        ' rule test group(s).\n',
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(`SUCCESS: ${testsRun} rule test group(s) passed.\n`);
  }
}

async function runTsdbList(rest: readonly string[]): Promise<void> {
  const options = tsdbListArguments(rest);
  const blocks = await listTsdbBlocks(options.path);
  process.stdout.write(
    options.json
      ? `${JSON.stringify(blocks, null, 2)}\n`
      : `${formatTsdbBlockList(blocks, options.humanReadable)}\n`,
  );
}

async function runTsdbAnalyze(rest: readonly string[]): Promise<void> {
  const options = tsdbAnalyzeArguments(rest);
  const result: TsdbAnalyzeResult = await analyzeTsdbBlock(options);
  process.stdout.write(
    options.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : `${formatTsdbAnalyze(result)}\n`,
  );
}

async function runTsdbDump(rest: readonly string[]): Promise<void> {
  const options = tsdbDumpArguments(rest);
  const series = await readTsdbDumpSeries(options);
  const output = formatTsdbDump(series, options.format);
  if (output.length > 0) {
    process.stdout.write(`${output}\n`);
  }
}

async function runTsdbDumpOpenMetrics(rest: readonly string[]): Promise<void> {
  const options = tsdbDumpArguments(rest, true);
  const data = await readTsdbDumpData(options);
  process.stdout.write(
    `${
      options.enableOpenMetrics2
        ? formatTsdbDumpOpenMetrics2(data)
        : formatTsdbDumpOpenMetrics(data)
    }\n`,
  );
}

async function runTsdbCreateBlocks(rest: readonly string[]): Promise<void> {
  if (rest[0] !== 'openmetrics') {
    throw new TypeError(
      'TSDB create-blocks-from currently requires the openmetrics format',
    );
  }
  const featureOptions = openMetrics2FeatureArguments(
    rest.slice(1),
    'OpenMetrics import',
  );
  const options = openMetricsImportArguments(featureOptions.arguments);
  const source = options.input === '-' ? process.stdin : (async function* () {
    yield* createReadStream(options.input);
  })();
  const result = await createBlocksFromOpenMetricsStream(
    source,
    options.outputDirectory,
    options.labels,
    {
      enableOpenMetrics2: featureOptions.enabled,
    },
  );
  if (!options.quiet) {
    if (result.blocks.length > 0) {
      process.stdout.write(
        `${formatTsdbBlockList(result.blocks, options.humanReadable)}\n`,
      );
    }
    process.stdout.write(
      'Created ' +
        `${result.blocks.length}` +
        ' block(s) with ' +
        `${result.importedSamples}` +
        ' sample(s), ' +
        `${result.importedExemplars}` +
        ' exemplar(s), and ' +
        `${result.importedMetadataFamilies}` +
        ' metadata family/families in ' +
        `${options.outputDirectory}` +
        '.\n',
    );
  }
}

async function runQuery(
  rest: readonly string[],
  subcommand: 'instant' | 'range',
): Promise<void> {
  const server = optionValue(rest, 'server', 'http://127.0.0.1:9090').replace(
    /\/$/u,
    '',
  );
  const values = positionalArguments(rest);
  const parameters = new URLSearchParams();
  const query = values[0];
  if (!query) {
    throw new TypeError('A PromQL query is required');
  }
  parameters.set('query', query);
  let endpoint = '/api/v1/query';
  if (subcommand === 'range') {
    const [start, end, step] = values.slice(1);
    if (!start || !end || !step) {
      throw new TypeError('Range queries require START END STEP');
    }
    endpoint = '/api/v1/query_range';
    parameters.set('start', start);
    parameters.set('end', end);
    parameters.set('step', step);
  }
  const response = await fetch(`${server}${endpoint}?${parameters}`);
  const body = await response.text();
  process.stdout.write(`${JSON.stringify(JSON.parse(body), null, 2)}\n`);
  if (!response.ok) {
    process.exitCode = 1;
  }
}

async function handleCheckCommand(
  subcommand: string | undefined,
  rest: readonly string[],
): Promise<boolean> {
  switch (subcommand) {
    case 'config':
      await runCheckConfig(rest);
      return true;
    case 'service-discovery':
      await runCheckServiceDiscovery(rest);
      return true;
    case 'metrics':
      await runCheckMetrics(rest);
      return true;
    case 'web-config':
      await runCheckWebConfig(rest);
      return true;
    case 'rules':
      await runCheckRules(rest);
      return true;
    default:
      return false;
  }
}

async function handleTestCommand(
  subcommand: string | undefined,
  rest: readonly string[],
): Promise<boolean> {
  if (subcommand !== 'rules') {
    return false;
  }
  await runRuleTests(rest);
  return true;
}

async function handleTsdbCommand(
  subcommand: string | undefined,
  rest: readonly string[],
): Promise<boolean> {
  switch (subcommand) {
    case 'list':
      await runTsdbList(rest);
      return true;
    case 'analyze':
      await runTsdbAnalyze(rest);
      return true;
    case 'dump':
      await runTsdbDump(rest);
      return true;
    case 'dump-openmetrics':
      await runTsdbDumpOpenMetrics(rest);
      return true;
    case 'create-blocks-from':
      await runTsdbCreateBlocks(rest);
      return true;
    default:
      return false;
  }
}

async function handleQueryCommand(
  subcommand: string | undefined,
  rest: readonly string[],
): Promise<boolean> {
  if (subcommand !== 'instant' && subcommand !== 'range') {
    return false;
  }
  await runQuery(rest, subcommand);
  return true;
}

export async function runPromtool(args: readonly string[]): Promise<void> {
  const [command, subcommand, ...rest] = args;
  if (
    !command ||
    command === '--help' ||
    command === '-h' ||
    command === 'help'
  ) {
    help();
    return;
  }
  if (command === '--version') {
    process.stdout.write(`promtool ${PROMETHEUS_TS_VERSION}\n`);
    return;
  }

  if (command === 'check' && (await handleCheckCommand(subcommand, rest))) {
    return;
  }
  if (command === 'test' && (await handleTestCommand(subcommand, rest))) {
    return;
  }
  if (command === 'tsdb' && (await handleTsdbCommand(subcommand, rest))) {
    return;
  }
  if (command === 'query' && (await handleQueryCommand(subcommand, rest))) {
    return;
  }
  const name = [command, subcommand].filter(Boolean).join(' ');
  throw new TypeError(
    `Unknown command ${JSON.stringify(name)}\nRun promtool --help for usage.`,
  );
}

const entry = process.argv[1]
  ? pathToFileURL(realpathSync(process.argv[1])).href
  : '';
if (entry === import.meta.url) {
  runPromtool(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
