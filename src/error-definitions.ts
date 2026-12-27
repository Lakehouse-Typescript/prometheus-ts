export class ExpositionParseError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`Line ${line}: ${message}`);
    this.name = 'ExpositionParseError';
  }
}

export class HttpBadRequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HttpBadRequestError';
  }
}

export class NativeHistogramBucketLimitError extends RangeError {
  constructor() {
    super('native histogram bucket limit cannot be satisfied');
    this.name = 'NativeHistogramBucketLimitError';
  }
}

export class OtlpHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'OtlpHttpError';
  }
}

export class OtlpRequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OtlpRequestError';
  }
}

export class PrometheusWalCorruptionError extends Error {
  constructor(
    readonly path: string,
    readonly offset: number,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Prometheus WAL corruption in ${path} at byte ${offset}: ${detail}`,
      { cause },
    );
    this.name = 'PrometheusWalCorruptionError';
  }
}

export class PromQLParseError extends SyntaxError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PromQLParseError';
  }
}

export class PromQLQueryCostLimitError extends Error {
  constructor(
    readonly limitName: 'max_series' | 'max_samples_read',
    readonly limit: number,
  ) {
    super(`Query exceeded the configured ${limitName} limit of ${limit}`);
    this.name = 'PromQLQueryCostLimitError';
  }
}

export class PromQLQueryExecutionError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = 'PromQLQueryExecutionError';
  }
}

export class PromQLQueryResourceLimitError extends Error {
  constructor(readonly limit: number) {
    super(
      `Query exceeded the shared in-flight resource limit of ${limit} units`,
    );
    this.name = 'PromQLQueryResourceLimitError';
  }
}

export class PromQLQuerySampleLimitError extends Error {
  constructor() {
    super('Query exceeded the configured sample limit');
    this.name = 'PromQLQuerySampleLimitError';
  }
}

export class PromQLQueryTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    readonly reason: 'timeout' | 'max_duration' = 'timeout',
  ) {
    super(`Query timed out after ${timeoutMs}ms`);
    this.name = 'PromQLQueryTimeoutError';
  }
}

export class RemoteReadHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RemoteReadHttpError';
  }
}

export class RemoteReadUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteReadUnsupportedError';
  }
}

export class RemoteWriteHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RemoteWriteHttpError';
  }
}

export class RemoteWritePayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteWritePayloadTooLargeError';
  }
}

export class RemoteWriteUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteWriteUnsupportedError';
  }
}

export class ScrapeBodySizeLimitError extends RangeError {
  constructor(limit: number) {
    super(
      `Scrape response exceeds the configured ${limit}-byte body size limit`,
    );
    this.name = 'ScrapeBodySizeLimitError';
  }
}

/** Match PromQLQueryCostLimitError and optionally narrow its limitName. */
export function isPromQLQueryCostLimitError<
  Value extends PromQLQueryCostLimitError['limitName'],
>(
  error: unknown, limit: Value, ...others: Value[]
): error is PromQLQueryCostLimitError & { readonly limitName: Value };
export function isPromQLQueryCostLimitError(
  error: unknown, ...limits: PromQLQueryCostLimitError['limitName'][]
): error is PromQLQueryCostLimitError;
export function isPromQLQueryCostLimitError(
  error: unknown, ...limits: PromQLQueryCostLimitError['limitName'][]
): error is PromQLQueryCostLimitError {
  return error instanceof PromQLQueryCostLimitError &&
    (limits.length === 0 || limits.includes(error.limitName));
}
