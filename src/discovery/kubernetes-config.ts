import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { AgentOptions as HttpsAgentOptions } from 'node:https';
import {
  Agent,
  EnvHttpProxyAgent,
  ProxyAgent,
  Socks5ProxyAgent,
  type Dispatcher,
} from 'undici';
import type { HttpClientConfig, KubernetesSdConfig } from '../config/index.js';
import { HttpClient, sanitizeHttpProxyUrl, shouldBypassHttpProxy } from '../util/http-client.js';
import type { Cluster, KubeConfig, KubernetesSdk, User } from './kubernetes-utils.js';
import type { KubernetesDispatcherOptions } from './kubernetes-sdk-types.js';
import { loadProviderPackage } from './provider-package.js';

async function readConfiguredValue(value: string | undefined, file: string | undefined, baseDirectory: string): Promise<string | undefined> {
  if (value !== undefined) {return value;}
  if (file === undefined) {return undefined;}
  return (await readFile(resolve(baseDirectory, file), 'utf8')).replace(/\r?\n$/u, '');
}

export type KubernetesHttpTransport = Readonly<{
  httpClient?: HttpClient;
  dispatchers: Set<Dispatcher>;
}>;

export type KubernetesConfigResult = Readonly<{
  kubeConfig: KubeConfig;
  transport: KubernetesHttpTransport;
  sdk: KubernetesSdk;
}>;

type KubeConfigDispatcherAccess = {
  createDispatcher(cluster: Cluster | null, agentOptions: HttpsAgentOptions): Dispatcher | undefined;
};

type UndiciConnectOptions = NonNullable<NonNullable<ConstructorParameters<typeof Agent>[0]>['connect']>;
type UndiciTlsOptions = NonNullable<ProxyAgent.Options['requestTls']>;

async function sharedTlsOptions(httpConfig: HttpClientConfig | undefined, baseDirectory: string): Promise<Readonly<Record<string, unknown>>> {
  const tls = httpConfig?.tlsConfig;
  if (!tls) {return {};}
  const ca = await readConfiguredValue(tls.ca, tls.caFile, baseDirectory);
  const cert = await readConfiguredValue(tls.cert, tls.certFile, baseDirectory);
  const key = await readConfiguredValue(tls.key, tls.keyFile, baseDirectory);
  const versions = {
    TLS10: 'TLSv1',
    TLS11: 'TLSv1.1',
    TLS12: 'TLSv1.2',
    TLS13: 'TLSv1.3',
  } as const;
  return {
    ...(ca === undefined ? {} : { ca }),
    ...(cert === undefined ? {} : { cert }),
    ...(key === undefined ? {} : { key }),
    ...(tls.serverName === undefined ? {} : { servername: tls.serverName }),
    ...(tls.minVersion === undefined ? {} : { minVersion: versions[tls.minVersion] }),
    ...(tls.maxVersion === undefined ? {} : { maxVersion: versions[tls.maxVersion] }),
    rejectUnauthorized: !tls.insecureSkipVerify,
  };
}

export async function closeKubernetesTransport(transport: KubernetesHttpTransport): Promise<void> {
  await Promise.allSettled([
    ...(transport.httpClient === undefined ? [] : [transport.httpClient.close()]),
    ...[...transport.dispatchers].map((dispatcher) => dispatcher.close()),
  ]);
  transport.dispatchers.clear();
}

type DispatcherOptions = KubernetesDispatcherOptions;

type DispatcherSettings = Readonly<{
  serverUrl: URL;
  sharedTls: Readonly<Record<string, unknown>>;
  httpConfig: HttpClientConfig | undefined;
  proxyHeaders: Record<string, string[]>;
  noProxy: HttpClientConfig['noProxy'];
  enableHttp2: boolean;
  originalCreateDispatcherOptions: KubeConfig['createDispatcherOptions'];
  cachedDispatchers: Map<string, Dispatcher>;
  dispatchers: Set<Dispatcher>;
}>;

function loadKubeConfigSource(config: KubernetesSdConfig, baseDirectory: string, kubeConfig: KubeConfig): void {
  if (config.kubeconfigFile !== undefined) {
    kubeConfig.loadFromFile(resolve(baseDirectory, config.kubeconfigFile));
    if (!kubeConfig.getCurrentCluster()?.server) {
      throw new TypeError(`Kubernetes kubeconfig ${config.kubeconfigFile} has no active cluster`);
    }
    return;
  }
  if (config.apiServer === undefined) {
    if (!process.env.KUBERNETES_SERVICE_HOST || !process.env.KUBERNETES_SERVICE_PORT) {
      throw new TypeError('Kubernetes discovery requires api_server, kubeconfig_file, or in-cluster service environment variables');
    }
    kubeConfig.loadFromCluster();
    if (!kubeConfig.getCurrentCluster()?.server) {
      throw new TypeError('Kubernetes in-cluster configuration has no active API server');
    }
    return;
  }
  loadApiServerKubeConfig(config, baseDirectory, kubeConfig);
}

function loadApiServerKubeConfig(config: KubernetesSdConfig, baseDirectory: string, kubeConfig: KubeConfig): void {
  const server = (config.apiServer as string).replace(/\/+$/u, '');
  const tls = config.httpConfig?.tlsConfig;
  const [caFile, certFile, keyFile] = [tls?.caFile, tls?.certFile, tls?.keyFile]
    .map((file) => file === undefined ? undefined : resolve(baseDirectory, file));
  const cluster: Cluster = {
    name: 'prometheus-ts',
    server,
    skipTLSVerify: tls?.insecureSkipVerify ?? new URL(server).protocol === 'http:',
    ...(tls?.ca === undefined ? {} : { caData: Buffer.from(tls.ca, 'utf8').toString('base64') }),
    ...(caFile === undefined ? {} : { caFile }),
    ...(tls?.serverName === undefined ? {} : { tlsServerName: tls.serverName }),
    ...(config.httpConfig?.proxyUrl === undefined ? {} : { proxyUrl: config.httpConfig.proxyUrl }),
  };
  const user: User = { name: 'prometheus-ts' };
  if (certFile !== undefined) {Object.assign(user, { certFile });}
  if (keyFile !== undefined) {Object.assign(user, { keyFile });}
  if (tls?.cert !== undefined) {Object.assign(user, { certData: Buffer.from(tls.cert, 'utf8').toString('base64') });}
  if (tls?.key !== undefined) {Object.assign(user, { keyData: Buffer.from(tls.key, 'utf8').toString('base64') });}
  kubeConfig.loadFromClusterAndUser(cluster, user);
}

function targetTlsOptions(options: DispatcherOptions, sharedTls: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (options.type === 'proxy' || options.type === 'socks') {return { ...options.requestTls, ...sharedTls };}
  if (options.type === 'agent') {return { ...options.connect, ...sharedTls };}
  return { ...sharedTls };
}

function proxySettings(
  currentUrl: URL,
  options: DispatcherOptions,
  httpConfig: HttpClientConfig | undefined,
  noProxy: HttpClientConfig['noProxy'],
): Readonly<{ bypass: boolean; environmentProxy: boolean; proxyUri: string | undefined }> {
  const bypass = shouldBypassHttpProxy(currentUrl, noProxy);
  const environmentProxy = httpConfig?.proxyFromEnvironment === true && httpConfig.proxyUrl === undefined && !bypass;
  const nativeProxyUrl = (options.type === 'proxy' || options.type === 'socks') && !bypass && !environmentProxy
    ? options.uri
    : undefined;
  return { bypass, environmentProxy, proxyUri: httpConfig?.proxyUrl ?? nativeProxyUrl };
}

function dispatcherCacheKey(
  proxyUri: string | undefined,
  environmentProxy: boolean,
  bypass: boolean,
  enableHttp2: boolean,
  targetTls: Record<string, unknown>,
  proxyHeaders: Record<string, string[]>,
): string {
  return JSON.stringify({
    proxyUri,
    environmentProxy,
    bypass,
    enableHttp2,
    targetTls,
    proxyHeaders,
    proxyType: proxyUri === undefined ? undefined : new URL(proxyUri).protocol,
  });
}

function createProxyDispatcher(
  proxyUri: string,
  options: DispatcherOptions,
  targetTls: Record<string, unknown>,
  enableHttp2: boolean,
  proxyHeaders: Record<string, string[]>,
): Dispatcher {
  const proxy = sanitizeHttpProxyUrl(proxyUri);
  if (proxy.url.protocol === 'socks5:' || proxy.url.protocol === 'socks5h:') {
    const socksProxyUrl = new URL(proxy.url);
    if (socksProxyUrl.protocol === 'socks5h:') {socksProxyUrl.protocol = 'socks5:';}
    return new Socks5ProxyAgent(socksProxyUrl, {
      allowH2: enableHttp2,
      requestTls: targetTls as UndiciTlsOptions,
      headers: proxyHeaders,
      ...(proxy.username === undefined ? {} : { username: proxy.username }),
      ...(proxy.password === undefined ? {} : { password: proxy.password }),
    });
  }
  return new ProxyAgent({
    uri: proxy.url.toString(),
    allowH2: enableHttp2,
    requestTls: targetTls as UndiciTlsOptions,
    headers: proxyHeaders,
    ...(options.type === 'proxy' ? { connect: options.connect as UndiciConnectOptions } : {}),
    ...(proxy.token === undefined ? {} : { token: proxy.token }),
  });
}

function makeDispatcher(
  environmentProxy: boolean,
  proxyUri: string | undefined,
  bypass: boolean,
  options: DispatcherOptions,
  targetTls: Record<string, unknown>,
  settings: DispatcherSettings,
): Dispatcher {
  if (environmentProxy) {
    return new EnvHttpProxyAgent({
      allowH2: settings.enableHttp2,
      requestTls: targetTls as UndiciTlsOptions,
      headers: settings.proxyHeaders,
      ...(settings.noProxy === undefined ? {} : { noProxy: settings.noProxy }),
    });
  }
  if (proxyUri !== undefined && !bypass) {
    return createProxyDispatcher(proxyUri, options, targetTls, settings.enableHttp2, settings.proxyHeaders);
  }
  return new Agent({
    allowH2: settings.enableHttp2,
    connect: { ...targetTls, allowH2: settings.enableHttp2 } as UndiciConnectOptions,
  });
}

function createConfiguredDispatcher(
  apiCluster: Cluster | null,
  agentOptions: HttpsAgentOptions,
  settings: DispatcherSettings,
): Dispatcher {
  const currentUrl = apiCluster?.server ? new URL(apiCluster.server) : settings.serverUrl;
  const configuredOptions = { ...agentOptions, ...settings.sharedTls } as HttpsAgentOptions;
  const options = settings.originalCreateDispatcherOptions(apiCluster, configuredOptions);
  const { bypass, environmentProxy, proxyUri } = proxySettings(currentUrl, options, settings.httpConfig, settings.noProxy);
  const targetTls = targetTlsOptions(options, settings.sharedTls);
  const key = dispatcherCacheKey(proxyUri, environmentProxy, bypass, settings.enableHttp2, targetTls, settings.proxyHeaders);
  const cached = settings.cachedDispatchers.get(key);
  if (cached) {return cached;}
  const dispatcher = makeDispatcher(environmentProxy, proxyUri, bypass, options, targetTls, settings);
  settings.cachedDispatchers.set(key, dispatcher);
  settings.dispatchers.add(dispatcher);
  return dispatcher;
}

function installKubernetesDispatcher(
  kubeConfig: KubeConfig,
  httpConfig: HttpClientConfig | undefined,
  serverUrl: URL,
  sharedTls: Readonly<Record<string, unknown>>,
  dispatchers: Set<Dispatcher>,
): void {
  const noProxy = httpConfig?.noProxy;
  const settings: DispatcherSettings = {
    serverUrl,
    sharedTls,
    httpConfig,
    proxyHeaders: Object.fromEntries(Object.entries(httpConfig?.proxyConnectHeader ?? {})
      .map(([name, values]) => [name, [...values]])),
    noProxy,
    enableHttp2: httpConfig?.enableHttp2 ?? true,
    originalCreateDispatcherOptions: kubeConfig.createDispatcherOptions.bind(kubeConfig),
    cachedDispatchers: new Map(),
    dispatchers,
  };
  const configWithDispatcher = kubeConfig as unknown as KubeConfigDispatcherAccess;
  configWithDispatcher.createDispatcher = (apiCluster, agentOptions) => createConfiguredDispatcher(apiCluster, agentOptions, settings);
}

async function prepareKubeConfig(
  config: KubernetesSdConfig,
  baseDirectory: string,
  kubeConfig: KubeConfig,
  httpClient: HttpClient | undefined,
  dispatchers: Set<Dispatcher>,
): Promise<void> {
  const cluster = kubeConfig.getCurrentCluster();
  if (!cluster?.server) {throw new TypeError('Kubernetes configuration has no active API server');}
  const serverUrl = new URL(cluster.server);
  const httpConfig = config.httpConfig;
  if (httpConfig?.tlsConfig && serverUrl.protocol !== 'https:') {
    throw new TypeError('Kubernetes http_config.tls_config requires an https API server');
  }
  if (httpClient) {await httpClient.validate();}
  if (httpConfig?.proxyUrl !== undefined) {Reflect.set(cluster, 'proxyUrl', httpConfig.proxyUrl);}
  else if (httpConfig?.proxyFromEnvironment) {Reflect.deleteProperty(cluster, 'proxyUrl');}
  const sharedTls = await sharedTlsOptions(httpConfig, baseDirectory);
  installKubernetesDispatcher(kubeConfig, httpConfig, serverUrl, sharedTls, dispatchers);
  if (httpClient) {installKubernetesAuthentication(kubeConfig, httpClient);}
}

function installKubernetesAuthentication(kubeConfig: KubeConfig, httpClient: HttpClient): void {
  const applySecurityAuthentication = kubeConfig.applySecurityAuthentication.bind(kubeConfig);
  kubeConfig.applySecurityAuthentication = async (context) => {
    await applySecurityAuthentication(context);
    const headers = await httpClient.configuredHeaders(context.getSignal());
    headers.forEach((value, name) => context.setHeaderParam(name, value));
  };
}

export async function createKubeConfig(config: KubernetesSdConfig, baseDirectory: string): Promise<KubernetesConfigResult> {
  const sdk = await loadProviderPackage<KubernetesSdk>('@kubernetes/client-node', 'Kubernetes');
  const kubeConfig = new sdk.KubeConfig();
  const dispatchers = new Set<Dispatcher>();
  const httpClient = config.httpConfig === undefined ? undefined : new HttpClient(config.httpConfig, baseDirectory);
  const transport: KubernetesHttpTransport = Object.freeze({
    ...(httpClient === undefined ? {} : { httpClient }),
    dispatchers,
  });
  try {
    loadKubeConfigSource(config, baseDirectory, kubeConfig);
    await prepareKubeConfig(config, baseDirectory, kubeConfig, httpClient, dispatchers);
    return Object.freeze({ kubeConfig, transport, sdk });
  } catch (error) {
    await closeKubernetesTransport(transport);
    throw error;
  }
}
