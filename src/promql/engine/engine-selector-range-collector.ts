import type { AtModifier, Expression, SelectorExpression } from '../ast.js';
import type { QuerySelectorRange } from '../../storage/interfaces.js';
import { compareUtf8Strings as compareUtf8 } from '../../util/utf8.js';
import { infoSeriesMatchers } from './engine-duration-hash.js';
import { infoReference, infoReferenceTime } from './engine-info-reference.js';
import {
  collectHistogramStatsSelectors,
} from './engine-histogram-stats-selectors.js';

type TimeWindow = Readonly<{ start: number; end: number }>;
type MutableRange = { start: number; end: number; matchers: SelectorExpression['matchers']; latestSampleOnly: boolean };

type CollectorState = {
  readonly mergeDuplicateSelectors: boolean;
  readonly lookbackDeltaMs: number;
  readonly defaultSubqueryStepMs: number;
  readonly queryStart: number;
  readonly queryEnd: number;
  readonly histogramStatsSelectors: ReadonlySet<SelectorExpression>;
  readonly collected: Map<string, MutableRange>;
  readonly unmerged: QuerySelectorRange[];
};

export function collectSelectorRanges(
  expression: Expression,
  start: number,
  end: number,
  options: Readonly<{
    mergeDuplicateSelectors?: boolean;
    estimatedEvaluations?: number;
    lookbackDeltaMs?: number;
  }>,
  defaultSubqueryStepMs: number,
  defaultLookbackDeltaMs: number,
): readonly QuerySelectorRange[] {
  const state: CollectorState = {
    mergeDuplicateSelectors: options.mergeDuplicateSelectors ?? true,
    lookbackDeltaMs: options.lookbackDeltaMs ?? defaultLookbackDeltaMs,
    defaultSubqueryStepMs,
    queryStart: start,
    queryEnd: end,
    histogramStatsSelectors: collectHistogramStatsSelectors(expression),
    collected: new Map(),
    unmerged: [],
  };
  const estimatedEvaluations = options.estimatedEvaluations ?? 1;
  visitExpression(expression, { start, end }, estimatedEvaluations, state);
  return state.mergeDuplicateSelectors
    ? Object.freeze([...state.collected.values()].map(({ start: rangeStart, end: rangeEnd, matchers, latestSampleOnly }) => Object.freeze({
      start: rangeStart,
      end: rangeEnd,
      matchers,
      ...(latestSampleOnly ? { latestSampleOnly: true } : {}),
    })))
    : Object.freeze(state.unmerged);
}

function visitExpression(
  node: Expression,
  window: TimeWindow,
  evaluations: number,
  state: CollectorState,
): void {
  if (node.kind === 'selector') {
    visitSelector(node, window, evaluations, state);
    return;
  }
  if (node.kind === 'subquery') {
    visitSubquery(node, window, evaluations, state);
    return;
  }
  switch (node.kind) {
    case 'unary':
      visitExpression(node.expression, window, evaluations, state);
      return;
    case 'binary':
      visitExpression(node.left, window, evaluations, state);
      visitExpression(node.right, window, evaluations, state);
      return;
    case 'aggregate':
      visitExpression(node.expression, window, evaluations, state);
      if (node.parameter) {visitExpression(node.parameter, window, evaluations, state);}
      return;
    case 'call':
      visitCall(node.name, node.arguments, window, evaluations, state);
      return;
    case 'number':
    case 'string':
      return;
  }
}

function visitSelector(
  selector: SelectorExpression,
  window: TimeWindow,
  evaluations: number,
  state: CollectorState,
): void {
  const selected = resolveWindow(selector.at, window, state);
  const rangeEnd = selected.end - selector.offsetMs
    + (selector.rangeModifier === 'smoothed' ? state.lookbackDeltaMs : 0);
  const unboundedStart = selected.start - selector.offsetMs
    - (selector.rangeMs ?? state.lookbackDeltaMs)
    - (selector.rangeMs !== undefined && selector.rangeModifier !== undefined
      ? state.lookbackDeltaMs : 0);
  const rangeStart = selector.rangeMs === undefined
    ? Math.max(Number.MIN_SAFE_INTEGER, unboundedStart) : unboundedStart;
  if (selector.rangeMs === undefined) {
    const needsHistory = state.histogramStatsSelectors.has(selector);
    const instantSamples = selector.rangeModifier === 'smoothed' ? 2 : 1;
    addRange(selector.matchers, rangeStart, rangeEnd, evaluations, state,
      needsHistory ? state.lookbackDeltaMs : undefined,
      needsHistory ? undefined : instantSamples,
      !needsHistory && selector.rangeModifier === undefined
        && selected.start === selected.end && evaluations === 1);
    return;
  }
  const modifierWindowMs = selectorModifierWindow(selector.rangeModifier, state.lookbackDeltaMs);
  addRange(selector.matchers, rangeStart, rangeEnd, evaluations, state, selector.rangeMs + modifierWindowMs);
}

function visitSubquery(
  node: Extract<Expression, { kind: 'subquery' }>,
  window: TimeWindow,
  evaluations: number,
  state: CollectorState,
): void {
  const selected = resolveWindow(node.at, window, state);
  const inner = {
    start: selected.start - node.offsetMs - node.rangeMs,
    end: selected.end - node.offsetMs,
  };
  if (!Number.isSafeInteger(inner.start) || !Number.isSafeInteger(inner.end)) {
    throw new RangeError('Subquery time window exceeds the safe timestamp range');
  }
  const stepMs = node.stepMs ?? state.defaultSubqueryStepMs;
  const subqueryEvaluations = Math.floor(node.rangeMs / stepMs) + 1;
  visitExpression(node.expression, inner, Math.min(Number.MAX_SAFE_INTEGER, evaluations * subqueryEvaluations), state);
}

function visitCall(
  name: string,
  args: readonly Expression[],
  window: TimeWindow,
  evaluations: number,
  state: CollectorState,
): void {
  if (name === 'info') {
    visitInfoCall(args, window, evaluations, state);
    return;
  }
  for (const argument of args) {
    visitExpression(argument, window, evaluations, state);
  }
}

function visitInfoCall(
  args: readonly Expression[],
  window: TimeWindow,
  evaluations: number,
  state: CollectorState,
): void {
  const input = args[0];
  if (input) {visitExpression(input, window, evaluations, state);}
  const selector = args[1]?.kind === 'selector' ? args[1] : undefined;
  const matchers = infoSeriesMatchers(selector);
  const reference = input ? infoReference(input, state) : { offset: 0 };
  const rangeStart =
    infoReferenceTime(reference, window.start) - state.lookbackDeltaMs;
  const rangeEnd = infoReferenceTime(reference, window.end);
  addRange(matchers, rangeStart, rangeEnd, evaluations, state, undefined, 1);
}

function resolveWindow(at: AtModifier | undefined, window: TimeWindow, state: CollectorState): TimeWindow {
  if (!at) {return window;}
  const timestamp = resolveModifierTimestamp(at, state);
  return { start: timestamp, end: timestamp };
}

function resolveModifierTimestamp(at: AtModifier, state: CollectorState): number {
  if (at.kind === 'timestamp') {return at.timestampMs;}
  if (at.kind === 'start') {return state.queryStart;}
  return state.queryEnd;
}

function selectorModifierWindow(
  modifier: SelectorExpression['rangeModifier'],
  lookbackDeltaMs: number,
): number {
  if (modifier === 'anchored') {return lookbackDeltaMs;}
  if (modifier === 'smoothed') {return lookbackDeltaMs * 2;}
  return 0;
}

function addRange(
  matchers: SelectorExpression['matchers'],
  rangeStart: number,
  rangeEnd: number,
  evaluations: number,
  state: CollectorState,
  sampleWindowMs?: number,
  instantSamplesPerEvaluation?: number,
  latestSampleOnly = false,
): void {
  if (!Number.isSafeInteger(rangeStart) || !Number.isSafeInteger(rangeEnd)) {
    throw new RangeError('Selector time window exceeds the safe timestamp range');
  }
  if (!state.mergeDuplicateSelectors) {
    state.unmerged.push(Object.freeze({
      start: rangeStart,
      end: rangeEnd,
      matchers,
      estimatedEvaluations: evaluations,
      ...(sampleWindowMs === undefined ? {} : { sampleWindowMs }),
      ...(instantSamplesPerEvaluation === undefined ? {} : { instantSamplesPerEvaluation }),
      ...(latestSampleOnly ? { latestSampleOnly: true } : {}),
    }));
    return;
  }
  const sortedMatchers = [...matchers].sort((left, right) => compareUtf8(left.name, right.name)
    || compareUtf8(left.operator, right.operator) || compareUtf8(left.value, right.value));
  const key = JSON.stringify(sortedMatchers.map(({ name, operator, value }) => [name, operator, value]));
  const previous = state.collected.get(key);
  if (previous) {
    if (previous.start !== rangeStart || previous.end !== rangeEnd || !latestSampleOnly) {
      previous.latestSampleOnly = false;
    }
    previous.start = Math.min(previous.start, rangeStart);
    previous.end = Math.max(previous.end, rangeEnd);
  } else {
    state.collected.set(key, { start: rangeStart, end: rangeEnd, matchers, latestSampleOnly });
  }
}
