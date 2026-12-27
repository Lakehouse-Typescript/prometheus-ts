import type { RemoteReadConfig } from '../config/index.js';
import {
  matchesLabels,
  normalizeLabels,
  type LabelMatcher,
} from '../model/labels.js';
import {
  sampleReadUnits,
  type Sample,
  type TimeSeries,
} from '../model/sample.js';
import type {
  PreparedQueryByteLease,
  QueryCostEstimate,
  QueryExecutionContext,
  QuerySelectorRange,
  Queryable,
  TimeRange,
} from '../storage/interfaces.js';
import { type TimeSeriesDatabase } from '../tsdb/database.js';
import { HttpClient } from '../util/http-client.js';
import { Headers } from 'undici';
import {
  decodeRemoteReadResponseAsync,
  encodeRemoteReadRequest,
  type RemoteReadQueryResults,
} from './read.js';
import {
  maxRemoteReadResponseBytes,
  maxRemoteReadErrorBytes,
  type RemoteReadEndpoint,
  type PreparedRemoteQuery,
  type RemoteReadMetrics,
} from './read-manager-types.js';
import {
  endpointIdentity,
  readBody,
  prepareRemoteQueries,
  yieldRemoteRead,
} from './read-manager-utils.js';
import { RemoteReadSnapshot } from './read-snapshot.js';
import { estimateLabelSetBytes } from '../storage/query-memory.js';
import {
  PromQLQueryCostLimitError,
  PromQLQueryResourceLimitError,
  PromQLQuerySampleLimitError,
  PromQLQueryTimeoutError,
} from '../error-definitions.js';

type DecodedSampleAccounting = Readonly<{
  lease: PreparedQueryByteLease | undefined;
  releases: readonly (() => void)[];
  onSampleDecoded: ((sample: Sample) => void) | undefined;
  release: () => void;
}>;
type RemoteReadPreparationProgress = {
  processedSeries: number;
  processedSamples: number;
  series: TimeSeries[];
};

export class RemoteReadManager implements Queryable {
  private endpoints: readonly RemoteReadEndpoint[] = [];
  private configs: readonly RemoteReadConfig[];
  private externalLabels: Readonly<Record<string, string>>;
  private prepared = false;
  private queries = 0;
  private errors = 0;
  private series = 0;
  private samples = 0;
  private requestDurationSeconds = 0;

  constructor(
    private readonly database: TimeSeriesDatabase,
    configs: readonly RemoteReadConfig[] = [],
    externalLabels: Readonly<Record<string, string>> = {},
    private readonly baseDirectory = process.cwd(),
  ) {
    this.configs = configs;
    this.externalLabels = externalLabels;
  }

  private assertUniqueIdentities(configs: readonly RemoteReadConfig[]): void {
    const identities = new Set<string>();
    for (const config of configs) {
      const identity = endpointIdentity(config);
      if (identities.has(identity)) {
        throw new TypeError(
          `Remote read identity ${JSON.stringify(identity)} must be unique`,
        );
      }
      identities.add(identity);
    }
  }

  private async createEndpoints(
    configs: readonly RemoteReadConfig[],
  ): Promise<readonly RemoteReadEndpoint[]> {
    this.assertUniqueIdentities(configs);
    const endpoints: RemoteReadEndpoint[] = [];
    try {
      for (const config of configs) {
        const client = new HttpClient(config.httpConfig, this.baseDirectory);
        try {
          await client.validate();
          endpoints.push(
            Object.freeze({
              config,
              identity: endpointIdentity(config),
              client,
            }),
          );
        } catch (error) {
          await client.close();
          throw error;
        }
      }
      return Object.freeze(endpoints);
    } catch (error) {
      await Promise.allSettled(endpoints.map(({ client }) => client.close()));
      throw error;
    }
  }

  async prepare(): Promise<void> {
    if (this.prepared) {
      return;
    }
    this.endpoints = await this.createEndpoints(this.configs);
    this.prepared = true;
  }

  async reload(
    configs: readonly RemoteReadConfig[],
    externalLabels: Readonly<Record<string, string>>,
  ): Promise<void> {
    const nextEndpoints = await this.createEndpoints(configs);
    const previousEndpoints = this.endpoints;
    this.endpoints = nextEndpoints;
    this.configs = configs;
    this.externalLabels = externalLabels;
    this.prepared = true;
    await Promise.allSettled(
      previousEndpoints.map(({ client }) => client.close()),
    );
  }

  /** Calls `stop()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.stop();
  }

  async stop(): Promise<void> {
    const endpoints = this.endpoints;
    this.endpoints = [];
    this.prepared = false;
    await Promise.allSettled(endpoints.map(({ client }) => client.close()));
  }

  getMetrics(): RemoteReadMetrics {
    return Object.freeze({
      endpoints: this.endpoints.length,
      queries: this.queries,
      errors: this.errors,
      series: this.series,
      samples: this.samples,
      requestDurationSeconds: this.requestDurationSeconds,
    });
  }

  estimateQueryCost(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): QueryCostEstimate {
    return this.database.estimateQueryCost(selectors, context);
  }

  async estimateQueryCostAsync(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): Promise<QueryCostEstimate> {
    const prepared = await this.database.prepareQuery(selectors, context);
    return prepared.estimateQueryCostAsync
      ? prepared.estimateQueryCostAsync(selectors, context)
      : (prepared.estimateQueryCost?.(selectors, context) ??
          this.database.estimateQueryCost(selectors, context));
  }

  async prepareQuery(
    selectors: readonly QuerySelectorRange[],
    context: QueryExecutionContext,
  ): Promise<Queryable> {
    await this.prepare();
    context.checkTimeout(true);
    if (selectors.length === 0) {
      return this;
    }
    if (this.endpoints.length === 0) {
      return this.database.prepareQuery(selectors, context);
    }
    const localStartTime = this.database.startTime();
    const requestController = new AbortController();
    const requestSignal = context.signal
      ? AbortSignal.any([context.signal, requestController.signal])
      : requestController.signal;
    const requestContext: QueryExecutionContext & { signal: AbortSignal } =
      Object.freeze({
        signal: requestSignal,
        ...(context.onSamplePrepared === undefined
          ? {}
          : { onSamplePrepared: context.onSamplePrepared }),
        ...(context.onPreparedSampleUnits === undefined
          ? {}
          : { onPreparedSampleUnits: context.onPreparedSampleUnits }),
        ...(context.onPreparedSeries === undefined
          ? {}
          : { onPreparedSeries: context.onPreparedSeries }),
        ...(context.onWarning === undefined
          ? {} : { onWarning: context.onWarning }),
        ...(context.reservePreparedQueryBytes === undefined
          ? {}
          : { reservePreparedQueryBytes: context.reservePreparedQueryBytes }),
        ...(context.createPreparedQueryByteLease === undefined
          ? {}
          : {
              createPreparedQueryByteLease:
                context.createPreparedQueryByteLease,
            }),
        checkTimeout: (force?: boolean) => {
          if (requestSignal.aborted) {
            context.checkTimeout(true);
            throw (
              requestSignal.reason ??
              new DOMException(
                'Remote read preparation was cancelled',
                'AbortError',
              )
            );
          }
          context.checkTimeout(force);
        },
      });
    try {
      const [localSnapshot, remoteResults] = await Promise.all([
        this.database.prepareQuery(selectors, requestContext),
        Promise.all(
          this.endpoints.map(
            async (endpoint): Promise<readonly TimeSeries[]> => {
              const prepared = prepareRemoteQueries(
                endpoint.config,
                selectors,
                this.externalLabels,
                localStartTime,
              );
              if (prepared.length === 0) {
                return Object.freeze([]);
              }
              try {
                return await this.queryEndpoint(endpoint, prepared,
                  requestContext);
              } catch (error) {
                requestContext.checkTimeout(true);
                if (!context.onWarning ||
                  error instanceof PromQLQueryCostLimitError ||
                  error instanceof PromQLQueryResourceLimitError ||
                  error instanceof PromQLQuerySampleLimitError ||
                  error instanceof PromQLQueryTimeoutError) {throw error;}
                context.onWarning?.(
                  `Remote read endpoint ` +
                  `${JSON.stringify(endpoint.identity)} failed`,
                );
                return Object.freeze([]);
              }
            },
          ),
        ),
      ]);
      context.checkTimeout(true);
      return new RemoteReadSnapshot(
        localSnapshot,
        Object.freeze(remoteResults.flat()),
      );
    } catch (error) {
      requestController.abort(error);
      throw error;
    }
  }

  private createDecodedSampleAccounting(
    context: QueryExecutionContext,
  ): DecodedSampleAccounting {
    const lease = context.createPreparedQueryByteLease?.();
    const releases: (() => void)[] = [];
    let onSampleDecoded: ((sample: Sample) => void) | undefined;
    if (lease !== undefined) {
      onSampleDecoded = (sample) =>
        lease.reserve(sampleReadUnits(sample) * 1_024);
    } else if (context.reservePreparedQueryBytes !== undefined) {
      onSampleDecoded = (sample) => {
        releases.push(
          context.reservePreparedQueryBytes!(sampleReadUnits(sample) * 1_024),
        );
      };
    }
    return {
      lease,
      releases,
      onSampleDecoded,
      release: () => {
        lease?.release();
        for (const release of releases) {
          release();
        }
      },
    };
  }

  private async recordEndpointResults(
    results: RemoteReadQueryResults,
    context: QueryExecutionContext,
  ): Promise<void> {
    let countedSeries = 0;
    let countedSamples = 0;
    for (const result of results) {
      this.series += result.length;
      for (const item of result) {
        context.checkTimeout();
        this.samples += item.samples.length;
        countedSeries += 1;
        countedSamples += item.samples.length;
        if (countedSeries % 512 === 0 || countedSamples >= 4_096) {
          await yieldRemoteRead(context);
          if (countedSamples >= 4_096) {
            countedSamples = 0;
          }
        }
      }
    }
  }

  private async prepareEndpointResultItem(
    item: TimeSeries,
    request: PreparedRemoteQuery,
    progress: RemoteReadPreparationProgress,
    context: QueryExecutionContext,
  ): Promise<TimeSeries | undefined> {
    const labels = normalizeLabels(
      item.labels.filter((label) => !request.stripLabelNames.has(label.name)),
    );
    const matchers = request.query.matchers.filter(
      (matcher) => !request.stripLabelNames.has(matcher.name),
    );
    if (!matchesLabels(labels, matchers)) {
      return undefined;
    }
    const samples: Sample[] = [];
    for (const sample of item.samples) {
      if (
        sample.timestamp < request.query.start ||
        sample.timestamp > request.query.end
      ) {
        continue;
      }
      const prepared = Object.freeze({ ...sample, labels });
      context.onSamplePrepared?.(prepared);
      samples.push(prepared);
      progress.processedSamples += 1;
      if (progress.processedSamples % 4_096 === 0) {
        await yieldRemoteRead(context);
      }
    }
    if (samples.length === 0) {
      return undefined;
    }
    context.onPreparedSeries?.(1, estimateLabelSetBytes(labels));
    return Object.freeze({ labels, samples: Object.freeze(samples) });
  }

  private async prepareEndpointResults(
    results: RemoteReadQueryResults,
    preparedQueries: readonly PreparedRemoteQuery[],
    context: QueryExecutionContext,
  ): Promise<readonly TimeSeries[]> {
    const progress: RemoteReadPreparationProgress = {
      processedSeries: 0,
      processedSamples: 0,
      series: [],
    };
    for (let index = 0; index < results.length; index += 1) {
      context.checkTimeout();
      const request = preparedQueries[index]!;
      for (const item of results[index]!) {
        context.checkTimeout();
        const series = await this.prepareEndpointResultItem(
          item,
          request,
          progress,
          context,
        );
        if (series) {
          progress.series.push(series);
        }
        progress.processedSeries += 1;
        if (progress.processedSeries % 512 === 0) {
          await yieldRemoteRead(context);
        }
      }
    }
    return Object.freeze(progress.series);
  }

  private async queryEndpoint(
    endpoint: RemoteReadEndpoint,
    preparedQueries: readonly PreparedRemoteQuery[],
    context: QueryExecutionContext & { signal: AbortSignal },
  ): Promise<readonly TimeSeries[]> {
    const queries = preparedQueries.map(({ query }) => query);
    context.checkTimeout(true);
    this.queries += queries.length;
    const startedAt = Date.now();
    const headers = new Headers({
      accept:
        'application/x-streamed-protobuf; ' +
        'proto=prometheus.ChunkedReadResponse, ' +
        'application/x-protobuf',
      'accept-encoding': 'snappy',
      'content-encoding': 'snappy',
      'content-type': 'application/x-protobuf',
      'user-agent': 'prometheus-ts',
      'x-prometheus-remote-read-version': '0.1.0',
    });
    for (const [name, value] of Object.entries(endpoint.config.headers)) {
      headers.set(name, value);
    }
    const timeoutSignal = AbortSignal.timeout(endpoint.config.timeoutMs);
    const signal = AbortSignal.any([context.signal, timeoutSignal]);
    try {
      const response = await endpoint.client.request(endpoint.config.url, {
        method: 'POST',
        headers,
        body: encodeRemoteReadRequest(queries),
        signal,
      });
      const responseBody = await readBody(
        response,
        response.ok ? maxRemoteReadResponseBytes : maxRemoteReadErrorBytes,
        response.ok ? context.reservePreparedQueryBytes : undefined,
        response.ok ? context.createPreparedQueryByteLease : undefined,
      );
      try {
        if (!response.ok) {
          throw new Error(
            'Remote read endpoint ' +
              `${JSON.stringify(endpoint.identity)}` +
              ' returned HTTP ' +
              `${response.status}` +
              ': ' +
              `${responseBody.body.toString('utf8')}`,
          );
        }
        context.checkTimeout(true);
        const accounting = this.createDecodedSampleAccounting(context);
        try {
          const results = await decodeRemoteReadResponseAsync(
            responseBody.body,
            response.headers.get('content-type'),
            queries.length,
            context.reservePreparedQueryBytes,
            accounting.onSampleDecoded,
            context,
          );
          await this.recordEndpointResults(results, context);
          return await this.prepareEndpointResults(
            results,
            preparedQueries,
            context,
          );
        } finally {
          accounting.release();
        }
      } finally {
        responseBody.release();
      }
    } catch (error) {
      this.errors += queries.length;
      if (context.signal?.aborted) {
        context.checkTimeout(true);
        throw new Error(
          'Remote read request to ' +
            `${JSON.stringify(endpoint.identity)}` +
            ' was cancelled',
        );
      }
      if (timeoutSignal.aborted) {
        throw new Error(
          'Remote read endpoint ' +
            `${JSON.stringify(endpoint.identity)}` +
            ' timed out after ' +
            `${endpoint.config.timeoutMs}` +
            'ms',
        );
      }
      throw error;
    } finally {
      this.requestDurationSeconds += (Date.now() - startedAt) / 1_000;
    }
  }

  selectInstant(
    matchers: readonly LabelMatcher[],
    timestamp: number,
    lookbackMs: number,
    context?: QueryExecutionContext,
  ): readonly Sample[] {
    return this.database.selectInstant(
      matchers,
      timestamp,
      lookbackMs,
      context,
    );
  }

  selectRange(
    matchers: readonly LabelMatcher[],
    range: TimeRange,
    context?: QueryExecutionContext,
  ): readonly TimeSeries[] {
    return this.database.selectRange(matchers, range, context);
  }

  selectSeries(
    matchers: readonly LabelMatcher[],
    range?: TimeRange,
  ): readonly TimeSeries[] {
    return this.database.selectSeries(matchers, range);
  }

  labelNames(matchers?: readonly LabelMatcher[]): readonly string[] {
    return this.database.labelNames(matchers);
  }

  labelValues(
    name: string,
    matchers?: readonly LabelMatcher[],
  ): readonly string[] {
    return this.database.labelValues(name, matchers);
  }
}
