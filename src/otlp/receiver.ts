import type { OtlpConfig } from '../config/index.js';
import type { TimeSeriesDatabase } from '../tsdb/database.js';
import { OtlpDeltaToCumulativeProcessor } from './delta.js';
import { decodeOtlpMetricsRequestJson } from './json.js';
import { decodeOtlpMetricsRequestProtobuf } from './protobuf.js';
import { translateOtlpMetrics } from './translate.js';
import type { OtlpMetricData } from './types.js';
import { OtlpRequestError, parseOtlpInput } from './errors.js';

export type OtlpEncoding = 'json' | 'protobuf';
export { OtlpRequestError } from './errors.js';

export type OtlpReceiverMetrics = Readonly<{
  requests: number;
  errors: number;
  acceptedDataPoints: number;
  rejectedDataPoints: number;
  requestDurationSeconds: number;
}>;

const maxOtlpRequestBytes = 8 * 1024 * 1024;
const maxOtlpTimestampAheadMs = 10 * 60 * 1_000;

function dataPointCount(data: OtlpMetricData): number {
  return data.dataPoints.length;
}

export class OtlpMetricsReceiver {
  private readonly deltaProcessor: OtlpDeltaToCumulativeProcessor;
  private deltaQueue: Promise<void> = Promise.resolve();
  private activeRequests = 0;

  tryAcquireRequest(): (() => void) | undefined {
    if (this.activeRequests >= this.maxConcurrentRequests) {
      return undefined;
    }
    this.activeRequests += 1;
    let released = false;
    return () => {
      if (!released) {
        this.activeRequests -= 1;
        released = true;
      }
    };
  }
  private requests = 0;
  private errors = 0;
  private acceptedDataPoints = 0;
  private rejectedDataPoints = 0;
  private requestDurationSeconds = 0;

  constructor(
    private readonly database: TimeSeriesDatabase,
    private readonly enableDeltaToCumulative = false,
    private readonly enableNativeDeltaIngestion = false,
    private readonly enableTypeAndUnitLabels = false,
    readonly maxRequestBytes = maxOtlpRequestBytes,
    readonly maxConcurrentRequests = 2,
  ) {
    if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0) {
      throw new RangeError(
        'OTLP request limit must be a positive safe integer',
      );
    }
    if (
      !Number.isSafeInteger(maxConcurrentRequests) ||
      maxConcurrentRequests <= 0
    ) {
      throw new RangeError(
        'OTLP concurrency limit must be a positive safe integer',
      );
    }
    if (enableDeltaToCumulative && enableNativeDeltaIngestion) {
      throw new TypeError(
        'OTLP delta conversion and native delta ' +
          'ingestion cannot be enabled together',
      );
    }
    this.deltaProcessor = new OtlpDeltaToCumulativeProcessor();
  }

  ingest(payload: Buffer, encoding: OtlpEncoding, config: OtlpConfig) {
    if (!this.enableDeltaToCumulative) {
      return this.ingestRequest(payload, encoding, config);
    }
    const operation = this.deltaQueue.then(() =>
      this.ingestRequest(payload, encoding, config),
    );
    this.deltaQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async ingestRequest(
    payload: Buffer,
    encoding: OtlpEncoding,
    config: OtlpConfig,
  ) {
    this.requests += 1;
    const startedAt = performance.now();
    try {
      if (payload.length > this.maxRequestBytes) {
        throw new RangeError(
          `OTLP request exceeds ${this.maxRequestBytes} bytes`,
        );
      }
      const request = parseOtlpInput(() =>
        encoding === 'json'
          ? decodeOtlpMetricsRequestJson(payload)
          : decodeOtlpMetricsRequestProtobuf(payload),
      );
      const transaction = this.enableDeltaToCumulative
        ? this.deltaProcessor.stage(request)
        : undefined;
      const normalized = transaction?.request ?? request;
      const maxTimestamp = Date.now() + maxOtlpTimestampAheadMs;
      const translated = translateOtlpMetrics(
        normalized,
        config,
        this.enableDeltaToCumulative
          ? (point) => this.deltaProcessor.getRejection(point)
          : undefined,
        this.enableNativeDeltaIngestion,
        this.enableTypeAndUnitLabels,
      );
      const totalDataPoints = normalized.resourceMetrics.reduce(
        (total, resource) =>
          total +
          resource.scopeMetrics.reduce(
            (scopeTotal, scope) =>
              scopeTotal +
              scope.metrics.reduce(
                (metricTotal, metric) =>
                  metricTotal + dataPointCount(metric.data),
                0,
              ),
            0,
          ),
        0,
      );
      if (
        translated.samples.some((sample) => sample.timestamp > maxTimestamp)
      ) {
        throw new OtlpRequestError(
          'OTLP sample timestamp is too far in the future',
        );
      }
      const exemplars = translated.exemplars.filter(
        (exemplar) => exemplar.timestamp <= maxTimestamp,
      );
      await this.database.appendWithData(
        translated.samples,
        exemplars,
        translated.metadata,
        'otlp',
      );
      transaction?.commit();
      this.acceptedDataPoints += Math.max(
        0,
        totalDataPoints - translated.rejectedDataPoints,
      );
      this.rejectedDataPoints += translated.rejectedDataPoints;
      return exemplars.length === translated.exemplars.length
        ? translated
        : Object.freeze({ ...translated, exemplars: Object.freeze(exemplars) });
    } catch (error) {
      this.errors += 1;
      throw error;
    } finally {
      this.requestDurationSeconds += (performance.now() - startedAt) / 1_000;
    }
  }

  getMetrics(): OtlpReceiverMetrics {
    return Object.freeze({
      requests: this.requests,
      errors: this.errors,
      acceptedDataPoints: this.acceptedDataPoints,
      rejectedDataPoints: this.rejectedDataPoints,
      requestDurationSeconds: this.requestDurationSeconds,
    });
  }
}

export { maxOtlpRequestBytes as MAX_OTLP_REQUEST_BYTES };
