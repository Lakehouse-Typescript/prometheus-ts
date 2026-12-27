import { readFile } from 'node:fs/promises';
import { checkServerIdentity, createSecureContext } from 'node:tls';
import {
  context,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type SpanOptions,
} from '@opentelemetry/api';
import type { SpanExporter, TracerProvider } from '@opentelemetry/sdk-trace';
import type { TracingConfig } from '../config/index.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';

export type TraceSpanContext = Readonly<{
  traceID: string;
  spanID: string;
}>;

type HeaderCarrier = Readonly<Record<string, string | readonly string[] | undefined>>;
type SpanWork<T> = (span: Span | undefined) => T | Promise<T>;
type TraceContextPropagator = Readonly<{
  extract: (context: Context, carrier: HeaderCarrier, getter: typeof httpHeaderGetter) => Context;
}>;

const httpHeaderGetter = {
  get(carrier: HeaderCarrier, key: string): string | string[] | undefined {
    const value = carrier[key.toLowerCase()];
    if (typeof value === 'string') {return value;}
    return value === undefined ? undefined : [...value];
  },
  keys(carrier: HeaderCarrier): string[] {
    return Object.keys(carrier);
  },
};

let contextManagerConfigured = false;
let contextManagerConfiguration: Promise<void> | undefined;
let traceContextPropagator: Promise<TraceContextPropagator> | undefined;

async function configureContextManager(): Promise<void> {
  if (contextManagerConfigured) {return;}
  if (contextManagerConfiguration === undefined) {
    contextManagerConfiguration = import('@opentelemetry/context-async-hooks').then(({ AsyncLocalStorageContextManager }) => {
      const manager = new AsyncLocalStorageContextManager();
      contextManagerConfigured = true;
      if (!context.setGlobalContextManager(manager.enable())) {manager.disable();}
    });
  }
  await contextManagerConfiguration;
}

async function getTraceContextPropagator(): Promise<TraceContextPropagator> {
  if (traceContextPropagator === undefined) {
    traceContextPropagator = import('@opentelemetry/core').then(({ W3CTraceContextPropagator }) =>
      new W3CTraceContextPropagator());
  }
  return traceContextPropagator;
}

function tlsVersion(version: 'TLS10' | 'TLS11' | 'TLS12' | 'TLS13'): 'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3' {
  switch (version) {
    case 'TLS10': return 'TLSv1';
    case 'TLS11': return 'TLSv1.1';
    case 'TLS12': return 'TLSv1.2';
    case 'TLS13': return 'TLSv1.3';
  }
}

async function readTlsMaterial(inline: string | undefined, file: string | undefined): Promise<string | undefined> {
  if (inline !== undefined) {return inline;}
  if (file !== undefined) {return readFile(file, 'utf8');}
  return undefined;
}

async function createGrpcExporter(config: TracingConfig): Promise<SpanExporter> {
  const [{ credentials, Metadata }, { CompressionAlgorithm }, { OTLPTraceExporter }] = await Promise.all([
    import('@grpc/grpc-js'),
    import('@opentelemetry/otlp-exporter-base'),
    import('@opentelemetry/exporter-trace-otlp-grpc'),
  ]);
  const tls = config.tlsConfig;
  const ca = await readTlsMaterial(tls?.ca, tls?.caFile);
  const cert = await readTlsMaterial(tls?.cert, tls?.certFile);
  const key = await readTlsMaterial(tls?.key, tls?.keyFile);
  const metadata = new Metadata();
  for (const [name, value] of Object.entries(config.headers)) {metadata.add(name, value);}

  const endpoint = config.endpoint.includes('://')
    ? config.endpoint
    : `${config.insecure ? 'http' : 'https'}://${config.endpoint}`;
  const exporterCredentials = config.insecure
    ? credentials.createInsecure()
    : credentials.createFromSecureContext(createSecureContext({
      ...(ca === undefined ? {} : { ca }),
      ...(cert === undefined ? {} : { cert }),
      ...(key === undefined ? {} : { key }),
      ...(tls?.minVersion === undefined ? {} : { minVersion: tlsVersion(tls.minVersion) }),
      ...(tls?.maxVersion === undefined ? {} : { maxVersion: tlsVersion(tls.maxVersion) }),
    }), {
      ...(tls?.insecureSkipVerify === true ? { rejectUnauthorized: false } : {}),
      ...(tls?.serverName === undefined ? {} : {
        checkServerIdentity: (_hostname, certificate) => checkServerIdentity(tls.serverName!, certificate),
      }),
    });

  return new OTLPTraceExporter({
    url: endpoint,
    timeoutMillis: config.timeoutMs,
    credentials: exporterCredentials,
    metadata,
    ...(config.compression === undefined ? {} : { compression: CompressionAlgorithm.GZIP }),
  });
}

async function createHttpExporter(config: TracingConfig): Promise<SpanExporter> {
  const [{ CompressionAlgorithm }, { OTLPTraceExporter }] = await Promise.all([
    import('@opentelemetry/otlp-exporter-base'),
    import('@opentelemetry/exporter-trace-otlp-proto'),
  ]);
  const tls = config.tlsConfig;
  const ca = await readTlsMaterial(tls?.ca, tls?.caFile);
  const cert = await readTlsMaterial(tls?.cert, tls?.certFile);
  const key = await readTlsMaterial(tls?.key, tls?.keyFile);
  const endpoint = config.endpoint.includes('://')
    ? new URL(config.endpoint)
    : new URL(`${config.insecure ? 'http' : 'https'}://${config.endpoint}`);
  const endpointPath = endpoint.pathname.replace(/\/+$/u, '');
  if (endpointPath === '') {endpoint.pathname = '/v1/traces';}
  else if (endpointPath.endsWith('/v1/traces')) {endpoint.pathname = endpointPath;}
  else {endpoint.pathname = `${endpointPath}/v1/traces`;}
  const httpAgentOptions = config.insecure
    ? { keepAlive: true }
    : {
      keepAlive: true,
      ...(ca === undefined ? {} : { ca }),
      ...(cert === undefined ? {} : { cert }),
      ...(key === undefined ? {} : { key }),
      ...(tls?.serverName === undefined ? {} : { servername: tls.serverName }),
      ...(tls === undefined ? {} : { rejectUnauthorized: !tls.insecureSkipVerify }),
      ...(tls?.minVersion === undefined ? {} : { minVersion: tlsVersion(tls.minVersion) }),
      ...(tls?.maxVersion === undefined ? {} : { maxVersion: tlsVersion(tls.maxVersion) }),
    };

  return new OTLPTraceExporter({
    url: endpoint.toString(),
    timeoutMillis: config.timeoutMs,
    headers: { ...config.headers },
    httpAgentOptions,
    ...(config.compression === undefined ? {} : { compression: CompressionAlgorithm.GZIP }),
  });
}

async function createProvider(config: TracingConfig): Promise<TracerProvider | undefined> {
  if (config.endpoint === '') {return undefined;}
  const exporter = config.clientType === 'grpc'
    ? await createGrpcExporter(config)
    : await createHttpExporter(config);
  const [{
    BatchSpanProcessor,
    ParentBasedSampler,
    TraceIdRatioBasedSampler,
    TracerProvider: Provider,
  }, { resourceFromAttributes }] = await Promise.all([
    import('@opentelemetry/sdk-trace'),
    import('@opentelemetry/resources'),
  ]);
  return new Provider({
    resource: resourceFromAttributes({
      'service.name': 'prometheus-ts',
      'service.version': PROMETHEUS_TS_VERSION,
    }),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.samplingFraction) }),
    spanProcessors: [new BatchSpanProcessor({ exporter, exportTimeoutMillis: config.timeoutMs })],
  });
}

export class PrometheusTracingManager {
  private provider: TracerProvider | undefined;

  constructor(private readonly onError: (error: Error) => void = () => undefined) {}

  get enabled(): boolean {
    return this.provider !== undefined;
  }

  getActiveSpanContext(): TraceSpanContext | undefined {
    const span = trace.getSpan(context.active());
    const spanContext = span?.spanContext();
    if (!spanContext || !trace.isSpanContextValid(spanContext)) {return undefined;}
    return Object.freeze({ traceID: spanContext.traceId, spanID: spanContext.spanId });
  }

  async configure(config: TracingConfig): Promise<void> {
    const nextProvider = await createProvider(config);
    if (nextProvider) {
      try {
        await configureContextManager();
      } catch (error) {
        await nextProvider.shutdown().catch((shutdownError: unknown) => {
          this.onError(shutdownError instanceof Error ? shutdownError : new Error(String(shutdownError)));
        });
        throw error;
      }
    }
    const previousProvider = this.provider;
    this.provider = nextProvider;
    if (previousProvider) {
      try {
        await previousProvider.shutdown();
      } catch (error) {
        this.onError(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  /** Calls `shutdown()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.shutdown();
  }

  async shutdown(): Promise<void> {
    const provider = this.provider;
    this.provider = undefined;
    if (!provider) {return;}
    try {
      await provider.shutdown();
    } catch (error) {
      this.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  withSpan<T>(name: string, options: SpanOptions, work: SpanWork<T>, parentContext?: Context): Promise<T> {
    const provider = this.provider;
    if (!provider) {return Promise.resolve().then(() => work(undefined));}
    const tracer = provider.getTracer('prometheus-ts', PROMETHEUS_TS_VERSION);
    const activeContext = parentContext ?? context.active();
    return tracer.startActiveSpan(name, options, activeContext, async (span) => {
      try {
        return await work(span);
      } catch (error) {
        span.recordException(error instanceof Error ? error : new Error(String(error)));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });
  }

  withSpanSync<T>(name: string, options: SpanOptions, work: SpanWork<T>): T {
    const provider = this.provider;
    if (!provider) {
      const result = work(undefined);
      if (result instanceof Promise) {throw new TypeError('Synchronous tracing work returned a Promise');}
      return result;
    }
    const tracer = provider.getTracer('prometheus-ts', PROMETHEUS_TS_VERSION);
    return tracer.startActiveSpan(name, options, (span) => {
      try {
        const result = work(span);
        if (result instanceof Promise) {throw new TypeError('Synchronous tracing work returned a Promise');}
        return result;
      } catch (error) {
        span.recordException(error instanceof Error ? error : new Error(String(error)));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });
  }

  withServerSpan<T>(
    name: string,
    headers: HeaderCarrier,
    attributes: SpanOptions['attributes'],
    work: SpanWork<T>,
  ): Promise<T> {
    const options = attributes === undefined ? { kind: SpanKind.SERVER } : { kind: SpanKind.SERVER, attributes };
    return getTraceContextPropagator().then((propagator) => {
      const parentContext = propagator.extract(context.active(), headers, httpHeaderGetter);
      return this.withSpan(name, options, work, parentContext);
    });
  }
}
