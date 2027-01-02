import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  createSecureServer,
  type Http2ServerRequest,
  type Http2ServerResponse,
} from 'node:http2';
import { createServer as createHttpsServer } from 'node:https';
import type { SecureContextOptions, TLSSocket } from 'node:tls';
import type { Socket } from 'node:net';
import { compilePrometheusRegex } from '../util/prometheus-regex.js';
import { SpanStatusCode } from '@opentelemetry/api';
import { log } from '../util/logger.js';
import { HttpBadRequestError } from './http-errors.js';
import { parseRequestUrl } from './http-request-url.js';
import {
  authorizeBasicCredentials,
  clientCertificateAllowed,
  defaultPrometheusWebConfig,
  hasCachedBasicAuthorization,
  hasPendingBasicAuthorization,
  type PrometheusWebConfigSnapshot,
  type PrometheusWebServerTlsOptions,
} from './web-config.js';
import {
  parseBasicCredentials,
  secureContextOptions,
  tlsOptionsEqual,
  WebAuthenticationAttemptLimiter,
  WebRequestRateLimiter,
} from './http-secured-helpers.js';
import type {
  PrometheusHttpServer,
  PrometheusHttpServerOptions,
} from './http.js';
import { serverGroups } from './http-state.js';
import {
  httpRequestDurationBoundsSeconds,
  type HttpRequestCounters,
  type HttpRequestDurationCounters,
} from './http-runtime-metrics.js';
import {
  errorResponse,
  httpMetricHandler,
  sendJson,
  sendText,
} from './http-response.js';

export type CoreHttpHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal,
) => Promise<void>;

export function normalizeRoutePrefix(prefix: string | undefined): string {
  if (prefix === undefined || prefix === '') {
    return '/';
  }
  return `/${prefix.replace(/^\/+|\/+$/gu, '')}`;
}

export {
  requestQueryContext,
  withRequestQueryTimeout,
} from './http-query-context.js';

type RoutePrefixResult = Readonly<{
  incomingUrl: URL;
  redirect: boolean;
  outside: boolean;
}>;

class SecuredHttpServerController {
  private readonly manager;
  private readonly initialSnapshot: PrometheusWebConfigSnapshot;
  private readonly useTls: boolean;
  private readonly useHttp2: boolean;
  private readonly webCorsOrigin: string;
  private readonly webCorsOriginRegex;
  private readonly routePrefix: string;
  private readonly limiter = new WebRequestRateLimiter();
  private readonly authenticationAttempts =
    new WebAuthenticationAttemptLimiter();
  private currentSnapshot: PrometheusWebConfigSnapshot;
  private lastWebConfigError: string | undefined;
  private refreshSnapshotOperation:
    Promise<PrometheusWebConfigSnapshot> | undefined;
  private servers: PrometheusHttpServer[] = [];
  private readonly sockets = new Set<Socket>();

  constructor(
    private readonly options: PrometheusHttpServerOptions,
    private readonly coreHandler: CoreHttpHandler,
    private readonly httpRequestCounters: HttpRequestCounters,
    private readonly httpRequestDurationCounters: HttpRequestDurationCounters,
  ) {
    this.manager = options.webConfigManager;
    const emptySnapshot: PrometheusWebConfigSnapshot = Object.freeze({
      revision: 0,
      config: defaultPrometheusWebConfig,
      tlsOptions: undefined,
      watchedFiles: Object.freeze([]),
    });
    this.initialSnapshot = this.manager?.snapshot ?? emptySnapshot;
    this.currentSnapshot = this.initialSnapshot;
    this.useTls =
      this.initialSnapshot.config.tlsEnabled &&
      this.initialSnapshot.tlsOptions !== undefined;
    this.useHttp2 = this.useTls && this.initialSnapshot.config.http2;
    this.webCorsOrigin = options.webCorsOrigin ?? '.*';
    this.webCorsOriginRegex = compilePrometheusRegex(this.webCorsOrigin);
    this.routePrefix = normalizeRoutePrefix(options.routePrefix);
    this.limiter.update(
      this.initialSnapshot.config.rateLimit.intervalMs,
      this.initialSnapshot.config.rateLimit.burst,
    );
  }

  create(): PrometheusHttpServer {
    this.servers = this.createListeners();
    const server = this.servers[0]!;
    serverGroups.set(server, Object.freeze(this.servers));
    this.patchMultiListenerClose(server);
    this.watchTlsConnections();
    this.watchConfigFile();
    return server;
  }

  private validateReload(next: PrometheusWebConfigSnapshot): void {
    if (
      next.config.tlsEnabled !== this.useTls ||
      (this.useTls && !next.tlsOptions)
    ) {
      throw new TypeError(
        'Changing web.config.file between HTTP ' +
          'and HTTPS requires a server restart',
      );
    }
    if (
      this.useTls &&
      next.config.http2 !== this.initialSnapshot.config.http2
    ) {
      throw new TypeError(
        'Changing http_server_config.http2 requires a server restart',
      );
    }
  }

  private reportWebConfigError(error: unknown): void {
    const normalized =
      error instanceof Error ? error : new Error(String(error));
    if (normalized.message === this.lastWebConfigError) {
      return;
    }
    this.lastWebConfigError = normalized.message;
    this.options.onWebConfigReloadError?.(normalized);
  }

  private async refreshSnapshot(): Promise<PrometheusWebConfigSnapshot> {
    if (this.refreshSnapshotOperation) {
      return this.refreshSnapshotOperation;
    }
    const operation = this.loadNextSnapshot();
    this.refreshSnapshotOperation = operation;
    try {
      return await operation;
    } finally {
      this.refreshSnapshotOperation = undefined;
    }
  }

  private async loadNextSnapshot(): Promise<PrometheusWebConfigSnapshot> {
    let next: PrometheusWebConfigSnapshot;
    try {
      next = this.manager
        ? await this.manager.refreshIfChanged((_previous, value) =>
            this.validateReload(value),
          )
        : this.initialSnapshot;
    } catch (error) {
      this.reportWebConfigError(error);
      return this.currentSnapshot;
    }
    if (
      !tlsOptionsEqual(this.currentSnapshot.tlsOptions, next.tlsOptions) &&
      this.useTls &&
      next.tlsOptions
    ) {
      try {
        this.refreshTlsContexts(next.tlsOptions);
      } catch (error) {
        this.reportWebConfigError(error);
        return this.currentSnapshot;
      }
    }
    this.currentSnapshot = next;
    this.lastWebConfigError = undefined;
    return next;
  }

  private refreshTlsContexts(options: PrometheusWebServerTlsOptions): void {
    for (const server of this.servers) {
      const tlsServer = server as unknown as {
        requestCert: boolean;
        rejectUnauthorized: boolean;
        setSecureContext: (tlsOptions: SecureContextOptions) => void;
      };
      tlsServer.setSecureContext(secureContextOptions(options));
      tlsServer.requestCert = options.requestCert ?? false;
      tlsServer.rejectUnauthorized = options.rejectUnauthorized ?? true;
    }
  }

  private trackRequest(
    response: ServerResponse,
    getMetricHandler: () => string,
    startedAt: number,
  ): void {
    response.once('finish', () => {
      const metricHandler = getMetricHandler();
      const codes =
        this.httpRequestCounters.get(metricHandler) ??
        new Map<number, number>();
      codes.set(response.statusCode, (codes.get(response.statusCode) ?? 0) + 1);
      this.httpRequestCounters.set(metricHandler, codes);
      this.recordRequestDuration(
        metricHandler,
        Math.max(0, (performance.now() - startedAt) / 1_000),
      );
    });
  }

  private recordRequestDuration(
    metricHandler: string,
    durationSeconds: number,
  ): void {
    const histogram = this.httpRequestDurationCounters.get(metricHandler) ?? {
      count: 0,
      sum: 0,
      buckets: httpRequestDurationBoundsSeconds.map(() => 0),
    };
    histogram.count += 1;
    histogram.sum += durationSeconds;
    for (
      let index = 0;
      index < httpRequestDurationBoundsSeconds.length;
      index += 1
    ) {
      if (durationSeconds <= httpRequestDurationBoundsSeconds[index]!) {
        histogram.buckets[index]! += 1;
      }
    }
    this.httpRequestDurationCounters.set(metricHandler, histogram);
  }

  private routeRequest(request: IncomingMessage): RoutePrefixResult {
    const incomingUrl = parseRequestUrl(request.url);
    let redirect = false;
    let outside = false;
    if (this.routePrefix !== '/') {
      if (
        incomingUrl.pathname === '/' &&
        (request.method === 'GET' || request.method === 'HEAD')
      ) {
        redirect = true;
      } else if (incomingUrl.pathname === this.routePrefix) {
        incomingUrl.pathname = '/';
        request.url = `${incomingUrl.pathname}${incomingUrl.search}`;
      } else if (incomingUrl.pathname.startsWith(`${this.routePrefix}/`)) {
        incomingUrl.pathname = incomingUrl.pathname.slice(
          this.routePrefix.length,
        );
        request.url = `${incomingUrl.pathname}${incomingUrl.search}`;
      } else {
        outside = true;
      }
    }
    return { incomingUrl, redirect, outside };
  }

  private setResponseHeaders(
    response: ServerResponse,
    snapshot: PrometheusWebConfigSnapshot,
  ): void {
    for (const [name, value] of Object.entries(snapshot.config.headers)) {
      response.setHeader(name, value);
    }
  }

  private applyCors(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    outside: boolean,
  ): boolean {
    const isPrometheusApi =
      !outside &&
      (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/'));
    if (!isPrometheusApi) {
      return false;
    }
    this.setVaryOrigin(response);
    this.setCorsOrigin(request, response);
    if (request.method !== 'OPTIONS') {
      return false;
    }
    response.writeHead(204, { 'cache-control': 'no-store' });
    response.end();
    return true;
  }

  private setVaryOrigin(response: ServerResponse): void {
    const existingVary = response.getHeader('vary');
    let values: string[] = [];
    if (Array.isArray(existingVary)) {
      values = existingVary.flatMap((value) => String(value).split(','));
    } else if (existingVary !== undefined) {
      values = String(existingVary).split(',');
    }
    const vary = values.map((value) => value.trim()).filter(Boolean);
    if (
      !vary.some((value) => value === '*' || value.toLowerCase() === 'origin')
    ) {
      vary.push('Origin');
    }
    response.setHeader('vary', vary.join(', '));
  }

  private setCorsOrigin(
    request: IncomingMessage,
    response: ServerResponse,
  ): void {
    const header = request.headers.origin;
    const origin = Array.isArray(header) ? header[0] : header;
    if (origin === undefined) {
      return;
    }
    response.setHeader(
      'Access-Control-Allow-Headers',
      'Accept, Authorization, Content-Type, Origin',
    );
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Expose-Headers', 'Date');
    if (this.webCorsOrigin === '.*') {
      response.setHeader('Access-Control-Allow-Origin', '*');
    } else if (this.webCorsOriginRegex.testExact(origin)) {
      response.setHeader('Access-Control-Allow-Origin', origin);
    }
  }

  private async rejectRateOrAuth(
    request: IncomingMessage,
    response: ServerResponse,
    snapshot: PrometheusWebConfigSnapshot,
  ): Promise<boolean> {
    this.limiter.update(
      snapshot.config.rateLimit.intervalMs,
      snapshot.config.rateLimit.burst,
    );
    if (!this.limiter.allow()) {
      request.resume();
      response.setHeader(
        'retry-after',
        String(this.limiter.retryAfterSeconds()),
      );
      sendText(response, 429, 'Too Many Requests\n');
      return true;
    }
    const users = snapshot.config.basicAuthUsers;
    const credentials = parseBasicCredentials(request.headers.authorization);
    if (hasCachedBasicAuthorization(credentials, users)) {
      return false;
    }
    const authAddress = request.socket.remoteAddress ?? 'unknown';
    const attemptKey = authAddress;
    const attempt =
      Object.keys(users).length === 0 ||
        hasPendingBasicAuthorization(credentials, users)
        ? undefined
        : this.authenticationAttempts.begin(
            attemptKey,
            credentials !== undefined &&
              Object.hasOwn(users, credentials.username),
          );
    if (attempt && !attempt.allowed) {
      request.resume();
      response.setHeader('retry-after', String(attempt.retryAfterSeconds));
      sendText(response, 429, 'Too Many Authentication Attempts\n');
      return true;
    }
    let authorized = false;
    try {
      authorized = await authorizeBasicCredentials(credentials, users);
    } finally {
      if (attempt) {
        this.authenticationAttempts.finish(attemptKey, authorized);
      }
    }
    if (authorized) {
      return false;
    }
    request.resume();
    response.setHeader('www-authenticate', 'Basic realm="Prometheus"');
    sendText(response, 401, 'Unauthorized\n');
    return true;
  }

  private respondRoutePrefix(
    response: ServerResponse,
    route: RoutePrefixResult,
  ): boolean {
    if (route.redirect) {
      response.writeHead(302, {
        location: this.routePrefix,
        'cache-control': 'no-store',
      });
      response.end();
      return true;
    }
    if (!route.outside) {
      return false;
    }
    sendJson(
      response,
      404,
      errorResponse(
        `Unknown endpoint ${route.incomingUrl.pathname}`,
        'not_found',
      ),
    );
    return true;
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    let metricHandler = 'unknown';
    const requestStartedAt = performance.now();
    this.trackRequest(response, () => metricHandler, requestStartedAt);
    const requestAbortController = new AbortController();
    const abortOnDisconnect = (): void =>
      this.abortDisconnectedRequest(response, requestAbortController);
    request.once('aborted', abortOnDisconnect);
    response.once('close', abortOnDisconnect);
    if (request.aborted || response.destroyed) {
      abortOnDisconnect();
    }
    try {
      const snapshot = await this.refreshSnapshot();
      if (this.rejectClientCertificate(request, snapshot)) {
        return;
      }
      this.setResponseHeaders(response, snapshot);
      const route = this.routeRequest(request);
      const requestUrl = parseRequestUrl(request.url);
      metricHandler = httpMetricHandler(requestUrl.pathname, route.outside);
      if (this.applyCors(request, response, requestUrl, route.outside)) {
        return;
      }
      if (await this.rejectRateOrAuth(request, response, snapshot)) {
        return;
      }
      if (this.respondRoutePrefix(response, route)) {
        return;
      }
      await this.coreHandler(request, response, requestAbortController.signal);
    } catch (error) {
      this.handleRequestError(
        request,
        response,
        requestAbortController.signal,
        metricHandler,
        error,
      );
    } finally {
      request.off('aborted', abortOnDisconnect);
      response.off('close', abortOnDisconnect);
    }
  }

  private abortDisconnectedRequest(
    response: ServerResponse,
    controller: AbortController,
  ): void {
    if (!response.writableEnded && !controller.signal.aborted) {
      controller.abort(
        new DOMException('HTTP client disconnected', 'AbortError'),
      );
    }
  }

  private rejectClientCertificate(
    request: IncomingMessage,
    snapshot: PrometheusWebConfigSnapshot,
  ): boolean {
    if (!this.useTls) {
      return false;
    }
    const tlsSocket = request.socket as TLSSocket;
    if (
      clientCertificateAllowed(
        snapshot.config,
        tlsSocket.getPeerCertificate(),
        tlsSocket.authorized,
      )
    ) {
      return false;
    }
    request.resume();
    tlsSocket.destroy();
    return true;
  }

  private handleRequestError(
    request: IncomingMessage,
    response: ServerResponse,
    signal: AbortSignal | undefined,
    metricHandler: string,
    error: unknown,
  ): void {
    if (signal?.aborted || response.destroyed) {
      return;
    }
    if (error instanceof HttpBadRequestError && !response.headersSent) {
      request.resume();
      sendText(response, 400, 'Invalid request URL.\n');
      return;
    }
    this.logRequestError(request, metricHandler, error);
    if (response.headersSent) {
      response.destroy(
        error instanceof Error ? error : new Error(String(error)),
      );
      return;
    }
    request.resume();
    sendText(response, 500, 'Web configuration or request handling failed.\n');
  }

  private logRequestError(
    request: IncomingMessage,
    metricHandler: string,
    error: unknown,
  ): void {
    const errorName = error instanceof Error ? error.name : typeof error;
    const errorCode =
      error instanceof Error &&
      'code' in error &&
      typeof error.code === 'string'
        ? `, code ${error.code}`
        : '';
    const stackFrames =
      error instanceof Error
        ? error.stack
            ?.split('\n')
            .filter((line) => /^\s*at\s/u.test(line))
            .slice(0, 8)
            .map((line) => line.trim())
            .join(' | ')
        : undefined;
    log(
      'error',
      [
        'Unhandled HTTP request failure: ' +
          `${request.method ?? 'UNKNOWN'}` +
          ' ' +
          `${metricHandler}` +
          ' (' +
          `${errorName}` +
          `${errorCode}` +
          ')',
        stackFrames,
      ]
        .filter(Boolean)
        .join(': '),
    );
  }

  private async handleTracedRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const tracingManager = this.options.tracingManager;
    if (!tracingManager?.enabled) {
      return this.handleRequest(request, response);
    }
    const attributes = this.requestSpanAttributes(request);
    await tracingManager.withServerSpan(
      `HTTP ${request.method ?? 'UNKNOWN'}`,
      request.headers,
      attributes,
      async (span) => {
        await this.handleRequest(request, response);
        span?.setAttribute('http.response.status_code', response.statusCode);
        if (response.statusCode >= 500) {
          span?.setStatus({ code: SpanStatusCode.ERROR });
        }
      },
    );
  }

  private requestSpanAttributes(
    request: IncomingMessage,
  ): Record<string, string | number> {
    const urlPath = parseRequestUrl(request.url).pathname;
    return {
      'http.request.method': request.method ?? 'UNKNOWN',
      'url.path': urlPath,
      'network.protocol.version': request.httpVersion,
      ...(request.socket.localAddress === undefined
        ? {}
        : { 'server.address': request.socket.localAddress }),
      ...(request.socket.localPort === undefined
        ? {}
        : { 'server.port': request.socket.localPort }),
    };
  }

  private createListeners(): PrometheusHttpServer[] {
    const handleRequest = (request: IncomingMessage,
      response: ServerResponse) => {
      void this.handleTracedRequest(request,
        response).catch((error: unknown) => {
        this.handleRequestError(request, response, undefined, 'unknown', error);
      });
    };
    const http1Listener = (
      request: IncomingMessage,
      response: ServerResponse,
    ): void => {
      handleRequest(request, response);
    };
    const http2Listener = (
      request: Http2ServerRequest,
      response: Http2ServerResponse,
    ): void => {
      handleRequest(
        request as unknown as IncomingMessage,
        response as unknown as ServerResponse,
      );
    };
    const addresses = this.options.listenAddresses?.length
      ? this.options.listenAddresses
      : undefined;
    const maxConnections = this.options.maxConnections ?? 1_024;
    if (!Number.isSafeInteger(maxConnections) || maxConnections <= 0) {
      throw new RangeError('maxConnections must be a positive safe integer');
    }
    return Array.from({ length: addresses?.length ?? 1 }, () => {
      const listener = this.createListener(http1Listener, http2Listener);
      listener.maxConnections = maxConnections;
      listener.on('connection', (socket: Socket) => {
        this.sockets.add(socket);
        socket.once('close', () => this.sockets.delete(socket));
      });
      return listener;
    });
  }

  private createListener(
    http1Listener: (request: IncomingMessage, response: ServerResponse) => void,
    http2Listener: (
      request: Http2ServerRequest,
      response: Http2ServerResponse,
    ) => void,
  ): PrometheusHttpServer {
    const tlsOptions = this.initialSnapshot.tlsOptions;
    if (!this.useTls || !tlsOptions) {
      return createServer(http1Listener);
    }
    if (this.useHttp2) {
      return createSecureServer(
        { ...tlsOptions, allowHTTP1: true },
        http2Listener,
      );
    }
    return createHttpsServer(tlsOptions, http1Listener);
  }

  private patchMultiListenerClose(server: PrometheusHttpServer): void {
    const closePrimary = server.close.bind(server);
    server.close = ((
      callback?: (error?: Error) => void,
    ): PrometheusHttpServer => {
      let closedServers = 0;
      let firstError: Error | undefined;
      const deadline = setTimeout(() => {
        for (const socket of this.sockets) {
          socket.destroy();
        }
      }, 5_000);
      deadline.unref();
      const reportClosed = (error?: Error): void => {
        if (error && !firstError) {
          firstError = error;
        }
        closedServers += 1;
        if (closedServers !== this.servers.length) {
          return;
        }
        clearTimeout(deadline);
        if (callback) {
          callback(firstError);
        } else if (firstError) {
          server.emit('error', firstError);
        }
      };
      for (const listener of this.servers) {
        if (!listener.listening) {
          reportClosed();
          continue;
        }
        const closeListener =
          listener === server ? closePrimary : listener.close.bind(listener);
        closeListener(reportClosed);
      }
      return server;
    }) as typeof server.close;
  }

  private watchTlsConnections(): void {
    if (!this.useTls) {
      return;
    }
    for (const listener of this.servers) {
      const tlsServer = listener as unknown as {
        on: (
          event: 'secureConnection',
          callback: (socket: TLSSocket) => void,
        ) => void;
      };
      tlsServer.on('secureConnection', (socket) => {
        void this.refreshSnapshot()
          .then((snapshot) => this.rejectTlsSocket(socket, snapshot))
          .catch(() => socket.destroy());
      });
    }
  }

  private rejectTlsSocket(
    socket: TLSSocket,
    snapshot: PrometheusWebConfigSnapshot,
  ): void {
    if (socket.destroyed) {
      return;
    }
    const certificate = socket.getPeerCertificate();
    if (
      !clientCertificateAllowed(snapshot.config, certificate, socket.authorized)
    ) {
      socket.destroy();
    }
  }

  private watchConfigFile(): void {
    if (!this.manager?.path) {
      return;
    }
    const timer = setInterval(() => {
      void this.refreshSnapshot().catch(() => undefined);
    }, 500);
    timer.unref();
    let closedServers = 0;
    for (const listener of this.servers) {
      listener.once('close', () => {
        closedServers += 1;
        if (closedServers === this.servers.length) {
          clearInterval(timer);
        }
      });
    }
  }
}

export function createSecuredHttpServer(
  options: PrometheusHttpServerOptions,
  coreHandler: CoreHttpHandler,
  httpRequestCounters: HttpRequestCounters,
  httpRequestDurationCounters: HttpRequestDurationCounters,
): PrometheusHttpServer {
  return new SecuredHttpServerController(
    options,
    coreHandler,
    httpRequestCounters,
    httpRequestDurationCounters,
  ).create();
}
