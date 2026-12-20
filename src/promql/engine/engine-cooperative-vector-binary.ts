import type { PromQLCooperativeVectorBinaryContext } from './engine-runtime.js';
import type {
  PromQLVector,
  PromQLVectorSample,
  VectorMatching,
} from '../ast.js';
import { isNativeHistogramSample } from '../../model/sample.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { PromQLQueryContext } from './engine-query-cost.js';
import { vector } from './engine-label-matching.js';
import {
  evaluateVectorBinaryPair,
  evaluateVectorBinaryPairCooperatively,
} from './engine-vector-binary-pair.js';
import {
  appendMatchedVectorPairsCooperatively,
  appendVectorFillPairsCooperatively,
  buildVectorMatchIndexCooperatively,
  evaluateSetOperationCooperatively,
  recordVectorMatchWork,
  validateVectorMatchGroupsCooperatively,
  vectorMatchKey,
  type VectorMatchIndex,
  type VectorMatchProgress,
} from './engine-cooperative-vector-binary-helpers.js';

export class PromQLCooperativeVectorBinaryService {
  constructor(private readonly runtime: PromQLCooperativeVectorBinaryContext) {}

  async evaluateVectorVectorBinaryCooperatively(
    operator: string,
    useBool: boolean,
    left: PromQLVector,
    right: PromQLVector,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching?: VectorMatching,
    position?: string,
  ): Promise<PromQLVector> {
    if (
      vectorMatching?.cardinality &&
      ['and', 'or', 'unless'].includes(operator)
    ) {
      throw new TypeError(
        'Set operators do not accept group_left or group_right',
      );
    }
    const progress: VectorMatchProgress = { processed: 0 };
    const positionalResult = await this.tryEvaluatePositionally(
      operator,
      useBool,
      left,
      right,
      timestamp,
      context,
      vectorMatching,
      progress,
      position,
    );
    if (positionalResult) {
      return positionalResult;
    }
    const leftByKey = await buildVectorMatchIndexCooperatively(
      left.samples,
      vectorMatching,
      this.runtime.state.enableTypeAndUnitLabels,
      context,
      progress,
    );
    const rightByKey = await buildVectorMatchIndexCooperatively(
      right.samples,
      vectorMatching,
      this.runtime.state.enableTypeAndUnitLabels,
      context,
      progress,
    );
    const setResult = await evaluateSetOperationCooperatively(
      operator,
      left,
      right,
      leftByKey,
      rightByKey,
      vectorMatching,
      this.runtime.state.enableTypeAndUnitLabels,
      context,
      progress,
    );
    if (setResult) {
      return setResult;
    }
    const cardinality = vectorMatching?.cardinality ?? 'one-to-one';
    await validateVectorMatchGroupsCooperatively(
      leftByKey,
      rightByKey,
      cardinality,
      vectorMatching,
      this.runtime.state.enableTypeAndUnitLabels,
      context,
      progress,
    );

    return this.evaluateMatchedVectorPairsCooperatively(
      operator,
      useBool,
      left,
      right,
      timestamp,
      context,
      vectorMatching,
      cardinality,
      leftByKey,
      rightByKey,
      progress,
      position,
    );
  }

  private async evaluateMatchedVectorPairsCooperatively(
    operator: string,
    useBool: boolean,
    left: PromQLVector,
    right: PromQLVector,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching: VectorMatching | undefined,
    cardinality: NonNullable<VectorMatching['cardinality']> | 'one-to-one',
    leftByKey: VectorMatchIndex,
    rightByKey: VectorMatchIndex,
    progress: VectorMatchProgress,
    position: string | undefined,
  ): Promise<PromQLVector> {
    const results: PromQLVectorSample[] = [];
    const resultKeys = new Set<string>();
    const appendPair = (
      pair: Readonly<{ left: PromQLVectorSample; right: PromQLVectorSample }>,
    ): void | Promise<void> => {
      const evaluated =
        isNativeHistogramSample(pair.left) ||
        isNativeHistogramSample(pair.right)
          ? this.evaluateVectorBinaryPairCooperatively(
              operator,
              useBool,
              pair,
              timestamp,
              context,
              vectorMatching,
              resultKeys,
              position,
            )
          : this.evaluateVectorBinaryPair(
              operator,
              useBool,
              pair,
              timestamp,
              context,
              vectorMatching,
              resultKeys,
              position,
            );
      if (evaluated instanceof Promise) {
        return evaluated.then((sample) => {
          if (sample) {
            results.push(sample);
          }
        });
      }
      if (evaluated) {
        results.push(evaluated);
      }
    };
    await appendMatchedVectorPairsCooperatively(
      left,
      right,
      leftByKey,
      rightByKey,
      cardinality,
      vectorMatching,
      this.runtime.state.enableTypeAndUnitLabels,
      context,
      progress,
      appendPair,
    );
    await appendVectorFillPairsCooperatively(
      left,
      right,
      leftByKey,
      rightByKey,
      vectorMatching,
      this.runtime.state.enableTypeAndUnitLabels,
      timestamp,
      context,
      progress,
      appendPair,
    );
    return vector(results);
  }

  private async tryEvaluatePositionally(
    operator: string,
    useBool: boolean,
    left: PromQLVector,
    right: PromQLVector,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching: VectorMatching | undefined,
    progress: VectorMatchProgress,
    position: string | undefined,
  ): Promise<PromQLVector | undefined> {
    if (
      operator === 'and' ||
      operator === 'or' ||
      operator === 'unless' ||
      vectorMatching?.cardinality === 'many-to-one' ||
      vectorMatching?.cardinality === 'one-to-many' ||
      vectorMatching?.fillValues !== undefined ||
      left.samples.length !== right.samples.length
    ) {
      return undefined;
    }
    const seen = new Set<string>();
    for (let index = 0; index < left.samples.length; index += 1) {
      if (recordVectorMatchWork(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const leftSample = left.samples[index]!;
      const rightSample = right.samples[index]!;
      const key = vectorMatchKey(
        leftSample.labels,
        vectorMatching,
        this.runtime.state.enableTypeAndUnitLabels,
        context,
      );
      if (
        key !==
          vectorMatchKey(
            rightSample.labels,
            vectorMatching,
            this.runtime.state.enableTypeAndUnitLabels,
            context,
          ) ||
        seen.has(key)
      ) {
        return undefined;
      }
      seen.add(key);
    }
    const results: PromQLVectorSample[] = [];
    const resultKeys = new Set<string>();
    for (let index = 0; index < left.samples.length; index += 1) {
      if (recordVectorMatchWork(context, progress)) {
        await yieldToEventLoop();
        context.checkTimeout();
      }
      const pair = { left: left.samples[index]!, right: right.samples[index]! };
      const sample =
        isNativeHistogramSample(pair.left) ||
        isNativeHistogramSample(pair.right)
          ? await this.evaluateVectorBinaryPairCooperatively(
              operator,
              useBool,
              pair,
              timestamp,
              context,
              vectorMatching,
              resultKeys,
              position,
            )
          : this.evaluateVectorBinaryPair(
              operator,
              useBool,
              pair,
              timestamp,
              context,
              vectorMatching,
              resultKeys,
              position,
            );
      if (sample) {
        results.push(sample);
      }
    }
    return vector(results);
  }

  evaluateVectorBinaryPair(
    operator: string,
    useBool: boolean,
    pair: Readonly<{ left: PromQLVectorSample; right: PromQLVectorSample }>,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching: VectorMatching | undefined,
    resultKeys: Set<string>,
    position?: string,
  ): PromQLVectorSample | undefined {
    return evaluateVectorBinaryPair({
      operator,
      useBool,
      pair,
      timestamp,
      context,
      vectorMatching,
      resultKeys,
      position,
      delayedNameRemoval: this.runtime.state.enableDelayedNameRemoval,
      enableTypeAndUnitLabels: this.runtime.state.enableTypeAndUnitLabels,
    });
  }

  async evaluateVectorBinaryPairCooperatively(
    operator: string,
    useBool: boolean,
    pair: Readonly<{ left: PromQLVectorSample; right: PromQLVectorSample }>,
    timestamp: number,
    context: PromQLQueryContext,
    vectorMatching: VectorMatching | undefined,
    resultKeys: Set<string>,
    position?: string,
  ): Promise<PromQLVectorSample | undefined> {
    return evaluateVectorBinaryPairCooperatively({
      operator,
      useBool,
      pair,
      timestamp,
      context,
      vectorMatching,
      resultKeys,
      position,
      delayedNameRemoval: this.runtime.state.enableDelayedNameRemoval,
      enableTypeAndUnitLabels: this.runtime.state.enableTypeAndUnitLabels,
    });
  }
}
