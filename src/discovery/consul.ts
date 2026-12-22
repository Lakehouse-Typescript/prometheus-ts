import type { ConsulSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import type { FileTargetGroup } from './file.js';
import { log } from '../util/logger.js';

const requestTimeoutMs = 30_000;
const maximumConcurrentServiceRequests = 8;

type ConsulRecord = Record<string, unknown>;

function record(value: unknown, context: string): ConsulRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(context + ' must be an object');
  }
  return value as ConsulRecord;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringMap(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {return Object.freeze({});}
  return Object.freeze(Object.fromEntries(Object.entries(value)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')));
}

function metaLabelName(prefix: string, key: string): string {
  return prefix + key.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function hostPort(address: string, port: number): string {
  const host = address.includes(':') && !address.startsWith('[') ? '[' + address + ']' : address;
  return host + ':' + port;
}

function consulApiUrl(config: ConsulSdConfig, path: string, parameters: URLSearchParams): URL {
  const prefix = config.pathPrefix.replace(/^\/+|\/+$/gu, '');
  const url = new URL(config.scheme + '://' + config.server);
  url.pathname = '/' + (prefix ? prefix + '/' : '') + 'v1/' + path.replace(/^\/+/u, '');
  for (const [key, value] of parameters) {url.searchParams.append(key, value);}
  return url;
}

function commonParameters(config: ConsulSdConfig): URLSearchParams {
  const parameters = new URLSearchParams();
  if (config.datacenter !== undefined) {parameters.set('dc', config.datacenter);}
  if (config.namespace !== undefined) {parameters.set('ns', config.namespace);}
  if (config.partition !== undefined) {parameters.set('partition', config.partition);}
  if (config.allowStale) {parameters.set('stale', '');}
  for (const [key, value] of Object.entries(config.nodeMeta)) {
    parameters.append('node-meta', key + ':' + value);
  }
  return parameters;
}

function consulHeaders(config: ConsulSdConfig): Readonly<Record<string, string>> {
  return Object.freeze({
    accept: 'application/json',
    ...(config.token === undefined ? {} : { 'x-consul-token': config.token }),
  });
}

async function readConsulJson(
  client: HttpClient,
  url: URL,
  config: ConsulSdConfig,
  signal: AbortSignal,
): Promise<unknown> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
  const response = await client.request(url, {
    headers: consulHeaders(config),
    signal: requestSignal,
  });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Consul service discovery returned HTTP ' + response.status + ' for ' + url.pathname);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new TypeError('Consul service discovery returned invalid JSON: '
      + (error instanceof Error ? error.message : String(error)));
  }
}

async function readServiceNames(
  client: HttpClient,
  config: ConsulSdConfig,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const parameters = commonParameters(config);
  if (config.filter !== undefined) {parameters.set('filter', config.filter);}
  const response = record(await readConsulJson(
    client,
    consulApiUrl(config, 'catalog/services', parameters),
    config,
    signal,
  ), 'Consul catalog services response');
  const serviceNames = Object.keys(response).filter((name) => name.length > 0);
  if (config.services.length === 0) {return Object.freeze(serviceNames);}
  const available = new Set(serviceNames);
  return Object.freeze(config.services.filter((name) => available.has(name)));
}

function healthStatus(value: unknown): string {
  if (!Array.isArray(value)) {return 'passing';}
  let result = 'passing';
  for (const rawCheck of value) {
    if (typeof rawCheck !== 'object' || rawCheck === null || Array.isArray(rawCheck)) {continue;}
    const status = stringValue((rawCheck as ConsulRecord).Status)?.toLowerCase();
    if (status === 'critical') {return 'critical';}
    if (status === 'warning') {result = 'warning';}
  }
  return result;
}

function taggedAddresses(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {return Object.freeze({});}
  const result: Record<string, string> = {};
  for (const [name, address] of Object.entries(value)) {
    if (typeof address === 'string') {result[name] = address;}
    else if (typeof address === 'object' && address !== null && !Array.isArray(address)) {
      const text = stringValue((address as ConsulRecord).Address);
      if (text !== undefined) {result[name] = text;}
    }
  }
  return Object.freeze(result);
}

function serviceTargetGroup(value: unknown, serviceName: string, config: ConsulSdConfig): FileTargetGroup | undefined {
  const entry = record(value, 'Consul health service entry');
  const node = record(entry.Node ?? {}, 'Consul health service node');
  const service = record(entry.Service ?? {}, 'Consul health service');
  const nodeAddress = stringValue(node.Address);
  const serviceAddress = stringValue(service.Address) ?? '';
  const targetAddress = serviceAddress || nodeAddress;
  const port = service.Port;
  if (
    targetAddress === undefined
    || typeof port !== 'number'
    || !Number.isInteger(port)
    || port < 1
    || port > 65_535
  ) {
    return undefined;
  }

  const nodeName = stringValue(node.Node) ?? '';
  const serviceId = stringValue(service.ID) ?? '';
  const serviceLabel = stringValue(service.Service) ?? serviceName;
  const datacenter = stringValue(node.Datacenter) ?? '';
  const partition = stringValue(service.Partition) ?? stringValue(node.Partition) ?? config.partition ?? '';
  const tags = Array.isArray(service.Tags)
    ? service.Tags.filter((tag): tag is string => typeof tag === 'string')
    : [];
  const nodeMetadata = stringMap(node.Meta ?? node.NodeMeta);
  const serviceMetadata = stringMap(service.Meta);
  const nodeTaggedAddresses = taggedAddresses(node.TaggedAddresses);
  const labels: Record<string, string> = {
    __meta_consul_address: nodeAddress ?? '',
    __meta_consul_dc: datacenter,
    __meta_consul_health: healthStatus(entry.Checks),
    __meta_consul_namespace: stringValue(service.Namespace) ?? '',
    __meta_consul_partition: partition,
    __meta_consul_node: nodeName,
    __meta_consul_service_address: serviceAddress,
    __meta_consul_service_id: serviceId,
    __meta_consul_service_port: String(port),
    __meta_consul_service: serviceLabel,
    __meta_consul_tags: [
      config.tagSeparator,
      tags.join(config.tagSeparator),
      config.tagSeparator,
    ].join(''),
    __address__: hostPort(targetAddress, port),
  };
  for (const [key, text] of Object.entries(nodeMetadata)) {
    labels[metaLabelName('__meta_consul_metadata_', key)] = text;
  }
  for (const [key, text] of Object.entries(serviceMetadata)) {
    labels[metaLabelName('__meta_consul_service_metadata_', key)] = text;
  }
  for (const [key, text] of Object.entries(nodeTaggedAddresses)) {
    labels[metaLabelName('__meta_consul_tagged_address_', key)] = text;
  }
  return Object.freeze({
    targets: Object.freeze([labels.__address__!]),
    labels: Object.freeze(labels),
  });
}

async function readHealthService(
  client: HttpClient,
  serviceName: string,
  config: ConsulSdConfig,
  signal: AbortSignal,
): Promise<readonly FileTargetGroup[]> {
  const parameters = commonParameters(config);
  if (config.healthFilter !== undefined) {parameters.set('filter', config.healthFilter);}
  for (const tag of config.tags) {parameters.append('tag', tag);}
  const path = 'health/service/' + encodeURIComponent(serviceName);
  const response = await readConsulJson(client, consulApiUrl(config, path, parameters), config, signal);
  if (!Array.isArray(response)) {throw new TypeError('Consul health service response must be an array');}
  return Object.freeze(response.flatMap((entry) => {
    const target = serviceTargetGroup(entry, serviceName, config);
    return target === undefined ? [] : [target];
  }));
}

export async function readConsulTargetGroups(
  config: ConsulSdConfig,
  baseDirectory: string,
  signal: AbortSignal,
  client?: HttpClient,
): Promise<readonly FileTargetGroup[]> {
  const ownedClient = client === undefined;
  const httpClient = client ?? new HttpClient(config.httpConfig, baseDirectory);
  try {
    const mustListServices = config.services.length === 0
      || config.filter !== undefined
      || config.tags.length > 0
      || Object.keys(config.nodeMeta).length > 0;
    const services = mustListServices
      ? await readServiceNames(httpClient, config, signal)
      : config.services;
    const result: FileTargetGroup[] = [];
    let nextIndex = 0;
    let failures = 0;
    let firstError: unknown;
    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const serviceName = services[nextIndex];
        if (serviceName === undefined) {return;}
        nextIndex += 1;
        try {
          result.push(...await readHealthService(httpClient, serviceName,
            config, signal));
        } catch (error) {
          if (signal.aborted) {throw error;}
          failures += 1;
          firstError ??= error;
          log('warn', `Consul discovery failed for ${serviceName}: ` +
            String(error));
        }
      }
    };
    const outcomes = await Promise.allSettled(Array.from(
      { length: Math.min(maximumConcurrentServiceRequests, services.length) },
      () => worker(),
    ));
    const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (failure) {throw failure.reason;}
    if (signal.aborted) {return Object.freeze([]);}
    if (failures === services.length && failures > 0) {throw firstError;}
    return Object.freeze(result);
  } finally {
    if (ownedClient) {await httpClient.close();}
  }
}

export async function validateConsulSdConfig(
  config: ConsulSdConfig,
  baseDirectory: string,
): Promise<void> {
  const client = new HttpClient(config.httpConfig, baseDirectory);
  try {
    await client.validate();
  } finally {
    await client.close();
  }
}

