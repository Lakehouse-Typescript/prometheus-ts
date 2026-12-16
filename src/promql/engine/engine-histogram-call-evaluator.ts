import type { PromQLCallEvaluationContext } from './engine-runtime.js';
import type {
  CallExpression,
  PromQLValue,
  PromQLVectorSample,
} from '../ast.js';
import type { Label } from '../../model/index.js';
import { isNativeHistogramSample } from '../../model/sample.js';
import { histogramCountAsNumber } from './engine-statistics.js';
import {
  addQueryAnnotation,
  queryMetricDescription,
  type PromQLQueryContext,
} from './engine-query-cost.js';
import {
  asScalar,
  asString,
  asVector,
  histogramFunctionValue,
  scalar,
  vector,
} from './engine-label-matching.js';
import {
  withDropMetricNameMarker,
  hasDropMetricNameMarker,
} from './engine-query-context.js';
import {
  nativeHistogramFraction,
  nativeHistogramStdvar,
  classicHistogramFraction,
} from './engine-histogram-functions.js';
import {
  addClassicHistogramFractionBucket,
  appendHistogramQuantileLabels,
} from './engine-call-utils.js';

type MetricOutputLabels = (
  labels: readonly Label[],
) => readonly Label[];

export class PromQLHistogramCallEvaluationService {
  constructor(
    private readonly runtime: PromQLCallEvaluationContext,
    private readonly metricOutputLabels: MetricOutputLabels,
  ) {}

  evaluateHistogramQuantile(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    return this.runtime.histogramQuantile.histogramQuantile(
      args,
      timestamp,
      context,
      this.runtime.state.enableDelayedNameRemoval,
      this.runtime.state.enableTypeAndUnitLabels,
    );
  }

  evaluateHistogramQuantiles(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const input = asVector(args[0]!, 'histogram_quantiles');
    const labelName = asString(args[1]!, 'histogram_quantiles');
    const results: PromQLVectorSample[] = [];
    for (const quantileValue of args.slice(2)) {
      const quantileScalar = scalar(
        asScalar(quantileValue, 'histogram_quantiles'),
      );
      const quantileResult = this.runtime.histogramQuantile.histogramQuantile(
        [quantileScalar, input],
        timestamp,
        context,
        this.runtime.state.enableDelayedNameRemoval,
        this.runtime.state.enableTypeAndUnitLabels,
      );
      appendHistogramQuantileLabels(
        results,
        quantileResult.samples,
        labelName,
        quantileScalar.value,
        timestamp,
        this.runtime.state.enableDelayedNameRemoval,
      );
    }
    return vector(results);
  }

  evaluateHistogramFraction(
    args: readonly PromQLValue[],
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const lower = asScalar(args[0]!, 'histogram_fraction');
    const upper = asScalar(args[1]!, 'histogram_fraction');
    const input = asVector(args[2]!, 'histogram_fraction');
    const groups = new Map<
      string,
      {
        labels: readonly Label[];
        buckets: { upperBound: number; count: number }[];
      }
    >();
    const results: PromQLVectorSample[] = [];
    for (const sample of input.samples) {
      this.appendHistogramFractionSample(
        sample,
        lower,
        upper,
        timestamp,
        context,
        groups,
        results,
      );
    }
    for (const group of groups.values()) {
      results.push(
        withDropMetricNameMarker(
          {
            labels: group.labels,
            timestamp,
            value: classicHistogramFraction(lower, upper, group.buckets),
          },
          this.runtime.state.enableDelayedNameRemoval,
        ),
      );
    }
    return vector(results);
  }

  appendHistogramFractionSample(
    sample: PromQLVectorSample,
    lower: number,
    upper: number,
    timestamp: number,
    context: PromQLQueryContext,
    groups: Map<
      string,
      {
        labels: readonly Label[];
        buckets: { upperBound: number; count: number }[];
      }
    >,
    results: PromQLVectorSample[],
  ): void {
    if (isNativeHistogramSample(sample)) {
      const fraction = nativeHistogramFraction(lower, upper, sample.histogram);
      if (fraction.hasNaNObservations) {
        addQueryAnnotation(
          context,
          'info',
          'PromQL histogram_fraction counted only ' +
            'bucketed observations for ' +
            `${queryMetricDescription(sample.labels)}` +
            ' because NaN observations are not ' +
            'assigned to buckets.',
        );
      }
      results.push(
        withDropMetricNameMarker(
          {
            labels: this.metricOutputLabels(sample.labels),
            timestamp,
            value: fraction.value,
          },
          this.runtime.state.enableDelayedNameRemoval ||
            hasDropMetricNameMarker(sample),
        ),
      );
      return;
    }
    addClassicHistogramFractionBucket(
      groups,
      sample,
      this.runtime.state.enableDelayedNameRemoval,
      this.runtime.state.enableTypeAndUnitLabels,
    );
  }
  evaluateHistogramSummary(
    expression: CallExpression,
    timestamp: number,
    context: PromQLQueryContext,
  ): PromQLValue {
    const input = asVector(
      this.runtime.metricNameFinalization.evaluateExpression(
        expression.arguments[0]!,
        timestamp,
        context,
      ),
      expression.name,
    );
    const results: PromQLVectorSample[] = [];
    for (const sample of input.samples) {
      if (!isNativeHistogramSample(sample)) {
        continue;
      }
      const count = histogramCountAsNumber(sample.histogram.count);
      const variance =
        expression.name === 'histogram_stdvar' ||
        expression.name === 'histogram_stddev'
          ? nativeHistogramStdvar(sample.histogram)
          : undefined;
      results.push(
        withDropMetricNameMarker(
          {
            labels: this.metricOutputLabels(sample.labels),
            timestamp,
            value: histogramFunctionValue(
              expression.name,
              count,
              sample.histogram.sum,
              variance,
            ),
          },
          this.runtime.state.enableDelayedNameRemoval ||
            hasDropMetricNameMarker(sample),
        ),
      );
    }
    return vector(results);
  }

}
