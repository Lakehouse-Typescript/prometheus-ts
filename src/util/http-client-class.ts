import { createPrivateKey } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import {
  Agent,
  Headers,
  fetch,
  request as undiciRequest,
  type Dispatcher,
  type HeadersInit,
  type RequestInit,
  type Response,
} from 'undici';
import type { HttpClientConfig, HttpOAuth2Config } from '../config/index.js';
import { redirectChangesToGet, redirectLocation, resolveRedirectTarget } from './http-client-redirects.js';
import {
  appendConfiguredHeaders,
  assertHeaderSafe,
  bypassProxy,
  createDispatcher,
  isRedirectCredentialHeader,
  jwtAssertion,
  oauthTransportSettings,
  readConfiguredValue,
  readHttpResponseText,
  tlsConnectOptions,
  transportSettings,
  type CachedToken,
  type HttpClientOptions,
  type HttpClientRawResponse,
  type HttpClientRequestOptions,
  type TransportSettings,
} from './http-client.js';

function oauthError(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string') {
      return parsed.error;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseOAuth2Token(body: string): CachedToken {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new TypeError(`OAuth2 token endpoint returned invalid JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || !('access_token' in parsed)
    || typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) {
    throw new TypeError('OAuth2 token endpoint response must contain a non-empty access_token');
  }
  const tokenType = 'token_type' in parsed && typeof parsed.token_type === 'string' && parsed.token_type.length > 0
    ? parsed.token_type
    : 'Bearer';
  const expiresIn = 'expires_in' in parsed && typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in)
    ? Math.max(0, parsed.expires_in)
    : undefined;
  const expiresAt = expiresIn === undefined ? Number.POSITIVE_INFINITY : Date.now() + expiresIn * 1_000;
  return Object.freeze({ authorization: `${tokenType} ${parsed.access_token}`, expiresAt });
}

async function parseOAuth2TokenResponse(
  response: Response,
): Promise<Readonly<{ ok: true; token: CachedToken } | { ok: false; status: number; error?: string }>> {
  const body = await readHttpResponseText(response, 1_048_576);
  if (!response.ok) {
    const error = oauthError(body);
    return Object.freeze({ ok: false, status: response.status, ...(error === undefined ? {} : { error }) });
  }
  return Object.freeze({ ok: true, token: parseOAuth2Token(body) });
}

export class HttpClient {
  private readonly dispatchers = new Map<string, Promise<Dispatcher>>();
  private readonly baseTransport: TransportSettings;
  private readonly socketPath: string | undefined;
  private token: CachedToken | undefined;
  private tokenRequest: Promise<CachedToken> | undefined;
  private closed = false;

  constructor(
    private readonly config: HttpClientConfig | undefined,
    private readonly baseDirectory = process.cwd(),
    options: HttpClientOptions = {},
  ) {
    this.baseTransport = transportSettings(config, options.defaultEnableHttp2 ?? true);
    this.socketPath = options.socketPath;
  }

  async request(input: string | URL, init: RequestInit = {}, options: HttpClientRequestOptions = {}): Promise<Response> {
    if (this.closed) {throw new Error('HTTP client is closed');}
    const signal = init.signal ?? undefined;
    const { body: initialBody, ...requestInit } = init;
    const headers = await this.requestHeaders(init.headers as HeadersInit | undefined, signal, options);

    let url = new URL(input);
    let method = init.method ?? 'GET';
    let body = initialBody;
    for (let redirects = 0; ; redirects += 1) {
      const dispatcher = await this.dispatcherFor(url, this.baseTransport);
      const response = await fetch(url, {
        ...requestInit,
        method,
        ...(body === undefined ? {} : { body }),
        headers,
        dispatcher,
        redirect: 'manual',
      });
      const location = redirectLocation(
        response.status,
        response.headers,
        options.followRedirects !== false && this.config?.followRedirects !== false,
      );
      if (!location) {return response;}
      if (redirects >= 10) {
        await response.body?.cancel().catch(() => undefined);
        throw new TypeError('HTTP request exceeded 10 redirects');
      }
      const next = await resolveRedirectTarget(response, url, location);
      if (next.origin !== url.origin) {
        this.stripRedirectCredentials(headers, options);
      }
      if (redirectChangesToGet(response.status, method)) {
        method = 'GET';
        body = undefined;
        headers.delete('content-length');
        headers.delete('content-type');
      }
      url = next;
    }
  }

  async requestRaw(
    input: string | URL,
    init: Readonly<{ method?: 'GET' | 'HEAD'; headers?: HeadersInit; signal?: AbortSignal }> = {},
    options: HttpClientRequestOptions = {},
  ): Promise<HttpClientRawResponse> {
    if (this.closed) {throw new Error('HTTP client is closed');}
    const signal = init.signal;
    const headers = await this.requestHeaders(init.headers, signal, options);
    let url = new URL(input);
    const method = init.method ?? 'GET';
    for (let redirects = 0; ; redirects += 1) {
      const dispatcher = await this.dispatcherFor(url, this.baseTransport);
      const response = await undiciRequest(url, {
        method,
        headers: Object.fromEntries(headers.entries()),
        dispatcher,
        ...(signal === undefined ? {} : { signal }),
      });
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        for (const fieldValue of Array.isArray(value) ? value : [value!]) {
          responseHeaders.append(name, String(fieldValue));
        }
      }
      const isRedirect = [301, 302, 303, 307, 308].includes(response.statusCode);
      const location = responseHeaders.get('location');
      if (!isRedirect || !location || options.followRedirects === false || this.config?.followRedirects === false) {
        return Object.freeze({
          statusCode: response.statusCode,
          statusText: response.statusText,
          headers: responseHeaders,
          body: response.body,
        });
      }
      if (redirects >= 10) {
        response.body.destroy();
        throw new TypeError('HTTP request exceeded 10 redirects');
      }
      const next = new URL(location, url);
      if ((next.protocol !== 'http:' && next.protocol !== 'https:') || next.username || next.password) {
        response.body.destroy();
        throw new TypeError('HTTP redirects must use HTTP or HTTPS without URL credentials');
      }
      response.body.destroy();
      if (next.origin !== url.origin) {
        this.stripRedirectCredentials(headers, options);
      }
      url = next;
    }
  }

  async validate(): Promise<void> {
    if (this.closed) {throw new Error('HTTP client is closed');}
    const headers = new Headers();
    await appendConfiguredHeaders(headers, this.config?.httpHeaders, this.baseDirectory);
    await this.configuredAuthorization(undefined, false);
    const url = this.config?.oauth2 ? new URL(this.config.oauth2.tokenUrl) : new URL('https://http-client-validation.invalid');
    const transport = this.config?.oauth2
      ? oauthTransportSettings(this.config.oauth2, this.baseTransport)
      : this.baseTransport;
    const tlsOptions = await tlsConnectOptions(transport.tlsConfig, this.baseDirectory);
    createSecureContext(tlsOptions);
    const dispatcher = await this.dispatcherFor(url, transport);
    if (this.config?.oauth2) {
      const oauth2 = this.config.oauth2;
      const secret = await readConfiguredValue(oauth2.clientSecret, oauth2.clientSecretFile, this.baseDirectory);
      const signingKey = await readConfiguredValue(oauth2.clientCertificateKey, oauth2.clientCertificateKeyFile, this.baseDirectory);
      if (secret !== undefined) {assertHeaderSafe(secret, 'http_config.oauth2.client_secret');}
      if (oauth2.grantType === 'urn:ietf:params:oauth:grant-type:jwt-bearer' && signingKey !== undefined) {
        createPrivateKey(signingKey);
      }
    }
    void dispatcher;
  }

  async authorizationHeader(signal?: AbortSignal): Promise<string | undefined> {
    return this.configuredAuthorization(signal, true);
  }

  async configuredHeaders(signal?: AbortSignal, includeAuthorization = true): Promise<Headers> {
    const headers = new Headers();
    await appendConfiguredHeaders(headers, this.config?.httpHeaders, this.baseDirectory);
    if (includeAuthorization) {
      const authorization = await this.authorizationHeader(signal);
      if (authorization !== undefined) {headers.set('authorization', authorization);}
    }
    return headers;
  }

  async close(): Promise<void> {
    if (this.closed) {return;}
    this.closed = true;
    const dispatchers = await Promise.allSettled(this.dispatchers.values());
    await Promise.allSettled(dispatchers.flatMap((result) => result.status === 'fulfilled' ? [result.value.close()] : []));
    this.dispatchers.clear();
  }

  private async requestHeaders(
    requestHeadersInput: HeadersInit | undefined,
    signal: AbortSignal | undefined,
    options: HttpClientRequestOptions,
  ): Promise<Headers> {
    const requestHeaders = new Headers(requestHeadersInput);
    const headers = new Headers(requestHeaders);
    const configuredHeaders = options.skipConfiguredHeaders
      ? new Headers()
      : await this.configuredHeaders(signal, !options.skipConfiguredAuthorization);
    configuredHeaders.forEach((value, name) => headers.set(name, value));
    for (const name of options.preserveRequestHeaders ?? []) {
      const value = requestHeaders.get(name);
      if (value !== null) {headers.set(name, value);}
    }
    return headers;
  }

  private stripRedirectCredentials(headers: Headers, options: HttpClientRequestOptions): void {
    for (const name of Array.from(headers.keys())) {
      if (isRedirectCredentialHeader(name)) {headers.delete(name);}
    }
    for (const name of options.preserveRequestHeaders ?? []) {headers.delete(name);}
    if (!options.skipConfiguredHeaders) {
      for (const name of Object.keys(this.config?.httpHeaders ?? {})) {headers.delete(name);}
    }
  }

  private async configuredAuthorization(signal: AbortSignal | undefined, resolveOAuth2: boolean): Promise<string | undefined> {
    if (this.config?.basicAuth) {
      const username = await readConfiguredValue(this.config.basicAuth.username, this.config.basicAuth.usernameFile, this.baseDirectory) ?? '';
      const password = await readConfiguredValue(this.config.basicAuth.password, this.config.basicAuth.passwordFile, this.baseDirectory) ?? '';
      if (username.includes(':')) {throw new TypeError('http_config.basic_auth username must not contain a colon');}
      assertHeaderSafe(username, 'http_config.basic_auth username');
      assertHeaderSafe(password, 'http_config.basic_auth password');
      return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    }
    if (this.config?.authorization) {
      const credentials = await readConfiguredValue(
        this.config.authorization.credentials,
        this.config.authorization.credentialsFile,
        this.baseDirectory,
      ) ?? '';
      assertHeaderSafe(this.config.authorization.type, 'http_config.authorization type');
      assertHeaderSafe(credentials, 'http_config.authorization credentials');
      return `${this.config.authorization.type} ${credentials}`;
    }
    if (this.config?.bearerToken !== undefined || this.config?.bearerTokenFile !== undefined) {
      const token = (await readConfiguredValue(this.config.bearerToken, this.config.bearerTokenFile, this.baseDirectory))!;
      assertHeaderSafe(token, 'http_config.bearer_token');
      return `Bearer ${token}`;
    }
    if (this.config?.oauth2 && resolveOAuth2) {
      const token = await this.oauth2Token(this.config.oauth2, signal);
      return token.authorization;
    }
    return undefined;
  }

  private async oauth2Token(config: HttpOAuth2Config, signal?: AbortSignal): Promise<CachedToken> {
    if (this.token && this.token.expiresAt - Date.now() > 30_000) {return this.token;}
    if (this.tokenRequest) {return this.tokenRequest;}
    this.tokenRequest = this.requestOAuth2Token(config, signal)
      .then((token) => { this.token = token; return token; })
      .finally(() => { this.tokenRequest = undefined; });
    return this.tokenRequest;
  }

  private async requestOAuth2Token(config: HttpOAuth2Config, signal?: AbortSignal): Promise<CachedToken> {
    const secret = await readConfiguredValue(config.clientSecret, config.clientSecretFile, this.baseDirectory);
    const signingKey = await readConfiguredValue(config.clientCertificateKey, config.clientCertificateKeyFile, this.baseDirectory);
    const params = new URLSearchParams();
    const configuredGrantType = config.endpointParams.grant_type;
    params.set('grant_type', configuredGrantType ?? 'client_credentials');
    if (config.scopes.length > 0 && config.endpointParams.scope === undefined) {params.set('scope', config.scopes.join(' '));}
    for (const [name, value] of Object.entries(config.endpointParams)) {params.set(name, value);}
    if (config.grantType === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
      if (signingKey === undefined) {throw new TypeError('OAuth2 JWT bearer grant requires a signing key');}
      params.set('grant_type', config.grantType);
      params.set('assertion', jwtAssertion(config, signingKey));
    }

    const tokenUrl = new URL(config.tokenUrl);
    const transport = oauthTransportSettings(config, this.baseTransport);
    const endpointParamsSetClient = config.endpointParams.client_id !== undefined;
    if (config.grantType === 'urn:ietf:params:oauth:grant-type:jwt-bearer' || secret === undefined || endpointParamsSetClient) {
      if (!endpointParamsSetClient && config.grantType === 'client_credentials') {params.set('client_id', config.clientId);}
      return this.fetchOAuth2Token(tokenUrl, params, transport, signal);
    }

    const basicAuthorization = `Basic ${Buffer.from(`${config.clientId}:${secret}`).toString('base64')}`;
    const result = await this.fetchOAuth2TokenResponse(tokenUrl, params, transport, signal, basicAuthorization);
    if (!result.ok) {throw new Error(`OAuth2 token request returned HTTP ${result.status}${result.error ? ` (${result.error})` : ''}`);}
    return result.token;
  }

  private async fetchOAuth2Token(
    url: URL,
    params: URLSearchParams,
    transport: TransportSettings,
    signal?: AbortSignal,
  ): Promise<CachedToken> {
    const result = await this.fetchOAuth2TokenResponse(url, params, transport, signal);
    if (!result.ok) {throw new Error(`OAuth2 token request returned HTTP ${result.status}${result.error ? ` (${result.error})` : ''}`);}
    return result.token;
  }

  private async sendOAuth2TokenRequest(
    url: URL,
    params: URLSearchParams,
    transport: TransportSettings,
    signal: AbortSignal,
    authorization?: string,
  ): Promise<Response> {
    const headers = new Headers({
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    });
    await appendConfiguredHeaders(headers, this.config?.httpHeaders, this.baseDirectory);
    if (authorization !== undefined) {headers.set('authorization', authorization);}
    let requestUrl = url;
    let method = 'POST';
    let requestBody: string | undefined = params.toString();
    for (let redirects = 0; ; redirects += 1) {
      const dispatcher = await this.dispatcherFor(requestUrl, transport);
      const response = await fetch(requestUrl, {
        method,
        headers,
        ...(requestBody === undefined ? {} : { body: requestBody }),
        dispatcher,
        signal,
        redirect: 'manual',
      });
      const location = redirectLocation(response.status, response.headers, this.config?.followRedirects !== false);
      if (!location) {return response;}
      if (redirects >= 10) {
        await response.body?.cancel().catch(() => undefined);
        throw new TypeError('HTTP request exceeded 10 redirects');
      }
      const next = await resolveRedirectTarget(response, requestUrl, location);
      if (next.origin !== requestUrl.origin) {this.stripRedirectCredentials(headers, {});}
      if (redirectChangesToGet(response.status, method)) {
        method = 'GET';
        requestBody = undefined;
        headers.delete('content-length');
        headers.delete('content-type');
      }
      requestUrl = next;
    }
  }

  private async fetchOAuth2TokenResponse(
    url: URL,
    params: URLSearchParams,
    transport: TransportSettings,
    signal?: AbortSignal,
    authorization?: string,
  ): Promise<Readonly<{ ok: true; token: CachedToken } | { ok: false; status: number; error?: string }>> {
    const timeoutSignal = AbortSignal.timeout(30_000);
    const requestSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
    const response = await this.sendOAuth2TokenRequest(url, params, transport, requestSignal, authorization);
    return parseOAuth2TokenResponse(response);
  }

  private async dispatcherFor(url: URL, settings: TransportSettings): Promise<Dispatcher> {
    const direct = settings.proxyUrl !== undefined && bypassProxy(url, settings.noProxy);
    const { proxyUrl: _proxyUrl, ...withoutExplicitProxy } = settings;
    const effective: TransportSettings = direct
      ? Object.freeze({ ...withoutExplicitProxy, proxyFromEnvironment: false })
      : settings;
    const socketPath = this.socketPath !== undefined && (url.protocol === 'http:' || url.protocol === 'https:')
      ? this.socketPath
      : undefined;
    const key = JSON.stringify({
      settings: effective,
      socketPath,
      ...(socketPath === undefined ? {} : { protocol: url.protocol }),
    });
    let dispatcher = this.dispatchers.get(key);
    if (!dispatcher) {
      dispatcher = socketPath === undefined
        ? createDispatcher(url, effective, this.baseDirectory)
        : (async () => {
          const tlsOptions = url.protocol === 'https:'
            ? await tlsConnectOptions(effective.tlsConfig, this.baseDirectory)
            : Object.freeze({});
          return new Agent({ connect: { socketPath, allowH2: false, ...tlsOptions } });
        })();
      this.dispatchers.set(key, dispatcher);
      dispatcher.catch(() => this.dispatchers.delete(key));
    }
    return dispatcher;
  }
}
