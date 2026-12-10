import type { TsdbDumpFormat } from './tsdb-dump.js';
import { parseDuration } from '../util/duration.js';

export function openMetrics2FeatureArguments(
  arguments_: readonly string[],
  context: string,
): Readonly<{ arguments: readonly string[]; enabled: boolean }> {
  const remaining: string[] = [];
  let enabled = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? '';
    let value: string | undefined;
    if (argument === '--enable-feature') {
      value = arguments_[index + 1];
      if (!value || value.startsWith('--')) {throw new TypeError(context + ' --enable-feature requires a value');}
      index += 1;
    } else if (argument.startsWith('--enable-feature=')) {
      value = argument.slice('--enable-feature='.length);
      if (!value) {throw new TypeError(context + ' --enable-feature requires a value');}
    }
    if (value === undefined) {
      remaining.push(argument);
      continue;
    }
    const features = value.split(',').map((feature) => feature.trim()).filter(Boolean);
    if (features.length === 0 || features.some((feature) => feature !== 'openmetrics2')) {
      throw new TypeError(context + ' supports only --enable-feature=openmetrics2');
    }
    enabled = true;
  }
  return Object.freeze({ arguments: Object.freeze(remaining), enabled });
}

export function unquotedUtf8FeatureArguments(
  arguments_: readonly string[],
  context: string,
): Readonly<{ arguments: readonly string[]; enabled: boolean }> {
  const remaining: string[] = [];
  let enabled = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? '';
    let value: string | undefined;
    if (argument === '--enable-feature') {
      value = arguments_[index + 1];
      if (!value || value.startsWith('--')) {throw new TypeError(context + ' --enable-feature requires a value');}
      index += 1;
    } else if (argument.startsWith('--enable-feature=')) {
      value = argument.slice('--enable-feature='.length);
      if (!value) {throw new TypeError(context + ' --enable-feature requires a value');}
    }
    if (value === undefined) {
      remaining.push(argument);
      continue;
    }
    const features = value.split(',').map((feature) => feature.trim()).filter(Boolean);
    if (features.length === 0 || features.some((feature) => feature !== 'promql-unquoted-utf8-names')) {
      throw new TypeError(context + ' supports only --enable-feature=promql-unquoted-utf8-names');
    }
    enabled = true;
  }
  return Object.freeze({ arguments: Object.freeze(remaining), enabled });
}

export function ruleTestFeatureArguments(
  arguments_: readonly string[],
  context: string,
): Readonly<{
  arguments: readonly string[];
  allowUnquotedUTF8Names: boolean;
  enableDelayedNameRemoval: boolean;
  enableNativeHistogramsAsClassic: boolean;
  enableConcurrentRuleEval: boolean;
}> {
  const remaining: string[] = [];
  let allowUnquotedUTF8Names = false;
  let enableDelayedNameRemoval = false;
  let enableNativeHistogramsAsClassic = false;
  let enableConcurrentRuleEval = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? '';
    let value: string | undefined;
    if (argument === '--enable-feature') {
      value = arguments_[index + 1];
      if (!value || value.startsWith('--')) {throw new TypeError(context + ' --enable-feature requires a value');}
      index += 1;
    } else if (argument.startsWith('--enable-feature=')) {
      value = argument.slice('--enable-feature='.length);
      if (!value) {throw new TypeError(context + ' --enable-feature requires a value');}
    }
    if (value === undefined) {
      remaining.push(argument);
      continue;
    }
    const features = value.split(',').map((feature) => feature.trim()).filter(Boolean);
    const supported = new Set([
      'promql-unquoted-utf8-names',
      'promql-delayed-name-removal',
      'promql-native-histograms-as-classic',
      'concurrent-rule-eval',
    ]);
    const unsupported = features.find((feature) => !supported.has(feature));
    if (features.length === 0 || unsupported) {
      throw new TypeError(`${context} supports --enable-feature=promql-unquoted-utf8-names, --enable-feature=promql-delayed-name-removal, --enable-feature=promql-native-histograms-as-classic, and --enable-feature=concurrent-rule-eval`);
    }
    allowUnquotedUTF8Names ||= features.includes('promql-unquoted-utf8-names');
    enableDelayedNameRemoval ||= features.includes('promql-delayed-name-removal');
    enableNativeHistogramsAsClassic ||= features.includes('promql-native-histograms-as-classic');
    enableConcurrentRuleEval ||= features.includes('concurrent-rule-eval');
  }
  return Object.freeze({
    arguments: Object.freeze(remaining),
    allowUnquotedUTF8Names,
    enableDelayedNameRemoval,
    enableNativeHistogramsAsClassic,
    enableConcurrentRuleEval,
  });
}

export function openMetricsImportArguments(arguments_: readonly string[]): Readonly<{
  input: string;
  outputDirectory: string;
  labels: readonly { name: string; value: string }[];
  humanReadable: boolean;
  quiet: boolean;
}> {
  const positional: string[] = [];
  const labels = new Map<string, string>();
  let humanReadable = false;
  let quiet = false;
  const addLabel = (value: string): void => {
    const separator = value.indexOf('=');
    if (separator <= 0) {throw new TypeError('--label must use NAME=VALUE');}
    labels.set(value.slice(0, separator), value.slice(separator + 1));
  };
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (argument === '--human-readable' || argument === '-r') {
      humanReadable = true;
    } else if (argument === '--quiet' || argument === '-q') {
      quiet = true;
    } else if (argument === '--label') {
      const value = arguments_[index + 1];
      if (!value || value.startsWith('--')) {throw new TypeError('--label requires NAME=VALUE');}
      addLabel(value);
      index += 1;
    } else if (argument.startsWith('--label=')) {
      addLabel(argument.slice('--label='.length));
    } else if (argument.startsWith('--')) {
      throw new TypeError(`Unknown OpenMetrics import option ${JSON.stringify(argument)}`);
    } else {
      positional.push(argument);
    }
  }
  if (positional.length === 0) {throw new TypeError('OpenMetrics import requires an input file or -');}
  if (positional.length > 2) {throw new TypeError('OpenMetrics import accepts INPUT and optional OUTPUT_DIR');}
  return Object.freeze({
    input: positional[0]!,
    outputDirectory: positional[1] ?? 'data',
    labels: Object.freeze([...labels].map(([name, value]) => Object.freeze({ name, value }))),
    humanReadable,
    quiet,
  });
}

export function tsdbAnalyzeArguments(arguments_: readonly string[]): Readonly<{
  path: string;
  blockId: string | undefined;
  limit: number;
  matcher: string | undefined;
  extended: boolean;
  json: boolean;
  allowUnquotedUTF8Names: boolean;
}> {
  const featureOptions = unquotedUtf8FeatureArguments(arguments_, 'TSDB analyze');
  const positional: string[] = [];
  let limit = 20;
  let matcher: string | undefined;
  let extended = false;
  let json = false;
  for (let index = 0; index < featureOptions.arguments.length; index += 1) {
    const argument = featureOptions.arguments[index]!;
    if (argument === '--extended') {
      extended = true;
    } else if (argument === '--json') {
      json = true;
    } else if (argument === '--limit' || argument === '--match') {
      const value = arguments_[index + 1];
      if (!value || value.startsWith('--')) {throw new TypeError(`${argument} requires a value`);}
      if (argument === '--limit') {
        if (!/^\d+$/u.test(value)) {throw new TypeError('--limit must be a non-negative integer');}
        limit = Number(value);
        if (!Number.isSafeInteger(limit)) {throw new RangeError('--limit must be a non-negative safe integer');}
      } else {
        if (matcher !== undefined) {throw new TypeError('--match can only be specified once');}
        matcher = value;
      }
      index += 1;
    } else if (argument.startsWith('--limit=')) {
      const value = argument.slice('--limit='.length);
      if (!/^\d+$/u.test(value)) {throw new TypeError('--limit must be a non-negative integer');}
      limit = Number(value);
      if (!Number.isSafeInteger(limit)) {throw new RangeError('--limit must be a non-negative safe integer');}
    } else if (argument.startsWith('--match=')) {
      if (matcher !== undefined) {throw new TypeError('--match can only be specified once');}
      matcher = argument.slice('--match='.length);
      if (matcher.length === 0) {throw new TypeError('--match requires a selector');}
    } else if (argument.startsWith('--')) {
      throw new TypeError(`Unknown tsdb analyze option ${JSON.stringify(argument)}`);
    } else {
      positional.push(argument);
    }
  }
  if (positional.length > 2) {throw new TypeError('TSDB analyze accepts a database path and optional block ULID');}
  return Object.freeze({
    path: positional[0] ?? 'data',
    blockId: positional[1],
    limit,
    matcher,
    extended,
    json,
    allowUnquotedUTF8Names: featureOptions.enabled,
  });
}

export function tsdbDumpFeatureArguments(
  arguments_: readonly string[],
  allowOpenMetrics2: boolean,
): Readonly<{ arguments: readonly string[]; allowUnquotedUTF8Names: boolean; enableOpenMetrics2: boolean }> {
  const remaining: string[] = [];
  let allowUnquotedUTF8Names = false;
  let enableOpenMetrics2 = false;
  const supported = new Set(['promql-unquoted-utf8-names', ...(allowOpenMetrics2 ? ['openmetrics2'] : [])]);
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? '';
    let value: string | undefined;
    if (argument === '--enable-feature') {
      value = arguments_[index + 1];
      if (!value || value.startsWith('--')) {throw new TypeError('TSDB dump --enable-feature requires a value');}
      index += 1;
    } else if (argument.startsWith('--enable-feature=')) {
      value = argument.slice('--enable-feature='.length);
      if (!value) {throw new TypeError('TSDB dump --enable-feature requires a value');}
    }
    if (value === undefined) {
      remaining.push(argument);
      continue;
    }
    const features = value.split(',').map((feature) => feature.trim()).filter(Boolean);
    const unsupported = features.find((feature) => !supported.has(feature));
    if (features.length === 0 || unsupported) {
      const available = allowOpenMetrics2
        ? 'promql-unquoted-utf8-names and openmetrics2'
        : 'promql-unquoted-utf8-names';
      throw new TypeError(`TSDB dump supports only --enable-feature=${available}`);
    }
    allowUnquotedUTF8Names ||= features.includes('promql-unquoted-utf8-names');
    enableOpenMetrics2 ||= features.includes('openmetrics2');
  }
  return Object.freeze({ arguments: Object.freeze(remaining), allowUnquotedUTF8Names, enableOpenMetrics2 });
}

type TsdbDumpArgumentState = {
  minTime: number;
  maxTime: number;
  matchers: string[];
  format: TsdbDumpFormat;
};

function dumpTimestamp(value: string, option: '--min-time' | '--max-time'): number {
  if (!/^-?\d+$/u.test(value)) {throw new TypeError(`${option} must be an integer timestamp in milliseconds`);}
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp)) {throw new RangeError(`${option} must be a safe integer timestamp`);}
  return timestamp;
}

function dumpFormat(value: string): TsdbDumpFormat {
  if (value !== 'prom' && value !== 'seriesjson') {throw new TypeError('--format must be prom or seriesjson');}
  return value;
}

function applyLongDumpOption(
  argument: string,
  value: string | undefined,
  state: TsdbDumpArgumentState,
): boolean {
  if (argument === '--min-time' || argument === '--max-time') {
    if (!value || value.startsWith('--')) {throw new TypeError(`${argument} requires a value`);}
    const timestamp = dumpTimestamp(value, argument);
    if (argument === '--min-time') {state.minTime = timestamp;}
    else {state.maxTime = timestamp;}
    return true;
  }
  if (argument === '--match') {
    if (!value || value.startsWith('--')) {throw new TypeError(`${argument} requires a value`);}
    state.matchers.push(value);
    return true;
  }
  if (argument === '--format') {
    if (!value || value.startsWith('--')) {throw new TypeError(`${argument} requires a value`);}
    state.format = dumpFormat(value);
    return true;
  }
  return false;
}

function applyEqualsDumpOption(argument: string, state: TsdbDumpArgumentState): boolean {
  if (argument.startsWith('--min-time=')) {
    state.minTime = dumpTimestamp(argument.slice('--min-time='.length), '--min-time');
  } else if (argument.startsWith('--max-time=')) {
    state.maxTime = dumpTimestamp(argument.slice('--max-time='.length), '--max-time');
  } else if (argument.startsWith('--match=')) {
    const selector = argument.slice('--match='.length);
    if (!selector) {throw new TypeError('--match requires a selector');}
    state.matchers.push(selector);
  } else if (argument.startsWith('--format=')) {
    state.format = dumpFormat(argument.slice('--format='.length));
  } else {
    return false;
  }
  return true;
}

function collectDumpArguments(arguments_: readonly string[], state: TsdbDumpArgumentState): string[] {
  const positional: string[] = [];
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (applyLongDumpOption(argument, arguments_[index + 1], state)) {
      index += 1;
      continue;
    }
    if (applyEqualsDumpOption(argument, state)) {continue;}
    if (argument.startsWith('--')) {throw new TypeError(`Unknown tsdb dump option ${JSON.stringify(argument)}`);}
    positional.push(argument);
  }
  return positional;
}

export function tsdbDumpArguments(arguments_: readonly string[], allowOpenMetrics2 = false): Readonly<{
  path: string;
  minTime: number;
  maxTime: number;
  matchers: readonly string[];
  format: TsdbDumpFormat;
  allowUnquotedUTF8Names: boolean;
  enableOpenMetrics2: boolean;
}> {
  const featureOptions = tsdbDumpFeatureArguments(arguments_, allowOpenMetrics2);
  const remainingArguments = featureOptions.arguments;
  const state: TsdbDumpArgumentState = {
    minTime: Number.MIN_SAFE_INTEGER,
    maxTime: Number.MAX_SAFE_INTEGER,
    matchers: [],
    format: 'prom',
  };
  const positional = collectDumpArguments(remainingArguments, state);
  if (positional.length > 1) {throw new TypeError('TSDB dump accepts one database path');}
  if (state.minTime > state.maxTime) {throw new RangeError('--min-time must be less than or equal to --max-time');}
  return Object.freeze({
    path: positional[0] ?? 'data',
    minTime: state.minTime,
    maxTime: state.maxTime,
    matchers: Object.freeze(state.matchers),
    format: state.format,
    allowUnquotedUTF8Names: featureOptions.allowUnquotedUTF8Names,
    enableOpenMetrics2: featureOptions.enableOpenMetrics2,
  });
}

export function tsdbListArguments(arguments_: readonly string[]): Readonly<{
  path: string;
  humanReadable: boolean;
  json: boolean;
}> {
  const positional: string[] = [];
  let humanReadable = false;
  let json = false;
  for (const argument of arguments_) {
    if (argument === '--human-readable') {
      humanReadable = true;
    } else if (argument === '--json') {
      json = true;
    } else if (argument.startsWith('--')) {
      throw new TypeError(`Unknown tsdb list option ${JSON.stringify(argument)}`);
    } else {
      positional.push(argument);
    }
  }
  if (positional.length > 1) {throw new TypeError('TSDB list accepts one database path');}
  if (humanReadable && json) {throw new TypeError('--human-readable cannot be combined with --json');}
  return Object.freeze({ path: positional[0] ?? 'data', humanReadable, json });
}

export function positionalArguments(arguments_: readonly string[]): readonly string[] {
  const values: string[] = [];
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? '';
    if (argument === '--server') {
      index += 1;
    } else if (!argument.startsWith('--')) {
      values.push(argument);
    }
  }
  return values;
}

export function ruleTestArguments(arguments_: readonly string[]): Readonly<{
  files: readonly string[];
  runPatterns: readonly RegExp[];
  debug: boolean;
  ignoreUnknownFields: boolean;
  allowUnquotedUTF8Names: boolean;
  enableDelayedNameRemoval: boolean;
  enableNativeHistogramsAsClassic: boolean;
  enableConcurrentRuleEval: boolean;
}> {
  const featureOptions = ruleTestFeatureArguments(arguments_, 'Rule test');
  const files: string[] = [];
  const runPatterns: RegExp[] = [];
  let debug = false;
  let ignoreUnknownFields = false;
  for (let index = 0; index < featureOptions.arguments.length; index += 1) {
    const argument = featureOptions.arguments[index]!;
    if (argument === '--debug') {
      debug = true;
    } else if (argument === '--ignore-unknown-fields') {
      ignoreUnknownFields = true;
    } else if (argument === '--run') {
      const pattern = featureOptions.arguments[index + 1];
      if (!pattern || pattern.startsWith('--')) {throw new TypeError('--run requires a regular expression');}
      try {
        runPatterns.push(new RegExp(pattern));
      } catch (error) {
        throw new TypeError(`Invalid --run regular expression: ${error instanceof Error ? error.message : String(error)}`);
      }
      index += 1;
    } else if (argument.startsWith('--run=')) {
      const pattern = argument.slice('--run='.length);
      try {
        runPatterns.push(new RegExp(pattern));
      } catch (error) {
        throw new TypeError(`Invalid --run regular expression: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (argument.startsWith('--')) {
      throw new TypeError(`Unknown test rules option ${JSON.stringify(argument)}`);
    } else {
      files.push(argument);
    }
  }
  return Object.freeze({
    files: Object.freeze(files),
    runPatterns: Object.freeze(runPatterns),
    debug,
    ignoreUnknownFields,
    allowUnquotedUTF8Names: featureOptions.allowUnquotedUTF8Names,
    enableDelayedNameRemoval: featureOptions.enableDelayedNameRemoval,
    enableNativeHistogramsAsClassic: featureOptions.enableNativeHistogramsAsClassic,
    enableConcurrentRuleEval: featureOptions.enableConcurrentRuleEval,
  });
}

export function serviceDiscoveryArguments(arguments_: readonly string[]): Readonly<{
  configPath: string;
  jobName: string;
  timeoutMs: number;
}> {
  const positional: string[] = [];
  let timeoutMs = 30_000;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (argument === '--timeout') {
      const value = arguments_[index + 1];
      if (!value || value.startsWith('--')) {throw new TypeError('--timeout requires a duration');}
      timeoutMs = parseDuration(value);
      index += 1;
    } else if (argument.startsWith('--timeout=')) {
      timeoutMs = parseDuration(argument.slice('--timeout='.length));
    } else if (argument.startsWith('--')) {
      throw new TypeError(`Unknown service-discovery option ${JSON.stringify(argument)}`);
    } else {
      positional.push(argument);
    }
  }
  if (positional.length !== 2) {throw new TypeError('Service discovery requires CONFIG and JOB');}
  const [configPath, jobName] = positional;
  if (!configPath || !jobName) {throw new TypeError('Service discovery requires CONFIG and JOB');}
  return Object.freeze({ configPath, jobName, timeoutMs });
}
