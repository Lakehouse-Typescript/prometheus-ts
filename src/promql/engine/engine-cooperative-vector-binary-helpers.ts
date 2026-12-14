import type {
  PromQLVector,
  PromQLVectorSample,
  VectorMatching,
} from '../ast.js';
import type { Label } from '../../model/index.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PromQLQueryContext } from './engine-query-cost.js';
import {
  matchingKey,
  vector,
  labelsForMatching,
} from './engine-label-matching.js';

export type VectorMatchIndex = Map<string, PromQLVectorSample[]>;
export type VectorMatchProgress = { processed: number };
const defaultVectorMatchingCacheKey = {};
const vectorMatchingKeyCaches = new WeakMap<
  PromQLQueryContext,
  WeakMap<readonly Label[], Map<object, string>>
>();

export function recordVectorMatchWork(
  context: PromQLQueryContext,
  progress: VectorMatchProgress,
): boolean {
  progress.processed += 1;
  if (progress.processed % 1_024 !== 0) {
    return false;
  }
  context.checkTimeout();
  return true;
}

export function vectorMatchKey(
  labels: readonly Label[],
  matching: VectorMatching | undefined,
  enableTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
): string {
  if (context.step <= 0) {
    return matchingKey(labels, matching, enableTypeAndUnitLabels);
  }
  let labelCaches = vectorMatchingKeyCaches.get(context);
  if (!labelCaches) {
    labelCaches = new WeakMap();
    vectorMatchingKeyCaches.set(context, labelCaches);
  }
  let matchingKeys = labelCaches.get(labels);
  if (!matchingKeys) {
    matchingKeys = new Map();
    labelCaches.set(labels, matchingKeys);
  }
  const cacheKey = matching ?? defaultVectorMatchingCacheKey;
  const cached = matchingKeys.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const key = matchingKey(labels, matching, enableTypeAndUnitLabels);
  matchingKeys.set(cacheKey, key);
  return key;
}

export async function buildVectorMatchIndexCooperatively(
  samples: readonly PromQLVectorSample[],
  matching: VectorMatching | undefined,
  enableTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
  progress: VectorMatchProgress,
): Promise<VectorMatchIndex> {
  const index: VectorMatchIndex = new Map();
  for (const sample of samples) {
    if (recordVectorMatchWork(context, progress)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const key = vectorMatchKey(
      sample.labels,
      matching,
      enableTypeAndUnitLabels,
      context,
    );
    const group = index.get(key) ?? [];
    group.push(sample);
    index.set(key, group);
  }
  return index;
}

export async function evaluateSetOperationCooperatively(
  operator: string,
  left: PromQLVector,
  right: PromQLVector,
  leftByKey: VectorMatchIndex,
  rightByKey: VectorMatchIndex,
  matching: VectorMatching | undefined,
  enableTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
  progress: VectorMatchProgress,
): Promise<PromQLVector | undefined> {
  if (operator === 'and' || operator === 'unless') {
    const results: PromQLVectorSample[] = [];
    for (const sample of left.samples) {
      if (recordVectorMatchWork(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const hasMatch = rightByKey.has(
        vectorMatchKey(
          sample.labels,
          matching,
          enableTypeAndUnitLabels,
          context,
        ),
      );
      if (operator === 'and' ? hasMatch : !hasMatch) {
        results.push(sample);
      }
    }
    return vector(results);
  }
  if (operator !== 'or') {
    return undefined;
  }
  const leftKeys = new Set(leftByKey.keys());
  const results = [...left.samples];
  for (const sample of right.samples) {
    if (recordVectorMatchWork(context, progress)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    if (
      !leftKeys.has(
        vectorMatchKey(
          sample.labels,
          matching,
          enableTypeAndUnitLabels,
          context,
        ),
      )
    ) {
      results.push(sample);
    }
  }
  return vector(results);
}

export async function validateVectorMatchGroupsCooperatively(
  leftByKey: VectorMatchIndex,
  rightByKey: VectorMatchIndex,
  cardinality: NonNullable<VectorMatching['cardinality']> | 'one-to-one',
  context: PromQLQueryContext,
  progress: VectorMatchProgress,
): Promise<void> {
  for (const [key, leftGroup] of leftByKey) {
    if (recordVectorMatchWork(context, progress)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const rightGroup = rightByKey.get(key) ?? [];
    if (rightGroup.length === 0) {
      continue;
    }
    if (
      cardinality === 'one-to-one' &&
      (leftGroup.length > 1 || rightGroup.length > 1)
    ) {
      throw new TypeError(
        'Many-to-many vector matching is not supported for this operation',
      );
    }
    if (cardinality === 'many-to-one' && rightGroup.length > 1) {
      throw new TypeError(
        'group_left requires the right side to have unique matching labels',
      );
    }
    if (cardinality === 'one-to-many' && leftGroup.length > 1) {
      throw new TypeError(
        'group_right requires the left side to have unique matching labels',
      );
    }
  }
}

export async function appendMatchedVectorPairsCooperatively(
  left: PromQLVector,
  right: PromQLVector,
  leftByKey: VectorMatchIndex,
  rightByKey: VectorMatchIndex,
  cardinality: NonNullable<VectorMatching['cardinality']> | 'one-to-one',
  matching: VectorMatching | undefined,
  enableTypeAndUnitLabels: boolean,
  context: PromQLQueryContext,
  progress: VectorMatchProgress,
  appendPair: (
    pair: Readonly<{ left: PromQLVectorSample; right: PromQLVectorSample }>,
  ) => void | Promise<void>,
): Promise<void> {
  if (cardinality === 'one-to-many') {
    for (const rightSample of right.samples) {
      if (recordVectorMatchWork(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const leftSample = leftByKey.get(
        vectorMatchKey(
          rightSample.labels,
          matching,
          enableTypeAndUnitLabels,
          context,
        ),
      )?.[0];
      if (leftSample) {
        const evaluated = appendPair({ left: leftSample, right: rightSample });
        if (evaluated instanceof Promise) {
          await evaluated;
        }
      }
    }
    return;
  }
  for (const leftSample of left.samples) {
    if (recordVectorMatchWork(context, progress)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const matches =
      rightByKey.get(
        vectorMatchKey(
          leftSample.labels,
          matching,
          enableTypeAndUnitLabels,
          context,
        ),
      ) ?? [];
    for (const rightSample of matches) {
      if (recordVectorMatchWork(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const evaluated = appendPair({ left: leftSample, right: rightSample });
      if (evaluated instanceof Promise) {
        await evaluated;
      }
    }
  }
}

export async function appendVectorFillPairsCooperatively(
  left: PromQLVector,
  right: PromQLVector,
  leftByKey: VectorMatchIndex,
  rightByKey: VectorMatchIndex,
  matching: VectorMatching | undefined,
  enableTypeAndUnitLabels: boolean,
  timestamp: number,
  context: PromQLQueryContext,
  progress: VectorMatchProgress,
  appendPair: (
    pair: Readonly<{ left: PromQLVectorSample; right: PromQLVectorSample }>,
  ) => void | Promise<void>,
): Promise<void> {
  if (matching?.fillValues?.right !== undefined) {
    for (const sample of left.samples) {
      if (recordVectorMatchWork(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const key = vectorMatchKey(
        sample.labels,
        matching,
        enableTypeAndUnitLabels,
        context,
      );
      if (rightByKey.has(key)) {
        continue;
      }
      const evaluated = appendPair({
        left: sample,
        right: {
          labels: labelsForMatching(
            sample.labels,
            matching,
            enableTypeAndUnitLabels,
          ),
          timestamp,
          value: matching.fillValues.right,
        },
      });
      if (evaluated instanceof Promise) {
        await evaluated;
      }
    }
  }
  if (matching?.fillValues?.left === undefined) {
    return;
  }
  for (const sample of right.samples) {
    if (recordVectorMatchWork(context, progress)) {
      await yieldToEventLoop();
      context.checkTimeout();
    }
    const key = vectorMatchKey(
      sample.labels,
      matching,
      enableTypeAndUnitLabels,
      context,
    );
    if (leftByKey.has(key)) {
      continue;
    }
    const evaluated = appendPair({
      left: {
        labels: labelsForMatching(
          sample.labels,
          matching,
          enableTypeAndUnitLabels,
        ),
        timestamp,
        value: matching.fillValues.left,
      },
      right: sample,
    });
    if (evaluated instanceof Promise) {
      await evaluated;
    }
  }
}

