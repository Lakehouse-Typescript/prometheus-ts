import { isIP } from 'node:net';
import type { HetznerSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';

const cloudApiBase = new URL('https://api.hetzner.cloud/v1/');
const robotApiBase = new URL('https://robot-ws.your-server.de/');
const requestTimeoutMs = 30_000;
const cloudPageSize = 50;
const maximumRetries = 3;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const commonLabelPrefix = '__meta_hetzner_';
const cloudLabelPrefix = `${commonLabelPrefix}hcloud_`;
const robotLabelPrefix = `${commonLabelPrefix}robot_`;

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be an object`);
  }
  return value as JsonRecord;
}

function recordOrEmpty(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function scalarLabel(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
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
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function retryDelay(response: Response, retryIndex: number): number {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {return Math.min(seconds * 1_000, 30_000);}
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) {return Math.max(0, Math.min(date - Date.now(), 30_000));}
  }
  return Math.min(250 * (2 ** retryIndex), 4_000);
}

function cloudServerTarget(server: JsonRecord, networksById: ReadonlyMap<string, string>, port: number): FileTargetGroup | undefined {
  const publicNet = recordOrEmpty(server.public_net);
  // Servers may have no public IPv4 or IPv6 address. Prometheus still
  // discovers them, without an address, so relabeling can pick a private IP.
  const ipv4 = stringValue(recordOrEmpty(publicNet.ipv4).ip) ?? '';
  const ipv6Network = stringValue(recordOrEmpty(publicNet.ipv6).network) ?? '';
  const location = recordOrEmpty(server.location);
  const serverType = recordOrEmpty(server.server_type);
  const labels: Record<string, string> = {
    [`${commonLabelPrefix}role`]: 'hcloud',
    [`${commonLabelPrefix}server_id`]: scalarLabel(server.id),
    [`${commonLabelPrefix}server_name`]: scalarLabel(server.name),
    [`${commonLabelPrefix}server_status`]: scalarLabel(server.status),
    ...(ipv4 === '' ? {} : { [`${commonLabelPrefix}public_ipv4`]: ipv4 }),
    ...(ipv6Network === ''
      ? {}
      : { [`${commonLabelPrefix}public_ipv6_network`]: ipv6Network }),
    [`${cloudLabelPrefix}location`]: scalarLabel(location.name),
    [`${cloudLabelPrefix}location_network_zone`]: scalarLabel(location.network_zone),
    [`${cloudLabelPrefix}datacenter_location`]: scalarLabel(location.name),
    [`${cloudLabelPrefix}datacenter_location_network_zone`]: scalarLabel(location.network_zone),
    [`${cloudLabelPrefix}cpu_cores`]: scalarLabel(serverType.cores),
    [`${cloudLabelPrefix}cpu_type`]: scalarLabel(serverType.cpu_type),
    [`${cloudLabelPrefix}memory_size_gb`]: typeof serverType.memory === 'number' && Number.isFinite(serverType.memory)
      ? String(Math.trunc(serverType.memory))
      : '',
    [`${cloudLabelPrefix}disk_size_gb`]: scalarLabel(serverType.disk),
    [`${cloudLabelPrefix}server_type`]: scalarLabel(serverType.name),
  };

  if (typeof server.image === 'object' && server.image !== null && !Array.isArray(server.image)) {
    const image = server.image as JsonRecord;
    labels[`${cloudLabelPrefix}image_name`] = scalarLabel(image.name);
    labels[`${cloudLabelPrefix}image_description`] = scalarLabel(image.description);
    labels[`${cloudLabelPrefix}image_os_version`] = scalarLabel(image.os_version);
    labels[`${cloudLabelPrefix}image_os_flavor`] = scalarLabel(image.os_flavor);
  }

  const privateNetworks = Array.isArray(server.private_net) ? server.private_net : [];
  for (const rawPrivateNetwork of privateNetworks) {
    if (typeof rawPrivateNetwork !== 'object' || rawPrivateNetwork === null || Array.isArray(rawPrivateNetwork)) {continue;}
    const privateNetwork = rawPrivateNetwork as JsonRecord;
    const network = recordOrEmpty(privateNetwork.network);
    const networkName = networksById.get(scalarLabel(network.id));
    const privateIp = stringValue(privateNetwork.ip);
    if (networkName !== undefined && privateIp !== undefined) {
      labels[`${cloudLabelPrefix}private_ipv4_${labelName(networkName)}`] = privateIp;
    }
  }

  for (const [key, rawValue] of Object.entries(recordOrEmpty(server.labels))) {
    const sanitized = labelName(key);
    labels[`${cloudLabelPrefix}labelpresent_${sanitized}`] = 'true';
    labels[`${cloudLabelPrefix}label_${sanitized}`] = scalarLabel(rawValue);
  }

  if (ipv4 === '') {
    return Object.freeze({
      targets: Object.freeze(['']),
      labels: Object.freeze(labels),
    });
  }
  return targetGroup(hostPort(ipv4, port), labels);
}

function robotServerTarget(value: unknown, index: number, port: number): FileTargetGroup | undefined {
  const entry = asRecord(value, `Hetzner Robot servers[${index}]`);
  const server = asRecord(entry.server, `Hetzner Robot servers[${index}].server`);
  const ipv4 = stringValue(server.server_ip) ?? '';
  if (ipv4.length === 0) {return undefined;}
  const datacenter = (stringValue(server.dc) ?? '').toLowerCase();
  const labels: Record<string, string> = {
    [`${commonLabelPrefix}role`]: 'robot',
    [`${commonLabelPrefix}server_id`]: scalarLabel(server.server_number),
    [`${commonLabelPrefix}server_name`]: scalarLabel(server.server_name),
    [`${commonLabelPrefix}server_status`]: scalarLabel(server.status),
    [`${commonLabelPrefix}datacenter`]: datacenter,
    [`${commonLabelPrefix}public_ipv4`]: ipv4,
    [`${robotLabelPrefix}datacenter`]: datacenter,
    [`${robotLabelPrefix}product`]: scalarLabel(server.product),
    [`${robotLabelPrefix}cancelled`]: String(server.cancelled === true),
  };
  const subnets = Array.isArray(server.subnet) ? server.subnet : [];
  for (const rawSubnet of subnets) {
    if (typeof rawSubnet !== 'object' || rawSubnet === null || Array.isArray(rawSubnet)) {continue;}
    const subnet = rawSubnet as JsonRecord;
    const ip = stringValue(subnet.ip);
    if (ip !== undefined && isIP(ip) === 6) {
      labels[`${commonLabelPrefix}public_ipv6_network`] = `${ip}/${scalarLabel(subnet.mask)}`;
      break;
    }
  }
  return targetGroup(hostPort(ipv4, port), labels);
}

export class HetznerDiscovery {
  private readonly client: HttpClient;

  constructor(private readonly config: HetznerSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    if (this.config.role === 'robot') {return this.readRobotServers(signal);}
    const [servers, networks] = await Promise.all([
      this.listCloudResources('servers', signal),
      this.listCloudResources('networks', signal),
    ]);
    const networksById = new Map(networks.map((network) => [scalarLabel(network.id), scalarLabel(network.name)]));
    return Object.freeze(servers.flatMap((server) => {
      const group = cloudServerTarget(server, networksById, this.config.port);
      return group === undefined ? [] : [group];
    }));
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async readRobotServers(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const payload = await this.requestJson(new URL('server', robotApiBase), signal);
    if (!Array.isArray(payload)) {throw new TypeError('Hetzner Robot servers response must be an array');}
    return Object.freeze(payload.flatMap((server, index) => {
      const group = robotServerTarget(server, index, this.config.port);
      return group === undefined ? [] : [group];
    }));
  }

  private async listCloudResources(resource: 'servers' | 'networks', signal: AbortSignal): Promise<JsonRecord[]> {
    let page = 1;
    const items: JsonRecord[] = [];
    while (true) {
      const url = new URL(resource, cloudApiBase);
      url.searchParams.set('page', String(page));
      url.searchParams.set('per_page', String(cloudPageSize));
      if (resource === 'servers' && this.config.labelSelector) {
        url.searchParams.set('label_selector', this.config.labelSelector);
      }
      const payload = asRecord(await this.requestJson(url, signal), `Hetzner Cloud ${resource} response`);
      const pageItems = payload[resource];
      if (!Array.isArray(pageItems)) {throw new TypeError(`Hetzner Cloud ${resource} response must include a ${resource} array`);}
      items.push(...pageItems.map((item, index) => asRecord(item, `Hetzner Cloud ${resource}[${index}]`)));
      const pagination = recordOrEmpty(recordOrEmpty(payload.meta).pagination);
      const nextPage = pagination.next_page;
      if (nextPage === undefined || nextPage === null || nextPage === 0 || nextPage === '') {return items;}
      const parsedNextPage = typeof nextPage === 'number' ? nextPage : Number(nextPage);
      if (!Number.isSafeInteger(parsedNextPage) || parsedNextPage <= page) {
        throw new TypeError(`Hetzner Cloud ${resource} response contains an invalid next_page value`);
      }
      page = parsedNextPage;
    }
  }

  private async requestJson(url: URL, signal: AbortSignal): Promise<unknown> {
    for (let attempt = 0; attempt <= maximumRetries; attempt += 1) {
      let response: Response;
      try {
        const cloudToken = this.config.role === 'hcloud' ? process.env.HCLOUD_TOKEN : undefined;
        response = await this.client.request(url, {
          headers: {
            accept: 'application/json',
            'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
            ...(cloudToken ? { authorization: `Bearer ${cloudToken}` } : {}),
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
        const provider = this.config.role === 'hcloud' ? 'Hetzner Cloud' : 'Hetzner Robot';
        throw new Error(`${provider} API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      }
      try {
        return await response.json();
      } catch (error) {
        throw new TypeError(`Hetzner API returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error('Hetzner API request retry limit was exceeded');
  }
}

export async function validateHetznerSdConfig(config: HetznerSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new HetznerDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
