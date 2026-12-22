import type { QueryExecutionContext } from '../../storage/interfaces.js';
import { estimateLabelSetBytes } from '../../storage/query-memory.js';
import { sampleReadUnits, type Sample } from '../../model/sample.js';
import {
  PromQLQuerySampleLimitError,
  PromQLQueryCostLimitError,
  type PromQLQueryPreparationLimiter,
} from './engine-query-context.js';

const preparedSeriesUnits = 8;

export class QueryPreparationResourceManager {
  private preparedSampleUnits = 0;

  private reservedQueryUnits = 0;

  private queryReservationReleased = false;

  private reservedQueryResultUnits = 0;

  private queryResultLeaseTransferred = false;

  private queryResultUnitsReleased = false;
  private reservedQueryResultLabelUnits = 0;
  private preparedSeries = 0;

  constructor(
    private readonly limiter: PromQLQueryPreparationLimiter,
    private readonly maxSamplesPerQuery: number,
    private readonly maxPreparedSeries = 100_000,
  ) {}

  releaseQueryResultUnits = (): void => {
    if (this.queryResultUnitsReleased) {
      return;
    }
    this.queryResultUnitsReleased = true;
    this.limiter.release(this.reservedQueryResultUnits);
    this.limiter.release(this.reservedQueryResultLabelUnits);
    this.reservedQueryResultUnits = 0;
    this.reservedQueryResultLabelUnits = 0;
  };

  reserveQueryResultUnits = (units: number): void => {
    if (this.queryReservationReleased) {
      throw new DOMException(
        'Query execution is already finished',
        'AbortError',
      );
    }
    if (units > this.maxSamplesPerQuery - this.reservedQueryResultUnits) {
      throw new PromQLQuerySampleLimitError();
    }
    this.limiter.reserve(units);
    this.reservedQueryResultUnits += units;
  };

  reserveQueryResultSample = (sample: Sample): void => {
    this.reserveQueryResultUnits(sampleReadUnits(sample));
    const units = Math.ceil(estimateLabelSetBytes(sample.labels) / 1_024);
    this.limiter.reserve(units);
    this.reservedQueryResultLabelUnits += units;
  };

  recordPreparedSampleUnits = (units: number): void => {
    if (!Number.isSafeInteger(units) || units <= 0) {
      throw new RangeError(
        'Prepared query sample units must be a positive safe integer',
      );
    }
    if (units > this.maxSamplesPerQuery - this.preparedSampleUnits) {
      throw new PromQLQuerySampleLimitError();
    }
    this.reserveQueryUnits(units);
    this.preparedSampleUnits += units;
  };

  transferQueryResultLease = (): (() => void) => {
    if (this.queryReservationReleased || this.queryResultLeaseTransferred) {
      throw new Error('Query result resource lease is unavailable');
    }
    this.queryResultLeaseTransferred = true;
    return this.releaseQueryResultUnits;
  };

  reserveQueryUnits = (units: number): (() => void) => {
    if (this.queryReservationReleased) {
      throw new DOMException(
        'Query preparation is already finished',
        'AbortError',
      );
    }
    this.limiter.reserve(units);
    this.reservedQueryUnits += units;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (this.queryReservationReleased) {
        return;
      }
      this.reservedQueryUnits -= units;
      this.limiter.release(units);
    };
  };

  releasePreparedSamples = (): void => {
    if (this.queryReservationReleased) {
      return;
    }
    this.queryReservationReleased = true;
    this.limiter.release(this.reservedQueryUnits);
    this.reservedQueryUnits = 0;
    if (!this.queryResultLeaseTransferred) {
      this.releaseQueryResultUnits();
    }
  };

  createContext(
    controller: AbortController,
    deadline: number,
    checkTimeout: (force?: boolean) => void,
    onWarning?: (message: string) => void,
  ): QueryExecutionContext {
    let timeoutChecks = 0;
    return Object.freeze({
      signal: controller.signal,
      ...(onWarning === undefined ? {} : { onWarning }),
      checkTimeout: () => {
        if (controller.signal.aborted) {
          checkTimeout(true);
          throw controller.signal.reason;
        }
        if ((timeoutChecks++ & 0xff) === 0 && Date.now() >= deadline) {
          checkTimeout(true);
        }
        checkTimeout();
      },
      onSamplePrepared: (sample: Sample) =>
        this.recordPreparedSampleUnits(sampleReadUnits(sample)),
      onPreparedSampleUnits: this.recordPreparedSampleUnits,
      onPreparedSeries: (count: number, bytes?: number) => {
        if (count > this.maxPreparedSeries - this.preparedSeries) {
          throw new PromQLQueryCostLimitError('max_series',
            this.maxPreparedSeries);
        }
        this.preparedSeries += count;
        this.reserveQueryUnits(bytes === undefined
          ? count * preparedSeriesUnits : Math.max(1,
            Math.ceil(bytes / 1_024)));
      },
      reservePreparedQueryBytes: (byteLength: number) =>
        this.reservePreparedQueryBytes(byteLength),
      createPreparedQueryByteLease: () => this.createPreparedQueryByteLease(),
    });
  }

  private reservePreparedQueryBytes(byteLength: number): () => void {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new RangeError(
        'Prepared query buffer size must be a non-negative safe integer',
      );
    }
    if (byteLength === 0) {
      return () => undefined;
    }
    return this.reserveQueryUnits(Math.ceil(byteLength / 1_024));
  }

  private createPreparedQueryByteLease() {
    let reservedBytes = 0;
    let reservedUnits = 0;
    let released = false;
    const releaseUnits: (() => void)[] = [];
    return Object.freeze({
      reserve: (byteLength: number): void => {
        if (released || this.queryReservationReleased) {
          throw new DOMException(
            'Query preparation is already finished',
            'AbortError',
          );
        }
        if (
          !Number.isSafeInteger(byteLength) ||
          byteLength < 0 ||
          byteLength > Number.MAX_SAFE_INTEGER - reservedBytes
        ) {
          throw new RangeError(
            'Prepared query byte lease size must be ' +
              'a non-negative safe integer',
          );
        }
        if (byteLength === 0) {
          return;
        }
        const nextBytes = reservedBytes + byteLength;
        const nextUnits = Math.ceil(nextBytes / 1_024);
        const additionalUnits = nextUnits - reservedUnits;
        if (additionalUnits > 0) {
          releaseUnits.push(this.reserveQueryUnits(additionalUnits));
          reservedUnits = nextUnits;
        }
        reservedBytes = nextBytes;
      },
      release: (): void => {
        if (released) {
          return;
        }
        released = true;
        for (const release of releaseUnits) {
          release();
        }
        reservedUnits = 0;
      },
    });
  }
}
