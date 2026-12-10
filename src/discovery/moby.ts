import { isIP } from 'node:net';
import type { DockerSdConfig, DockerSwarmSdConfig, MobySdFilter } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';
import { swarmNetworkLabels, swarmNodeLabelIndex, swarmNodeTarget, swarmServiceLabelIndex, swarmServicePortIndex, swarmServiceTargetGroups, swarmTaskTargetGroups } from './moby-swarm.js';

const requestTimeoutMs = 30_000;
const maximumRetries = 3;
const maximumRetryDelayMs = 30_000;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const dockerLabelPrefix = '__meta_docker_';

type JsonRecord = Record<string, unknown>;
type MobyApiConfig = Readonly<{
  apiUrl: string;
  socketPath?: string;
  httpConfig?: DockerSdConfig['httpConfig'];
}>;

class MobyApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'MobyApiError';
  }
}

function asRecord(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(context + ' must be an object');
  }
  return value as JsonRecord;
}

function recordOrEmpty(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function field(record: JsonRecord, pascalName: string, camelName: string): unknown {
  return record[pascalName] ?? record[camelName];
}

function scalarLabel(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/g, '_');
}

function hostPort(host: string, port: number | string): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return formattedHost + ':' + port;
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({
    targets: Object.freeze([address]),
    labels: Object.freeze(labels),
  });
}

function retryDelay(response: Response, retryIndex: number): number {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {return Math.min(seconds * 1_000, maximumRetryDelayMs);}
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) {return Math.max(0, Math.min(date - Date.now(), maximumRetryDelayMs));}
  }
  return Math.min(250 * (2 ** retryIndex), 4_000);
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Moby discovery was aborted'));
      return;
    }
    const timer = setTimeout(finish, milliseconds);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve();
    }
    function abort(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason ?? new Error('Moby discovery was aborted'));
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function serializedFilters(filters: readonly MobySdFilter[]): string | undefined {
  if (filters.length === 0) {return undefined;}
  const values: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const filter of filters) {
    const selected = values[filter.name] ?? (values[filter.name] = []);
    selected.push(...filter.values);
  }
  return JSON.stringify(values);
}

class MobyApi {
  private readonly client: HttpClient;
  private readonly baseUrl: URL;

  constructor(config: MobyApiConfig, baseDirectory: string) {
    this.client = new HttpClient(
      config.httpConfig,
      baseDirectory,
      config.socketPath === undefined ? {} : { socketPath: config.socketPath },
    );
    this.baseUrl = new URL(config.apiUrl.endsWith('/') ? config.apiUrl : config.apiUrl + '/');
  }

  async list(path: string, filters: readonly MobySdFilter[], signal: AbortSignal): Promise<JsonRecord[]> {
    const url = new URL(path.replace(/^\/+/, ''), this.baseUrl);
    const filterText = serializedFilters(filters);
    if (filterText !== undefined) {url.searchParams.set('filters', filterText);}
    const payload = await this.get(url, signal);
    if (!Array.isArray(payload)) {throw new TypeError('Moby API ' + url.pathname + ' response must be an array');}
    return payload.map((value, index) => asRecord(value, 'Moby API response[' + index + ']'));
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async get(url: URL, signal: AbortSignal): Promise<unknown> {
    for (let attempt = 0; attempt <= maximumRetries; attempt += 1) {
      let response: Response;
      try {
        response = await this.client.request(url, {
          headers: {
            accept: 'application/json',
            'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        });
      } catch (error) {
        if (signal.aborted || attempt === maximumRetries) {throw error;}
        await abortableDelay(Math.min(250 * (2 ** attempt), 4_000), signal);
        continue;
      }

      if (!response.ok) {
        if (retryableStatuses.has(response.status) && attempt < maximumRetries) {
          const delayMs = retryDelay(response, attempt);
          await response.body?.cancel().catch(() => undefined);
          await abortableDelay(delayMs, signal);
          continue;
        }
        const detail = (await response.text().catch(() => '')).slice(0, 512);
        throw new MobyApiError(
          response.status,
          'Moby API returned HTTP ' + response.status + (detail ? ': ' + detail : ''),
        );
      }

      const payload = await response.text();
      try {
        return JSON.parse(payload) as unknown;
      } catch (error) {
        throw new TypeError('Moby API returned invalid JSON: ' + (error as Error).message);
      }
    }
    throw new Error('Moby API request retry limit was exceeded');
  }
}

function mergeLabels(...sources: readonly Readonly<Record<string, string>>[]): Record<string, string> {
  return Object.assign({}, ...sources);
}

function addSanitizedMapLabels(
  labels: Record<string, string>,
  prefix: string,
  value: unknown,
): void {
  for (const [key, item] of Object.entries(recordOrEmpty(value))) {
    labels[prefix + labelName(key)] = scalarLabel(item);
  }
}

function dockerNetworkLabels(networks: readonly JsonRecord[]): Map<string, Record<string, string>> {
  const labels = new Map<string, Record<string, string>>();
  for (const network of networks) {
    const id = scalarLabel(field(network, 'Id', 'id'));
    const networkLabels: Record<string, string> = {
      [dockerLabelPrefix + 'network_id']: id,
      [dockerLabelPrefix + 'network_name']: scalarLabel(field(network, 'Name', 'name')),
      [dockerLabelPrefix + 'network_scope']: scalarLabel(field(network, 'Scope', 'scope')),
      [dockerLabelPrefix + 'network_internal']: String(Boolean(field(network, 'Internal', 'internal'))),
      [dockerLabelPrefix + 'network_ingress']: String(Boolean(field(network, 'Ingress', 'ingress'))),
    };
    addSanitizedMapLabels(networkLabels, dockerLabelPrefix + 'network_label_', field(network, 'Labels', 'labels'));
    labels.set(id, networkLabels);
  }
  return labels;
}

function dockerContainerCommonLabels(container: JsonRecord): Record<string, string> {
  const names = list(field(container, 'Names', 'names'));
  const hostConfig = recordOrEmpty(field(container, 'HostConfig', 'hostConfig'));
  const labels: Record<string, string> = {
    [dockerLabelPrefix + 'container_id']: scalarLabel(field(container, 'Id', 'id')),
    [dockerLabelPrefix + 'container_name']: scalarLabel(names[0]),
    [dockerLabelPrefix + 'container_network_mode']: scalarLabel(field(hostConfig, 'NetworkMode', 'networkMode')),
  };
  const image = scalarLabel(field(container, 'Image', 'image'));
  const imageId = scalarLabel(field(container, 'ImageID', 'imageID'));
  if (image.length > 0) {labels[dockerLabelPrefix + 'container_image'] = image;}
  if (imageId.length > 0) {labels[dockerLabelPrefix + 'container_image_id'] = imageId;}
  addSanitizedMapLabels(labels, dockerLabelPrefix + 'container_label_', field(container, 'Labels', 'labels'));
  return labels;
}

function containerNetworkMap(container: JsonRecord): JsonRecord {
  const networkSettings = recordOrEmpty(field(container, 'NetworkSettings', 'networkSettings'));
  return recordOrEmpty(field(networkSettings, 'Networks', 'networks'));
}

function dockerNetworkAddress(network: JsonRecord): string {
  const ipv4 = scalarLabel(field(network, 'IPAddress', 'ipAddress'));
  if (ipv4.length > 0 && isIP(ipv4) !== 0) {return ipv4;}
  const ipv6 = scalarLabel(field(network, 'GlobalIPv6Address', 'globalIPv6Address'));
  return ipv6.length > 0 && isIP(ipv6) !== 0 ? ipv6 : '';
}

function dockerPortType(port: JsonRecord): string {
  return scalarLabel(field(port, 'Type', 'type')).toLowerCase();
}

function dockerTargetGroups(
  containers: readonly JsonRecord[],
  networkLabels: ReadonlyMap<string, Record<string, string>>,
  config: DockerSdConfig,
): FileTargetGroup[] {
  const allContainers = new Map<string, JsonRecord>();
  for (const container of containers) {
    allContainers.set(scalarLabel(field(container, 'Id', 'id')), container);
  }

  const groups: FileTargetGroup[] = [];
  for (const container of containers) {
    const names = list(field(container, 'Names', 'names'));
    if (names.length === 0) {continue;}

    const commonLabels = dockerContainerCommonLabels(container);
    const hostConfig = recordOrEmpty(field(container, 'HostConfig', 'hostConfig'));
    const hostNetworkMode = scalarLabel(field(hostConfig, 'NetworkMode', 'networkMode'));
    let networks = containerNetworkMap(container);
    let networkMode = hostNetworkMode;
    const visited = new Set<string>();
    while (Object.keys(networks).length === 0 && networkMode.startsWith('container:')) {
      const containerId = networkMode.slice('container:'.length);
      if (containerId.length === 0 || visited.has(containerId)) {break;}
      visited.add(containerId);
      const sharedContainer = allContainers.get(containerId);
      if (!sharedContainer) {break;}
      networks = containerNetworkMap(sharedContainer);
      const sharedHostConfig = recordOrEmpty(field(sharedContainer, 'HostConfig', 'hostConfig'));
      networkMode = scalarLabel(field(sharedHostConfig, 'NetworkMode', 'networkMode'));
    }

    let networkEntries = Object.entries(networks)
      .filter((entry): entry is [string, JsonRecord] => typeof entry[1] === 'object' && entry[1] !== null && !Array.isArray(entry[1]));
    if (config.matchFirstNetwork && networkEntries.length > 1) {
      networkEntries = networkEntries.sort(([left], [right]) => left < right ? -1 : 1).slice(0, 1);
    }

    const ports = list(field(container, 'Ports', 'ports')).map((value) => recordOrEmpty(value));
    for (const [, network] of networkEntries) {
      const networkIp = dockerNetworkAddress(network);
      const networkId = scalarLabel(field(network, 'NetworkID', 'networkId'));
      const networkSpecificLabels = networkLabels.get(networkId) ?? {};
      let added = false;
      for (const port of ports) {
        if (dockerPortType(port) !== 'tcp') {continue;}
        const privatePort = Number(field(port, 'PrivatePort', 'privatePort'));
        if (!Number.isInteger(privatePort) || privatePort < 1 || privatePort > 65_535) {continue;}
        const labels = mergeLabels(commonLabels, networkSpecificLabels);
        labels[dockerLabelPrefix + 'network_ip'] = networkIp;
        labels[dockerLabelPrefix + 'port_private'] = String(privatePort);
        const publicPort = Number(field(port, 'PublicPort', 'publicPort'));
        if (Number.isInteger(publicPort) && publicPort > 0) {
          labels[dockerLabelPrefix + 'port_public'] = String(publicPort);
          labels[dockerLabelPrefix + 'port_public_ip'] = scalarLabel(field(port, 'IP', 'ip'));
        }
        groups.push(targetGroup(hostPort(networkIp, privatePort), labels));
        added = true;
      }

      if (!added) {
        const labels = mergeLabels(commonLabels, networkSpecificLabels);
        labels[dockerLabelPrefix + 'network_ip'] = networkIp;
        const address = hostNetworkMode === 'host'
          ? config.hostNetworkingHost
          : hostPort(networkIp, config.port);
        groups.push(targetGroup(address, labels));
      }
    }
  }
  return groups;
}


export class DockerDiscovery {
  private readonly api: MobyApi;

  constructor(private readonly config: DockerSdConfig, baseDirectory = process.cwd()) {
    this.api = new MobyApi(config, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const [containers, networks] = await Promise.all([
      this.api.list('containers/json', this.config.filters, signal),
      this.api.list('networks', [], signal),
    ]);
    const groups = dockerTargetGroups(containers, dockerNetworkLabels(networks), this.config);
    return Object.freeze(groups);
  }

  async validate(): Promise<void> {
    await this.api.validate();
  }

  async close(): Promise<void> {
    await this.api.close();
  }
}

export class DockerSwarmDiscovery {
  private readonly api: MobyApi;

  constructor(private readonly config: DockerSwarmSdConfig, baseDirectory = process.cwd()) {
    this.api = new MobyApi(config, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    if (this.config.role === 'nodes') {
      const nodes = await this.api.list('nodes', this.config.filters, signal);
      return Object.freeze(nodes.map((node) => swarmNodeTarget(node, this.config.port)));
    }

    if (this.config.role === 'services') {
      const [services, networks] = await Promise.all([
        this.api.list('services', this.config.filters, signal),
        this.api.list('networks', [], signal),
      ]);
      return Object.freeze(swarmServiceTargetGroups(services, swarmNetworkLabels(networks), this.config.port));
    }

    const [tasks, services, nodes, networks] = await Promise.all([
      this.api.list('tasks', this.config.filters, signal),
      this.api.list('services', [], signal),
      this.api.list('nodes', [], signal),
      this.api.list('networks', [], signal),
    ]);
    return Object.freeze(swarmTaskTargetGroups(
      tasks,
      swarmServiceLabelIndex(services),
      swarmServicePortIndex(services),
      swarmNodeLabelIndex(nodes),
      swarmNetworkLabels(networks),
      this.config.port,
    ));
  }

  async validate(): Promise<void> {
    await this.api.validate();
  }

  async close(): Promise<void> {
    await this.api.close();
  }
}

export async function validateDockerSdConfig(config: DockerSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new DockerDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}

export async function validateDockerSwarmSdConfig(config: DockerSwarmSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new DockerSwarmDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
