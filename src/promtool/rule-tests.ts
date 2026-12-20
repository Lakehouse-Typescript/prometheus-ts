import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  duration,
  knownFields,
  parseTestGroup,
  parseValues,
  record,
  sameSpan,
  selectorLabels,
  stringArray,
  type AlertTest,
  type PromQLTest,
  type TestGroup,
} from './rule-test-parser.js';
import type { Label } from '../model/labels.js';
import {
  createNativeHistogramSample,
  createSample,
  isNativeHistogramSample,
  type NativeHistogram,
  type Sample,
} from '../model/index.js';
import { PromQLQueryEngine } from '../promql/engine.js';
import type { PromQLVectorSample } from '../promql/ast.js';
import { RuleManager } from '../rules/manager.js';
import { loadRuleGroups, resolveRuleFiles, type RuleGroup } from '../rules/parser.js';
import { TimeSeriesDatabase } from '../tsdb/database.js';

const maximumEvaluationSteps = 1_000_000;

export type RuleTestOptions = Readonly<{
  debug?: boolean;
  run?: readonly RegExp[];
  ignoreUnknownFields?: boolean;
  allowUnquotedUTF8Names?: boolean;
  enableDelayedNameRemoval?: boolean;
  enableNativeHistogramsAsClassic?: boolean;
  enableConcurrentRuleEval?: boolean;
  enableExperimentalFunctions?: boolean;
  enableBinopFillModifiers?: boolean;
}>;

export type RuleTestFileResult = Readonly<{
  file: string;
  testsRun: number;
  failures: readonly string[];
}>;






















































function applyGroupOrder(groups: readonly RuleGroup[], order: readonly string[]): readonly RuleGroup[] {
  if (new Set(order).size !== order.length) {throw new TypeError('group_eval_order cannot repeat a rule group name');}
  const positions = new Map(order.map((name, index) => [name, index]));
  const known = new Set(groups.map((group) => group.name));
  const unknown = order.find((name) => !known.has(name));
  if (unknown) {throw new TypeError(`group_eval_order references unknown rule group ${JSON.stringify(unknown)}`);}
  return Object.freeze([
    ...order.map((name) => groups.find((group) => group.name === name)).filter((group): group is RuleGroup => group !== undefined),
    ...groups.filter((group) => !positions.has(group.name)),
  ]);
}

function testMatches(name: string, patterns: readonly RegExp[]): boolean {
  return patterns.length === 0 || patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(name);
  });
}

function compareFloat(left: number, right: number, fuzzy: boolean): boolean {
  if (Object.is(left, right) || left === right) {return true;}
  if (!fuzzy || !Number.isFinite(left) || !Number.isFinite(right)) {return false;}
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  const adjacent = (value: number, direction: -1 | 1): number => {
    if (value === 0) {return direction < 0 ? -Number.MIN_VALUE : Number.MIN_VALUE;}
    view.setFloat64(0, value);
    let bits = view.getBigUint64(0);
    bits += (value > 0) === (direction > 0) ? 1n : -1n;
    view.setBigUint64(0, bits);
    return view.getFloat64(0);
  };
  return Object.is(adjacent(left, -1), right) || Object.is(adjacent(left, 1), right);
}

function compareHistograms(left: NativeHistogram, right: NativeHistogram, fuzzy: boolean): boolean {
  if (left.representation !== 'float' || right.representation !== 'float'
    || left.schema !== right.schema || left.counterResetHint !== right.counterResetHint
    || !compareFloat(left.count, right.count, fuzzy)
    || !compareFloat(left.sum, right.sum, fuzzy)
    || !compareFloat(left.zeroCount, right.zeroCount, fuzzy)
    || !compareFloat(left.zeroThreshold, right.zeroThreshold, fuzzy)
    || !sameSpan(left.negativeSpans, right.negativeSpans)
    || !sameSpan(left.positiveSpans, right.positiveSpans)
    || left.customValues.length !== right.customValues.length
    || left.negativeCounts.length !== right.negativeCounts.length
    || left.positiveCounts.length !== right.positiveCounts.length) {return false;}
  return left.customValues.every((value, index) => compareFloat(value, right.customValues[index]!, fuzzy))
    && left.negativeCounts.every((value, index) => compareFloat(value, right.negativeCounts[index]!, fuzzy))
    && left.positiveCounts.every((value, index) => compareFloat(value, right.positiveCounts[index]!, fuzzy));
}

function labelsObject(labels: readonly Label[]): Readonly<Record<string, string>> {
  return Object.fromEntries(labels.map(({ name, value }) => [name, value]));
}

function canonicalRecord(value: Readonly<Record<string, string>>): string {
  return JSON.stringify(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}

function compareAlerts(
  test: AlertTest,
  alerts: readonly Readonly<{ name: string; state: 'pending' | 'firing'; labels: Readonly<Record<string, string>>; annotations: Readonly<Record<string, string>> }>[],
): string | undefined {
  const actual = alerts.filter((alert) => alert.name === test.alertname && alert.state === 'firing')
    .map((alert) => `${canonicalRecord(alert.labels)}\n${canonicalRecord(alert.annotations)}`).sort();
  const expected = test.expected.map((alert) => `${canonicalRecord(alert.labels)}\n${canonicalRecord(alert.annotations)}`).sort();
  if (JSON.stringify(actual) === JSON.stringify(expected)) {return undefined;}
  return `alert ${JSON.stringify(test.alertname)} at ${test.evalTimeMs}ms: expected [${expected.join('; ')}], got [${actual.join('; ')}]`;
}

function queryResult(value: Awaited<ReturnType<PromQLQueryEngine['evaluateAsync']>>): readonly PromQLVectorSample[] {
  if (value.kind === 'vector') {return value.samples;}
  if (value.kind === 'scalar') {return [{ labels: Object.freeze([]), timestamp: 0, value: value.value }];}
  throw new TypeError(`PromQL expression must return a vector or scalar, received ${value.kind}`);
}

function comparePromQL(
  test: PromQLTest,
  actual: readonly PromQLVectorSample[],
  fuzzy: boolean,
): string | undefined {
  if (actual.length !== test.expected.length) {
    return `expression ${JSON.stringify(test.expression)} at ${test.evalTimeMs}ms: expected ${test.expected.length} sample(s), got ${actual.length}`;
  }
  const unused = new Set(actual.map((_sample, index) => index));
  for (const expected of test.expected) {
    let matched = false;
    for (const index of unused) {
      const sample = actual[index];
      if (!sample || JSON.stringify(sample.labels) !== JSON.stringify(expected.labels)) {continue;}
      if (expected.histogram) {
        if (isNativeHistogramSample(sample) && compareHistograms(expected.histogram, sample.histogram, fuzzy)) {
          unused.delete(index);
          matched = true;
          break;
        }
      } else if (!isNativeHistogramSample(sample) && expected.value !== undefined && compareFloat(expected.value, sample.value, fuzzy)) {
        unused.delete(index);
        matched = true;
        break;
      }
    }
    if (!matched) {
      const value = expected.histogram ? 'native histogram' : String(expected.value);
      const received = actual.slice(0, 10).map((sample) => isNativeHistogramSample(sample)
        ? `${JSON.stringify(labelsObject(sample.labels))} = ${JSON.stringify(sample.histogram, (_key, field) => typeof field === 'bigint' ? field.toString() : field)}`
        : `${JSON.stringify(labelsObject(sample.labels))} = ${String(sample.value)}`);
      const suffix = actual.length > 10 ? `; … ${actual.length - 10} more` : '';
      return `expression ${JSON.stringify(test.expression)} at ${test.evalTimeMs}ms: expected ${JSON.stringify(labelsObject(expected.labels))} = ${value}; got [${received.join('; ')}${suffix}]`;
    }
  }
  return undefined;
}

function maxEvaluationTime(group: TestGroup): number {
  return [...group.alertTests.map((test) => test.evalTimeMs), ...group.promqlTests.map((test) => test.evalTimeMs)]
    .reduce((maximum, value) => Math.max(maximum, value), 0);
}

function buildInputSamples(group: TestGroup, allowUnquotedUTF8Names: boolean): readonly Sample[] {
  const samples: Sample[] = [];
  for (const [seriesIndex, input] of group.inputSeries.entries()) {
    const context = `input_series[${seriesIndex}]`;
    const labels = selectorLabels(input.series, `${context}.series`, allowUnquotedUTF8Names);
    for (const [index, valueToken] of parseValues(input.values, `${context}.values`).entries()) {
      const timestamp = group.startTimestamp + index * group.intervalMs;
      if (!Number.isSafeInteger(timestamp)) {throw new RangeError(`${context} sample timestamp exceeds the safe integer range`);}
      if (valueToken.kind === 'missing') {continue;}
      if (valueToken.kind === 'histogram') {
        samples.push(createNativeHistogramSample({ labels, timestamp, histogram: valueToken.histogram }));
        continue;
      }
      if (valueToken.kind === 'stale') {
        samples.push(createSample({ labels, timestamp, value: Number.NaN, stale: true }));
        continue;
      }
      samples.push(createSample({ labels, timestamp, value: valueToken.value }));
    }
  }
  samples.sort((left, right) => left.timestamp - right.timestamp);
  return Object.freeze(samples);
}

async function evaluateTestGroup(
  group: TestGroup,
  ruleGroups: readonly RuleGroup[],
  evaluationIntervalMs: number,
  fuzzy: boolean,
  debug: boolean,
  allowUnquotedUTF8Names: boolean,
  enableDelayedNameRemoval: boolean,
  enableNativeHistogramsAsClassic: boolean,
  enableConcurrentRuleEval: boolean,
  enableExperimentalFunctions: boolean,
  enableBinopFillModifiers: boolean,
): Promise<readonly string[]> {
  const failures: string[] = [];
  const inputSamples = buildInputSamples(group, allowUnquotedUTF8Names);
  const maxTime = maxEvaluationTime(group);
  const stepCount = Math.floor(maxTime / evaluationIntervalMs) + 1;
  if (!Number.isSafeInteger(stepCount) || stepCount > maximumEvaluationSteps) {
    throw new RangeError(`Test group ${JSON.stringify(group.name)} exceeds ${maximumEvaluationSteps} evaluation steps`);
  }
  const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-rule-tests-'));
  let database: TimeSeriesDatabase | undefined;
  const startedAt = Date.now();
  try {
    database = await TimeSeriesDatabase.open({ directory });
    const queryEngine = new PromQLQueryEngine(database, {
      defaultSubqueryStepMs: evaluationIntervalMs,
      enableUnquotedUTF8Names: allowUnquotedUTF8Names,
      enableDelayedNameRemoval,
      enableNativeHistogramsAsClassic,
      enableExperimentalFunctions,
      enablePromQLBinopFillModifiers: enableBinopFillModifiers,
    });
    const manager = new RuleManager(
      ruleGroups,
      queryEngine,
      database,
      group.externalLabels,
      undefined,
      group.externalUrl,
      {
        enableConcurrentRuleEval,
        allowUnquotedUTF8Names,
      },
    );
    let inputIndex = 0;
    const checksByStep = new Map<number, AlertTest[]>();
    for (const test of group.alertTests) {
      const step = Math.floor(test.evalTimeMs / evaluationIntervalMs);
      if (step < 0) {continue;}
      const existing = checksByStep.get(step) ?? [];
      existing.push(test);
      checksByStep.set(step, existing);
    }
    for (let step = 0; step < stepCount; step += 1) {
      const elapsed = step * evaluationIntervalMs;
      const timestamp = group.startTimestamp + elapsed;
      if (!Number.isSafeInteger(timestamp)) {throw new RangeError(`Test group ${JSON.stringify(group.name)} exceeds the safe timestamp range`);}
      const nextInputs: Sample[] = [];
      while (inputIndex < inputSamples.length && inputSamples[inputIndex]!.timestamp <= timestamp) {
        const sample = inputSamples[inputIndex]!;
        nextInputs.push(sample);
        inputIndex += 1;
      }
      if (nextInputs.length > 0) {await database.append(nextInputs);}
      await manager.evaluateAt(timestamp);
      for (const test of checksByStep.get(step) ?? []) {
        const failure = compareAlerts(test, manager.getAlerts());
        if (failure) {failures.push(failure);}
      }
    }
    for (const test of group.promqlTests) {
      const timestamp = group.startTimestamp + test.evalTimeMs;
      if (!Number.isSafeInteger(timestamp)) {throw new RangeError(`Test group ${JSON.stringify(group.name)} exceeds the safe timestamp range`);}
      let releaseResultLease: (() => void) | undefined;
      try {
        const value = await queryEngine.evaluateAsync(test.expression, timestamp, {
          onInstantResultLease: (release) => { releaseResultLease = release; },
        });
        const result = queryResult(value);
        const failure = comparePromQL(test, result, fuzzy);
        if (failure) {failures.push(failure);}
      } catch (error) {
        failures.push(`expression ${JSON.stringify(test.expression)} at ${test.evalTimeMs}ms: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        releaseResultLease?.();
      }
    }
  } finally {
    try {
      await database?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  if (debug) {process.stderr.write(`DEBUG: ${group.name} completed in ${Date.now() - startedAt}ms with ${failures.length} failure(s)\n`);}
  return Object.freeze(failures);
}

export async function runRuleTestFile(path: string, options: RuleTestOptions = {}): Promise<RuleTestFileResult> {
  const absolutePath = resolve(path);
  const source = await readFile(absolutePath, 'utf8');
  const root = record(parseYaml(source), absolutePath);
  const ignoreUnknown = options.ignoreUnknownFields ?? false;
  knownFields(root, ['rule_files', 'evaluation_interval', 'fuzzy_compare', 'group_eval_order', 'tests'], absolutePath, ignoreUnknown);
  const evaluationIntervalMs = duration(root.evaluation_interval, `${absolutePath}.evaluation_interval`, 60_000);
  if (evaluationIntervalMs <= 0) {throw new RangeError(`${absolutePath}.evaluation_interval must be positive`);}
  if (root.fuzzy_compare !== undefined && typeof root.fuzzy_compare !== 'boolean') {
    throw new TypeError(`${absolutePath}.fuzzy_compare must be a boolean`);
  }
  const rulePatterns = stringArray(root.rule_files, `${absolutePath}.rule_files`);
  const ruleFiles = await resolveRuleFiles(dirname(absolutePath), rulePatterns);
  if (rulePatterns.length > 0 && ruleFiles.length === 0) {throw new TypeError(`${absolutePath}.rule_files did not match any files`);}
  const rawTests = root.tests === undefined ? [] : root.tests;
  if (!Array.isArray(rawTests)) {throw new TypeError(`${absolutePath}.tests must be a sequence`);}
  const order = stringArray(root.group_eval_order, `${absolutePath}.group_eval_order`);
  const failures: string[] = [];
  let testsRun = 0;
  for (let index = 0; index < rawTests.length; index += 1) {
    const allowUnquotedUTF8Names = options.allowUnquotedUTF8Names ?? false;
    const group = parseTestGroup(rawTests[index], index, evaluationIntervalMs, ignoreUnknown, allowUnquotedUTF8Names);
    if (!testMatches(group.name, options.run ?? [])) {continue;}
    const ruleGroups = applyGroupOrder(await loadRuleGroups(ruleFiles, group.intervalMs, {
      ignoreUnknownFields: ignoreUnknown,
      allowUnquotedUTF8Names,
      enableExperimentalFunctions: options.enableExperimentalFunctions ?? false,
      enableBinopFillModifiers: options.enableBinopFillModifiers ?? false,
    }), order);
    testsRun += 1;
    const groupFailures = await evaluateTestGroup(
      group,
      ruleGroups,
      evaluationIntervalMs,
      root.fuzzy_compare === true,
      options.debug === true,
      allowUnquotedUTF8Names,
      options.enableDelayedNameRemoval ?? false,
      options.enableNativeHistogramsAsClassic ?? false,
      options.enableConcurrentRuleEval ?? false,
      options.enableExperimentalFunctions ?? false,
      options.enableBinopFillModifiers ?? false,
    );
    failures.push(...groupFailures.map((failure) => `${group.name}: ${failure}`));
    if (options.debug) {process.stderr.write(`DEBUG: ${absolutePath}: ${group.name} evaluated ${ruleGroups.length} rule group(s)\n`);}
  }
  return Object.freeze({ file: absolutePath, testsRun, failures: Object.freeze(failures) });
}

export async function runRuleTestFiles(paths: readonly string[], options: RuleTestOptions = {}): Promise<readonly RuleTestFileResult[]> {
  const results: RuleTestFileResult[] = [];
  for (const path of paths) {results.push(await runRuleTestFile(path, options));}
  return Object.freeze(results);
}
