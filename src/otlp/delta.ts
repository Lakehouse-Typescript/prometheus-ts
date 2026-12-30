import type {
  OtlpExponentialHistogramPoint,
  OtlpHistogramPoint,
  OtlpMetric,
  OtlpNumberPoint,
  OtlpRequest,
} from './types.js';
import { MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA } from '../model/histogram.js';
import { OtlpRequestError } from './errors.js';
import { createHash } from 'node:crypto';

const uint64Max = (1n << 64n) - 1n;
const noRecordedValueMask = 1;

type DeltaState = (
  | Readonly<{ kind: 'sum'; startTime: bigint; endTime: bigint; value: number }>
  | Readonly<{
      kind: 'histogram';
      startTime: bigint;
      endTime: bigint;
      count: bigint;
      sum: number | undefined;
      bounds: readonly number[];
      bucketCounts: readonly bigint[];
    }>
  | Readonly<{
      kind: 'exponentialHistogram';
      startTime: bigint;
      endTime: bigint;
      scale: number;
      zeroThreshold: number;
      count: bigint;
      sum: number;
      zeroCount: bigint;
      positive: ReadonlyMap<number, bigint>;
      negative: ReadonlyMap<number, bigint>;
    }>
) &
  Readonly<{ inputStart: bigint; inputFingerprint: string }>;

type DeltaPoint =
  OtlpNumberPoint | OtlpHistogramPoint | OtlpExponentialHistogramPoint;

function pointFingerprint(point: DeltaPoint): string {
  const { attributes: _attributes, exemplars: _exemplars, ...data } = point;
  return createHash('sha256')
    .update(
      JSON.stringify(data, (_key, value: unknown) => {
        if (typeof value === 'bigint') {
          return `${value}n`;
        }
        if (typeof value === 'number' && !Number.isFinite(value)) {
          return String(value);
        }
        return value;
      }),
    )
    .digest('hex');
}

function attributeValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
  ) {
    return String(value);
  }
  return JSON.stringify(value) ?? String(value);
}

function labelsKey(attributes: OtlpNumberPoint['attributes']): string {
  return JSON.stringify(
    attributes
      .map(({ key, value }) => [key, attributeValue(value)])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}

function mergeBuckets(
  previous: ReadonlyMap<number, bigint> | undefined,
  previousScale: number,
  input: OtlpExponentialHistogramPoint['positive'],
  sourceScale: number,
  targetScale: number,
): Map<number, bigint> {
  const merged = new Map<number, bigint>();
  function add(index: number, count: bigint, shift: number): void {
    if (count === 0n) {return;}
    const bucket = shift >= 53
      ? (index < 0 ? -1 : 0)
      : Math.floor(index / 2 ** shift);
    merged.set(bucket, (merged.get(bucket) ?? 0n) + count);
  }
  // Rebin only populated buckets. A sparse pair can span a million slots.
  if (previous) {
    for (const [index, count] of previous) {
      add(index, count, previousScale - targetScale);
    }
  }
  input.bucketCounts.forEach((count, index) => {
    add(input.offset + index, count, sourceScale - targetScale);
  });
  return merged;
}

function denseBuckets(
  buckets: ReadonlyMap<number, bigint>,
): Readonly<{ offset: number; bucketCounts: readonly bigint[] }> {
  if (buckets.size === 0) {
    return Object.freeze({ offset: 0, bucketCounts: Object.freeze([]) });
  }
  const indices = [...buckets.keys()].sort((left, right) => left - right);
  const offset = indices[0] ?? 0;
  const end = indices[indices.length - 1] ?? offset;
  if (end - offset >= 1_000_000) {
    throw new OtlpRequestError(
      'OTLP exponential histogram span exceeds one million buckets',
    );
  }
  const bucketCounts = Array.from(
    { length: end - offset + 1 },
    (_, index) => buckets.get(offset + index) ?? 0n,
  );
  return Object.freeze({ offset, bucketCounts: Object.freeze(bucketCounts) });
}

function isContiguous(
  previous: DeltaState | undefined,
  startTime: bigint,
): previous is DeltaState {
  return previous !== undefined && previous.endTime === startTime;
}

function validInterval(
  point: Readonly<{
    startTimeUnixNano: bigint;
    timeUnixNano: bigint;
    flags: number;
  }>,
): boolean {
  return (
    point.timeUnixNano > 0n &&
    (isStale(point.flags) ||
      point.startTimeUnixNano === 0n ||
      point.startTimeUnixNano <= point.timeUnixNano)
  );
}

function isStale(flags: number): boolean {
  return (flags & noRecordedValueMask) !== 0;
}

function validateDeltaSumPoint(point: OtlpNumberPoint): string | undefined {
  if (!validInterval(point)) {
    return 'OTLP delta datapoint must have a valid time interval';
  }
  if (!isStale(point.flags) && point.value === undefined) {
    return 'OTLP NumberDataPoint is missing a value';
  }
  return undefined;
}

function validateDeltaHistogramPoint(
  point: OtlpHistogramPoint,
): string | undefined {
  if (!validInterval(point)) {
    return 'OTLP delta histogram must have a valid time interval';
  }
  if (isStale(point.flags)) {
    return undefined;
  }
  if (point.bucketCounts.length > 1_000_000) {
    return 'OTLP HistogramDataPoint exceeds one million buckets';
  }
  if (
    point.count < 0n ||
    point.count > uint64Max ||
    point.bucketCounts.some((count) => count < 0n || count > uint64Max)
  ) {
    return 'OTLP HistogramDataPoint counts must be uint64';
  }
  if (point.count === 0n && (point.sum ?? 0) !== 0) {
    return 'OTLP HistogramDataPoint sum must be zero when count is zero';
  }
  if (
    point.bucketCounts.length !== 0 &&
    point.bucketCounts.length !== point.explicitBounds.length + 1
  ) {
    return (
      'OTLP HistogramDataPoint bucketCounts ' +
      'must have one more entry than ' +
      'explicitBounds'
    );
  }
  if (point.bucketCounts.length === 0 && point.explicitBounds.length !== 0) {
    return 'OTLP HistogramDataPoint explicitBounds require bucketCounts';
  }
  for (let index = 0; index < point.explicitBounds.length; index += 1) {
    const bound = point.explicitBounds[index];
    if (
      bound === undefined ||
      !Number.isFinite(bound) ||
      (index > 0 &&
        bound <= (point.explicitBounds[index - 1] ?? Number.NEGATIVE_INFINITY))
    ) {
      return (
        'OTLP HistogramDataPoint explicitBounds ' +
        'must be finite and strictly increasing'
      );
    }
  }
  const bucketTotal = point.bucketCounts.reduce(
    (total, count) => total + count,
    0n,
  );
  if (point.bucketCounts.length > 0 && bucketTotal !== point.count) {
    return 'OTLP HistogramDataPoint bucket counts must equal count';
  }
  return undefined;
}

function validateDeltaExponentialPoint(
  point: OtlpExponentialHistogramPoint,
): string | undefined {
  if (!validInterval(point)) {
    return 'OTLP delta exponential histogram must have a valid time interval';
  }
  if (isStale(point.flags)) {
    return undefined;
  }
  if (!Number.isInteger(point.scale) || point.scale < -4) {
    return (
      'OTLP ExponentialHistogramDataPoint ' +
      'scale ' +
      `${point.scale}` +
      ' is below the Prometheus minimum -4'
    );
  }
  if (!Number.isFinite(point.zeroThreshold) || point.zeroThreshold < 0) {
    return (
      'OTLP ExponentialHistogramDataPoint ' +
      'zeroThreshold must be finite and ' +
      'non-negative'
    );
  }
  if (
    point.positive.bucketCounts.length + point.negative.bucketCounts.length >
    1_000_000
  ) {
    return 'OTLP ExponentialHistogramDataPoint exceeds one million buckets';
  }
  const counts = [
    point.zeroCount,
    ...point.positive.bucketCounts,
    ...point.negative.bucketCounts,
  ];
  if (
    point.count < 0n ||
    point.count > uint64Max ||
    counts.some((count) => count < 0n || count > uint64Max)
  ) {
    return 'OTLP ExponentialHistogramDataPoint counts must be uint64';
  }
  if (point.count === 0n && point.sum !== 0) {
    return (
      'OTLP ExponentialHistogramDataPoint sum ' +
      'must be zero when count is zero'
    );
  }
  const bucketTotal = counts.reduce((total, count) => total + count, 0n);
  if (bucketTotal !== point.count) {
    return 'OTLP ExponentialHistogramDataPoint bucket counts must equal count';
  }
  return undefined;
}

export class OtlpDeltaToCumulativeProcessor {
  private readonly states = new Map<string, DeltaState>();
  private readonly rejections = new WeakMap<object, string>();
  private staged: Map<string, DeltaState> | undefined;

  stage(
    request: OtlpRequest,
  ): Readonly<{ request: OtlpRequest; commit: () => void }> {
    const staged = new Map<string, DeltaState>();
    if (this.staged) {
      throw new Error('An OTLP delta transaction is already active');
    }
    this.staged = staged;
    try {
      const transformed = this.transform(request);
      return Object.freeze({
        request: transformed,
        commit: () => {
          for (const [key, state] of staged) {
            this.remember(key, state);
          }
        },
      });
    } finally {
      this.staged = undefined;
    }
  }

  private previous(key: string): DeltaState | undefined {
    return this.staged?.get(key) ?? this.states.get(key);
  }

  private replay(
    key: string,
    point: DeltaPoint,
  ): 'duplicate' | 'overlap' | undefined {
    const previous = this.previous(key);
    if (
      !previous ||
      (point.timeUnixNano > previous.endTime &&
        (point.startTimeUnixNano === 0n ||
          point.startTimeUnixNano >= previous.endTime))
    ) {
      return undefined;
    }
    if (
      point.timeUnixNano === previous.endTime &&
      point.startTimeUnixNano === previous.inputStart &&
      pointFingerprint(point) === previous.inputFingerprint
    ) {
      return 'duplicate';
    }
    return 'overlap';
  }

  getRejection(point: object): string | undefined {
    return this.rejections.get(point);
  }

  transform(request: OtlpRequest): OtlpRequest {
    const resourceMetrics = request.resourceMetrics.map((resource) => {
      const resourceKey = labelsKey(resource.resourceAttributes);
      return Object.freeze({
        ...resource,
        scopeMetrics: Object.freeze(
          resource.scopeMetrics.map((scope) => {
            const scopeKey = JSON.stringify([
              scope.scope.name,
              scope.scope.version,
              scope.scope.schemaUrl,
              labelsKey(scope.scope.attributes),
            ]);
            return Object.freeze({
              ...scope,
              metrics: Object.freeze(
                scope.metrics.map((metric) =>
                  this.transformMetric(metric, `${resourceKey}:${scopeKey}`),
                ),
              ),
            });
          }),
        ),
      });
    });
    return Object.freeze({ resourceMetrics: Object.freeze(resourceMetrics) });
  }

  private transformMetric(metric: OtlpMetric, prefix: string): OtlpMetric {
    switch (metric.data.kind) {
      case 'sum':
        return this.transformSumMetric(metric, prefix);
      case 'histogram':
        return this.transformHistogramMetric(metric, prefix);
      case 'exponentialHistogram':
        return this.transformExponentialHistogramMetric(metric, prefix);
      case 'gauge':
      case 'summary':
        return metric;
    }
  }

  private transformSumMetric(metric: OtlpMetric, prefix: string): OtlpMetric {
    const data = metric.data;
    if (data.kind !== 'sum' || data.aggregationTemporality !== 1) {
      return metric;
    }
    const dataPoints = data.dataPoints
      .map((point): OtlpNumberPoint | undefined => {
        const invalid = validateDeltaSumPoint(point);
        if (invalid) {
          return this.reject(point, invalid);
        }
        if (isStale(point.flags)) {
          return point;
        }
        if (point.value === undefined) {
          return this.reject(
            point,
            'OTLP NumberDataPoint is missing a value',
          );
        }
        const key =
          `${prefix}` +
          ':' +
          `${metric.name}` +
          ':' +
          `${metric.unit}` +
          ':sum:' +
          `${data.isMonotonic}` +
          ':' +
          `${labelsKey(point.attributes)}`;
        const replay = this.replay(key, point);
        if (replay === 'duplicate') {
          return undefined;
        }
        if (replay === 'overlap') {
          return this.reject(
            point,
            'OTLP delta interval overlaps a previously processed interval',
          );
        }
        const previous = this.previous(key);
        const contiguous =
          isContiguous(previous, point.startTimeUnixNano) &&
          previous.kind === 'sum';
        const state: DeltaState = Object.freeze({
          kind: 'sum',
          startTime: contiguous
            ? previous.startTime
            : point.startTimeUnixNano,
          endTime: point.timeUnixNano,
          inputStart: point.startTimeUnixNano,
          inputFingerprint: pointFingerprint(point),
          value: (contiguous ? previous.value : 0) + point.value,
        });
        this.remember(key, state);
        return Object.freeze({
          ...point,
          startTimeUnixNano: state.startTime,
          value: state.value,
        });
      })
      .filter((point): point is OtlpNumberPoint => point !== undefined);
    return Object.freeze({
      ...metric,
      data: Object.freeze({
        ...data,
        aggregationTemporality: 2,
        dataPoints: Object.freeze(dataPoints),
      }),
    });
  }

  private transformHistogramMetric(
    metric: OtlpMetric,
    prefix: string,
  ): OtlpMetric {
    const data = metric.data;
    if (data.kind !== 'histogram' || data.aggregationTemporality !== 1) {
      return metric;
    }
    const dataPoints = data.dataPoints
      .map((point): OtlpHistogramPoint | undefined => {
        const invalid = validateDeltaHistogramPoint(point);
        if (invalid) {
          return this.reject(point, invalid);
        }
        if (isStale(point.flags)) {
          return point;
        }
        const key =
          `${prefix}` +
          ':' +
          `${metric.name}` +
          ':' +
          `${metric.unit}` +
          ':histogram:' +
          `${labelsKey(point.attributes)}`;
        const replay = this.replay(key, point);
        if (replay === 'duplicate') {
          return undefined;
        }
        if (replay === 'overlap') {
          return this.reject(
            point,
            'OTLP delta interval overlaps a previously processed interval',
          );
        }
        const previous = this.previous(key);
        const contiguous =
          isContiguous(previous, point.startTimeUnixNano) &&
          previous.kind === 'histogram' &&
          previous.bounds.length === point.explicitBounds.length &&
          previous.bounds.every(
            (bound, index) => bound === point.explicitBounds[index],
          );
        const state: DeltaState = Object.freeze({
          kind: 'histogram',
          startTime: contiguous
            ? previous.startTime
            : point.startTimeUnixNano,
          endTime: point.timeUnixNano,
          inputStart: point.startTimeUnixNano,
          inputFingerprint: pointFingerprint(point),
          count: (contiguous ? previous.count : 0n) + point.count,
          sum: point.sum === undefined ||
            (contiguous && previous.sum === undefined)
            ? undefined
            : (contiguous ? previous.sum! : 0) + point.sum,
          bounds: point.explicitBounds,
          bucketCounts: Object.freeze(
            point.bucketCounts.map((count, index) => {
              if (!contiguous) {return count;}
              // With no bounds, a count-only interval belongs entirely
              // to the sole +Inf bucket of the following interval.
              return count + (previous.bucketCounts[index] ?? previous.count);
            }),
          ),
        });
        if (
          state.count > uint64Max ||
          state.bucketCounts.some((count) => count > uint64Max)
        ) {
          return this.reject(
            point,
            'Cumulative OTLP HistogramDataPoint counts exceed uint64',
          );
        }
        this.remember(key, state);
        const { sum: _sum, ...rest } = point;
        return Object.freeze({
          ...rest,
          startTimeUnixNano: state.startTime,
          count: state.count,
          ...(state.sum === undefined ? {} : { sum: state.sum }),
          bucketCounts: state.bucketCounts,
        });
      })
      .filter((point): point is OtlpHistogramPoint => point !== undefined);
    return Object.freeze({
      ...metric,
      data: Object.freeze({
        ...data,
        aggregationTemporality: 2,
        dataPoints: Object.freeze(dataPoints),
      }),
    });
  }

  private transformExponentialHistogramMetric(
    metric: OtlpMetric,
    prefix: string,
  ): OtlpMetric {
    const data = metric.data;
    if (
      data.kind !== 'exponentialHistogram' ||
      data.aggregationTemporality !== 1
    ) {
      return metric;
    }
    const dataPoints = data.dataPoints
      .map((point): OtlpExponentialHistogramPoint | undefined => {
        const invalid = validateDeltaExponentialPoint(point);
        return invalid
          ? this.reject(point, invalid)
          : this.transformExponentialPoint(
              metric.name,
              metric.unit,
              prefix,
              point,
            );
      })
      .filter(
        (point): point is OtlpExponentialHistogramPoint =>
          point !== undefined,
      );
    return Object.freeze({
      ...metric,
      data: Object.freeze({
        ...data,
        aggregationTemporality: 2,
        dataPoints: Object.freeze(dataPoints),
      }),
    });
  }

  private transformExponentialPoint(
    metricName: string,
    unit: string,
    prefix: string,
    point: OtlpExponentialHistogramPoint,
  ): OtlpExponentialHistogramPoint | undefined {
    if (isStale(point.flags)) {
      return point;
    }
    const key =
      `${prefix}` +
      ':' +
      `${metricName}` +
      ':' +
      `${unit}` +
      ':exponentialHistogram:' +
      `${labelsKey(point.attributes)}`;
    const replay = this.replay(key, point);
    if (replay === 'duplicate') {
      return undefined;
    }
    if (replay === 'overlap') {
      return this.reject(
        point,
        'OTLP delta interval overlaps a previously processed interval',
      );
    }
    const previous = this.previous(key);
    const contiguous =
      isContiguous(previous, point.startTimeUnixNano) &&
      previous.kind === 'exponentialHistogram' &&
      previous.zeroThreshold === point.zeroThreshold;
    const previousScale = contiguous ? previous.scale : point.scale;
    // Normalize before spanning consecutive intervals. Two nearby values
    // at OTLP scale 20 can be millions of source buckets apart.
    const targetScale = Math.min(
      previousScale, point.scale, MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA,
    );
    const positive = mergeBuckets(
      contiguous ? previous.positive : undefined, previousScale,
      point.positive, point.scale, targetScale,
    );
    const negative = mergeBuckets(
      contiguous ? previous.negative : undefined, previousScale,
      point.negative, point.scale, targetScale,
    );
    const state: DeltaState = Object.freeze({
      kind: 'exponentialHistogram',
      startTime: contiguous ? previous.startTime : point.startTimeUnixNano,
      endTime: point.timeUnixNano,
      inputStart: point.startTimeUnixNano,
      inputFingerprint: pointFingerprint(point),
      scale: targetScale,
      zeroThreshold: point.zeroThreshold,
      count: (contiguous ? previous.count : 0n) + point.count,
      sum: (contiguous ? previous.sum : 0) + point.sum,
      zeroCount: (contiguous ? previous.zeroCount : 0n) + point.zeroCount,
      positive,
      negative,
    });
    const cumulativeBucketTotal = [
      state.zeroCount,
      ...positive.values(),
      ...negative.values(),
    ].reduce((total, count) => total + count, 0n);
    if (
      state.count > uint64Max ||
      [...positive.values(), ...negative.values()].some(
        (count) => count > uint64Max,
      ) ||
      cumulativeBucketTotal !== state.count
    ) {
      return this.reject(
        point,
        'Cumulative OTLP ExponentialHistogramDataPoint counts exceed uint64',
      );
    }
    let positiveBuckets: Readonly<{
      offset: number;
      bucketCounts: readonly bigint[];
    }>;
    let negativeBuckets: Readonly<{
      offset: number;
      bucketCounts: readonly bigint[];
    }>;
    try {
      positiveBuckets = denseBuckets(state.positive);
      negativeBuckets = denseBuckets(state.negative);
    } catch (error) {
      return this.reject(
        point,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (
      positiveBuckets.bucketCounts.length +
        negativeBuckets.bucketCounts.length >
      1_000_000
    ) {
      return this.reject(
        point,
        'Cumulative OTLP ExponentialHistogramDa' +
          'taPoint exceeds one million buckets',
      );
    }
    this.remember(key, state);
    return Object.freeze({
      ...point,
      startTimeUnixNano: state.startTime,
      count: state.count,
      sum: state.sum,
      scale: state.scale,
      zeroCount: state.zeroCount,
      positive: positiveBuckets,
      negative: negativeBuckets,
    });
  }

  private remember(key: string, state: DeltaState): void {
    if (this.staged) {
      this.staged.set(key, state);
      return;
    }
    this.states.delete(key);
    this.states.set(key, state);
    while (this.states.size > 100_000) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.states.delete(oldest);
    }
  }

  private reject<T extends object>(point: T, message: string): T {
    this.rejections.set(point, message);
    return point;
  }
}
