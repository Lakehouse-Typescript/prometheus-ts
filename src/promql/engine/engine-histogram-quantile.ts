import type { PromQLValue, PromQLVector } from '../ast.js';
import {
  getLabel,
  replaceLabel,
  validateLabelName,
  type Label,
} from '../../model/index.js';
import {
  isNativeHistogramSample,
  type FloatSample,
} from '../../model/sample.js';
import { replacePrometheusRegex } from '../../util/prometheus-regex.js';
import {
  annotateInvalidQuantile,
  queryMetricDescription,
  addQueryAnnotation,
  type LabelTransformationCache,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import {
  asScalar,
  asVector,
  removeMetricName,
  asString,
  vector,
  type FloatPromQLVector,
} from './engine-label-matching.js';
import { nativeHistogramQuantile } from './engine-histogram-functions.js';
import {
  withDropMetricNameMarker,
  hasDropMetricNameMarker,
} from './engine-query-context.js';
import { extrapolationFactor } from './engine-histogram-interpolation.js';
import { vectorSampleWithLabels } from './engine-function-helpers.js';
import {
  classicHistogramBucketMetadata,
  collectCooperativeHistogramSamples,
  cooperativeHistogramCheckpoint,
  evaluateClassicHistogramGroups,
  evaluateClassicHistogramGroupCooperatively,
} from './engine-classic-histogram-quantile.js';

const immutableTransformLabels = new WeakSet<readonly Label[]>();
const sharedLabelTransformations = new WeakMap<
  readonly Label[],
  Map<string, readonly Label[] | null>
>();
const maxSharedLabelTransformationsPerLabelSet = 8;

function hasImmutableTransformLabels(labels: readonly Label[]): boolean {
  if (immutableTransformLabels.has(labels)) {
    return true;
  }
  if (
    !Object.isFrozen(labels) ||
    !labels.every((label) => Object.isFrozen(label))
  ) {
    return false;
  }
  immutableTransformLabels.add(labels);
  return true;
}

function transformedLabels(
  cache: LabelTransformationCache | undefined,
  labels: readonly Label[],
  key: string,
  transform: () => readonly Label[] | null,
): readonly Label[] | null {
  if (hasImmutableTransformLabels(labels)) {
    const shared = sharedLabelTransformations.get(labels);
    const result = shared?.get(key);
    if (result !== undefined) {
      return result;
    }
  }
  const entries = cache?.get(labels);
  const cached = entries?.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const result = transform();
  if (hasImmutableTransformLabels(labels)) {
    const shared =
      sharedLabelTransformations.get(labels) ??
      new Map<string, readonly Label[] | null>();
    shared.set(key, result);
    while (shared.size > maxSharedLabelTransformationsPerLabelSet) {
      const oldestKey = shared.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      shared.delete(oldestKey);
    }
    sharedLabelTransformations.set(labels, shared);
  }
  if (cache) {
    const target = entries ?? new Map<string, readonly Label[] | null>();
    target.set(key, result);
    if (!entries) {
      cache.set(labels, target);
    }
  }
  return result;
}

export class PromQLHistogramQuantileService {
  histogramQuantile(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
    delayedNameRemoval = false,
    dropTypeAndUnitLabels = false,
  ): FloatPromQLVector {
    const quantile = asScalar(args[0]!, 'histogram_quantile');
    const input = asVector(args[1]!, 'histogram_quantile');
    if (input.samples.length > 0) {
      annotateInvalidQuantile(context, quantile);
    }
    const groups = new Map<
      string,
      {
        labels: readonly Label[];
        metricName?: string;
        buckets: { upperBound: number; count: number }[];
      }
    >();
    const nativeResults: FloatSample[] = [];
    for (const sample of input.samples) {
      if (isNativeHistogramSample(sample)) {
        const quantileResult = nativeHistogramQuantile(
          quantile,
          sample.histogram,
        );
        if (quantileResult.nanObservationEffect !== undefined) {
          const metric = queryMetricDescription(sample.labels);
          addQueryAnnotation(
            context,
            'info',
            quantileResult.nanObservationEffect === 'skewed'
              ? `PromQL histogram_quantile may be skewed high for ${metric} because NaN observations are treated as positive infinity.`
              : `PromQL histogram_quantile returned NaN for ${metric} because the requested quantile falls above all non-NaN observations.`,
          );
        }
        nativeResults.push(
          withDropMetricNameMarker(
            {
              labels: delayedNameRemoval
                ? sample.labels
                : removeMetricName(sample.labels, dropTypeAndUnitLabels),
              timestamp,
              value: quantileResult.value,
            },
            delayedNameRemoval || hasDropMetricNameMarker(sample),
          ),
        );
        continue;
      }
      const metadata = classicHistogramBucketMetadata(
        sample.labels,
        delayedNameRemoval,
        dropTypeAndUnitLabels,
      );
      if (metadata) {
        const group = groups.get(metadata.groupingKey) ?? {
          labels: metadata.labels,
          buckets: [],
          ...(metadata.metricName === undefined
            ? {}
            : { metricName: metadata.metricName }),
        };
        group.buckets.push({
          upperBound: metadata.upperBound,
          count: sample.value,
        });
        groups.set(metadata.groupingKey, group);
      }
    }

    const classicResults = evaluateClassicHistogramGroups(
      quantile,
      groups.values(),
      timestamp,
      context,
      delayedNameRemoval,
    );
    return {
      kind: 'vector',
      samples: [...classicResults, ...nativeResults],
    } as FloatPromQLVector;
  }

  async histogramQuantileCooperatively(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
    delayedNameRemoval = false,
    dropTypeAndUnitLabels = false,
  ): Promise<FloatPromQLVector> {
    const quantile = asScalar(args[0]!, 'histogram_quantile');
    const input = asVector(args[1]!, 'histogram_quantile');
    if (input.samples.length > 0) {
      annotateInvalidQuantile(context, quantile);
    }
    const { groups, nativeResults, progress } =
      await collectCooperativeHistogramSamples(
        quantile,
        input.samples,
        timestamp,
        context,
        delayedNameRemoval,
        dropTypeAndUnitLabels,
      );
    const classicResults: FloatSample[] = [];
    for (const group of groups.values()) {
      classicResults.push(
        await evaluateClassicHistogramGroupCooperatively(
          quantile,
          group,
          timestamp,
          context,
          delayedNameRemoval,
          progress,
        ),
      );
      await cooperativeHistogramCheckpoint(progress, context);
    }
    context.checkTimeout(true);
    return {
      kind: 'vector',
      samples: [...classicResults, ...nativeResults],
    } as FloatPromQLVector;
  }

  extrapolatedValue(
    samples: readonly FloatSample[],
    delta: number,
    rangeStart: number,
    rangeEnd: number,
    isCounter: boolean,
    useStartTimestamps = false,
  ): number {
    const first = samples[0];
    const last = samples.at(-1);
    if (!first || !last) {
      return Number.NaN;
    }
    const factor = extrapolationFactor(
      first.timestamp,
      last.timestamp,
      samples.length,
      rangeStart,
      rangeEnd,
      isCounter ? { firstValue: first.value, delta } : undefined,
      isCounter && useStartTimestamps ? first.startTimestamp : undefined,
    );
    return delta * factor;
  }

  labelReplace(
    args: readonly PromQLValue[],
    timestamp: number,
    delayedNameRemoval = false,
    cache?: LabelTransformationCache,
  ): PromQLVector {
    const input = asVector(args[0]!, 'label_replace');
    const destination = asString(args[1]!, 'label_replace');
    validateLabelName(destination);
    const replacement = asString(args[2]!, 'label_replace');
    const source = asString(args[3]!, 'label_replace');
    const pattern = asString(args[4]!, 'label_replace');
    const copiesWholeSource =
      pattern === '(.*)' && (replacement === '$1' || replacement === '${1}');
    const cacheKey = JSON.stringify([
      'label_replace',
      destination,
      replacement,
      source,
      pattern,
    ]);
    return vector(
      input.samples.map((sample) => {
        const labels = transformedLabels(cache, sample.labels, cacheKey, () => {
          const sourceValue = getLabel(sample.labels, source) ?? '';
          const replaced = copiesWholeSource
            ? sourceValue
            : replacePrometheusRegex(sourceValue, pattern, replacement);
          return replaced === undefined
            ? null
            : replaceLabel(sample.labels, destination, replaced);
        });
        if (labels === null) {
          return sample;
        }
        const result = vectorSampleWithLabels(sample, labels);
        return withDropMetricNameMarker(
          result,
          destination === '__name__'
            ? false
            : delayedNameRemoval && hasDropMetricNameMarker(sample),
        );
      }),
    );
  }

  labelJoin(
    args: readonly PromQLValue[],
    timestamp: number,
    delayedNameRemoval = false,
    cache?: LabelTransformationCache,
  ): PromQLVector {
    const input = asVector(args[0]!, 'label_join');
    const destination = asString(args[1]!, 'label_join');
    validateLabelName(destination);
    const separator = asString(args[2]!, 'label_join');
    const sourceLabels = args
      .slice(3)
      .map((value) => asString(value, 'label_join'));
    const transformLabels = this.createLabelJoinLabelTransformer(
      destination,
      separator,
      sourceLabels,
      cache,
    );
    return vector(
      input.samples.map((sample) => {
        const labels = transformLabels(sample.labels);
        const result = vectorSampleWithLabels(sample, labels);
        return withDropMetricNameMarker(
          result,
          destination === '__name__'
            ? false
            : delayedNameRemoval && hasDropMetricNameMarker(sample),
        );
      }),
    );
  }

  createLabelJoinLabelTransformer(
    destination: string,
    separator: string,
    sourceLabels: readonly string[],
    cache?: LabelTransformationCache,
  ): (labels: readonly Label[]) => readonly Label[] {
    validateLabelName(destination);
    const cacheKey = JSON.stringify([
      'label_join',
      destination,
      separator,
      ...sourceLabels,
    ]);
    return (labels) =>
      transformedLabels(cache, labels, cacheKey, () => {
        const value = sourceLabels
          .map((name) => getLabel(labels, name) ?? '')
          .join(separator);
        return replaceLabel(labels, destination, value);
      })!;
  }
}
