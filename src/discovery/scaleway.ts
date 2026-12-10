import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ScalewaySdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';

const requestTimeoutMs = 30_000;
const pageSize = 100;
const maximumPages = 10_000;
const maximumRetries = 3;
const maximumRetryDelayMs = 30_000;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const labelPrefix = '__meta_scaleway_';
const listSeparator = ',';

type JsonRecord = Record<string, unknown>;
type QueryValue = string | readonly string[];

class ScalewayApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ScalewayApiError';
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

function scalarLabel(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(scalarLabel).filter((item) => item.length > 0) : [];
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return formattedHost + ':' + port;
}

function separatedList(values: readonly string[]): string | undefined {
  return values.length === 0
    ? undefined
    : listSeparator + values.join(listSeparator) + listSeparator;
}

function regionForZone(zone: string): string {
  return zone.replace(/-[0-9]+$/, '');
}

function isIPv6Family(value: unknown): boolean {
  const family = scalarLabel(value).toLowerCase();
  return family === 'inet6' || family === 'ipv6' || family === '6';
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({
    targets: Object.freeze([address]),
    labels: Object.freeze(labels),
  });
}

function addPublicIpAddressLabels(server: JsonRecord, labels: Record<string, string>, prefix: string): void {
  const publicIps = Array.isArray(server.public_ips) ? server.public_ips : [];
  const publicIPv4Addresses: string[] = [];
  const publicIPv6Addresses: string[] = [];
  for (const value of publicIps) {
    const ip = recordOrEmpty(value);
    const address = scalarLabel(ip.address);
    if (address.length === 0) {continue;}
    (isIPv6Family(ip.family) ? publicIPv6Addresses : publicIPv4Addresses).push(address);
  }
  const publicIPv4List = separatedList(publicIPv4Addresses);
  if (publicIPv4List !== undefined) {labels[prefix + 'public_ipv4_addresses'] = publicIPv4List;}
  const publicIPv6List = separatedList(publicIPv6Addresses);
  if (publicIPv6List !== undefined) {labels[prefix + 'public_ipv6_addresses'] = publicIPv6List;}
}

function instanceTarget(
  value: unknown,
  index: number,
  port: number,
  privateIpByNicId: ReadonlyMap<string, string>,
): FileTargetGroup | undefined {
  const server = asRecord(value, 'Scaleway instances[' + index + ']');
  const prefix = labelPrefix + 'instance_';
  const image = recordOrEmpty(server.image);
  const location = recordOrEmpty(server.location);
  const securityGroup = recordOrEmpty(server.security_group);
  const zone = scalarLabel(server.zone);
  const labels: Record<string, string> = {
    [prefix + 'boot_type']: scalarLabel(server.boot_type),
    [prefix + 'hostname']: scalarLabel(server.hostname),
    [prefix + 'id']: scalarLabel(server.id),
    [prefix + 'name']: scalarLabel(server.name),
    [prefix + 'organization_id']: scalarLabel(server.organization),
    [prefix + 'project_id']: scalarLabel(server.project),
    [prefix + 'status']: scalarLabel(server.state),
    [prefix + 'type']: scalarLabel(server.commercial_type),
    [prefix + 'zone']: zone,
  };

  if (image.arch !== undefined) {labels[prefix + 'image_arch'] = scalarLabel(image.arch);}
  if (image.id !== undefined) {labels[prefix + 'image_id'] = scalarLabel(image.id);}
  if (image.name !== undefined) {labels[prefix + 'image_name'] = scalarLabel(image.name);}
  if (location.cluster_id !== undefined) {labels[prefix + 'location_cluster_id'] = scalarLabel(location.cluster_id);}
  if (location.hypervisor_id !== undefined) {labels[prefix + 'location_hypervisor_id'] = scalarLabel(location.hypervisor_id);}
  if (location.node_id !== undefined) {labels[prefix + 'location_node_id'] = scalarLabel(location.node_id);}
  if (securityGroup.id !== undefined) {labels[prefix + 'security_group_id'] = scalarLabel(securityGroup.id);}
  if (securityGroup.name !== undefined) {labels[prefix + 'security_group_name'] = scalarLabel(securityGroup.name);}
  if (zone.length > 0) {labels[prefix + 'region'] = regionForZone(zone);}

  const tags = separatedList(stringList(server.tags));
  if (tags !== undefined) {labels[prefix + 'tags'] = tags;}

  addPublicIpAddressLabels(server, labels, prefix);

  let targetAddress = '';
  const ipv6 = recordOrEmpty(server.ipv6);
  const ipv6Address = scalarLabel(ipv6.address);
  if (ipv6Address.length > 0) {
    labels[prefix + 'public_ipv6'] = ipv6Address;
    targetAddress = ipv6Address;
  }

  const publicIp = recordOrEmpty(server.public_ip);
  const publicIpAddress = scalarLabel(publicIp.address);
  if (publicIpAddress.length > 0) {
    if (!isIPv6Family(publicIp.family)) {labels[prefix + 'public_ipv4'] = publicIpAddress;}
    targetAddress = publicIpAddress;
  }

  let privateIPv4 = scalarLabel(server.private_ip);
  if (privateIPv4.length > 0) {
    labels[prefix + 'private_ipv4'] = privateIPv4;
    targetAddress = privateIPv4;
  }

  if (targetAddress.length === 0) {
    const privateNics = Array.isArray(server.private_nics) ? server.private_nics : [];
    for (const value of privateNics) {
      const nicId = scalarLabel(recordOrEmpty(value).id);
      const address = privateIpByNicId.get(nicId);
      if (address === undefined || address.length === 0) {continue;}
      privateIPv4 = address;
      labels[prefix + 'private_ipv4'] = address;
      targetAddress = address;
      break;
    }
  }

  if (targetAddress.length === 0) {return undefined;}
  return targetGroup(hostPort(targetAddress, port), labels);
}

function baremetalTarget(value: unknown, index: number, port: number): FileTargetGroup | undefined {
  const server = asRecord(value, 'Scaleway baremetal servers[' + index + ']');
  const prefix = labelPrefix + 'baremetal_';
  const labels: Record<string, string> = {
    [prefix + 'id']: scalarLabel(server.id),
    [prefix + 'name']: scalarLabel(server.name),
    [prefix + 'project_id']: scalarLabel(server.project_id),
    [prefix + 'status']: scalarLabel(server.status),
    [prefix + 'zone']: scalarLabel(server.zone),
  };
  const type = scalarLabel(server.type);
  if (type.length > 0) {labels[prefix + 'type'] = type;}
  const install = recordOrEmpty(server.install);
  const os = recordOrEmpty(server.os);
  if (install.os_id !== undefined && Object.keys(os).length > 0) {
    labels[prefix + 'os_name'] = scalarLabel(os.name);
    labels[prefix + 'os_version'] = scalarLabel(os.version);
  }

  const tags = separatedList(stringList(server.tags));
  if (tags !== undefined) {labels[prefix + 'tags'] = tags;}

  let targetAddress = '';
  const ips = Array.isArray(server.ips) ? server.ips : [];
  for (const value of ips) {
    const ip = recordOrEmpty(value);
    const address = scalarLabel(ip.address);
    if (address.length === 0) {continue;}
    const version = scalarLabel(ip.version).toLowerCase();
    if (version === 'ipv4' || version === 'inet' || version === '4') {
      if (labels[prefix + 'public_ipv4'] === undefined) {
        labels[prefix + 'public_ipv4'] = address;
        targetAddress = address;
      }
    } else if (version === 'ipv6' || version === 'inet6' || version === '6') {
      if (labels[prefix + 'public_ipv6'] === undefined) {
        labels[prefix + 'public_ipv6'] = address;
        if (targetAddress.length === 0) {targetAddress = address;}
      }
    }
  }

  return targetAddress.length === 0 ? undefined : targetGroup(hostPort(targetAddress, port), labels);
}

export class ScalewayDiscovery {
  private readonly client: HttpClient;
  private readonly apiBase: URL;

  constructor(private readonly config: ScalewaySdConfig, private readonly baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
    const apiUrl = config.apiUrl.endsWith('/') ? config.apiUrl : config.apiUrl + '/';
    this.apiBase = new URL(apiUrl);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    if (this.config.role === 'instance') {return this.readInstances(signal);}
    return this.readBaremetal(signal);
  }

  async validate(): Promise<void> {
    await this.client.validate();
    await this.readSecretKey();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async readInstances(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const query: Record<string, QueryValue> = {
      project: this.config.projectId,
    };
    if (this.config.nameFilter.length > 0) {query.name = this.config.nameFilter;}
    if (this.config.tagsFilter.length > 0) {query.tags = this.config.tagsFilter.join(',');}
    const zone = encodeURIComponent(this.config.zone);
    const servers = await this.listPaginated(
      'instance/v1/zones/' + zone + '/servers',
      'Scaleway instances',
      'servers',
      query,
      'per_page',
      signal,
    );
    const privateIpByNicId = await this.privateNicIps(servers, signal);
    return Object.freeze(servers.flatMap((server, index) => {
      const group = instanceTarget(server, index, this.config.port, privateIpByNicId);
      return group === undefined ? [] : [group];
    }));
  }

  private async readBaremetal(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const zone = encodeURIComponent(this.config.zone);
    const query: Record<string, QueryValue> = {
      project_id: this.config.projectId,
    };
    if (this.config.nameFilter.length > 0) {query.name = this.config.nameFilter;}
    if (this.config.tagsFilter.length > 0) {query.tags = this.config.tagsFilter;}
    const [servers, offers, operatingSystems] = await Promise.all([
      this.listPaginated(
        'baremetal/v1/zones/' + zone + '/servers',
        'Scaleway baremetal servers',
        'servers',
        query,
        'page_size',
        signal,
      ),
      this.listPaginated(
        'baremetal/v1/zones/' + zone + '/offers',
        'Scaleway baremetal offers',
        'offers',
        {},
        'page_size',
        signal,
      ),
      this.listPaginated(
        'baremetal/v1/zones/' + zone + '/os',
        'Scaleway baremetal operating systems',
        'os',
        {},
        'page_size',
        signal,
      ),
    ]);
    const offersById = new Map<string, string>();
    for (const value of offers) {
      const offer = asRecord(value, 'Scaleway baremetal offer');
      offersById.set(scalarLabel(offer.id), scalarLabel(offer.name));
    }
    const operatingSystemsById = new Map<string, JsonRecord>();
    for (const value of operatingSystems) {
      const os = asRecord(value, 'Scaleway baremetal operating system');
      operatingSystemsById.set(scalarLabel(os.id), os);
    }

    const groups: FileTargetGroup[] = [];
    for (const [index, value] of servers.entries()) {
      const server = asRecord(value, 'Scaleway baremetal servers[' + index + ']');
      const group = baremetalTarget({
        ...server,
        type: offersById.get(scalarLabel(server.offer_id)) ?? '',
        os: operatingSystemsById.get(scalarLabel(recordOrEmpty(server.install).os_id)) ?? {},
      }, index, this.config.port);
      if (group !== undefined) {groups.push(group);}
    }
    return Object.freeze(groups);
  }

  private async privateNicIps(servers: readonly unknown[], signal: AbortSignal): Promise<Map<string, string>> {
    const nicIds = new Set<string>();
    for (const value of servers) {
      const server = recordOrEmpty(value);
      if (server.private_ip || server.public_ip || server.ipv6) {continue;}
      const privateNics = Array.isArray(server.private_nics) ? server.private_nics : [];
      for (const nic of privateNics) {
        const id = scalarLabel(recordOrEmpty(nic).id);
        if (id.length > 0) {nicIds.add(id);}
      }
    }
    if (nicIds.size === 0) {return new Map();}

    const region = regionForZone(this.config.zone);
    const ips = await this.listPaginated(
      'ipam/v1/regions/' + encodeURIComponent(region) + '/ips',
      'Scaleway private NIC IPs',
      'ips',
      {
        project_id: this.config.projectId,
        resource_ids: [...nicIds],
        resource_types: ['instance_private_nic'],
      },
      'page_size',
      signal,
    );
    const privateIpByNicId = new Map<string, string>();
    for (const value of ips) {
      const ip = asRecord(value, 'Scaleway IPAM address');
      if (ip.is_ipv6 === true) {continue;}
      const resourceId = scalarLabel(recordOrEmpty(ip.resource).id);
      const addressValue = ip.address;
      const address = typeof addressValue === 'string'
        ? addressValue
        : scalarLabel(recordOrEmpty(addressValue).ip);
      if (resourceId.length > 0 && address.length > 0) {privateIpByNicId.set(resourceId, address);}
    }
    return privateIpByNicId;
  }

  private async listPaginated(
    path: string,
    context: string,
    collectionKey: string,
    query: Readonly<Record<string, QueryValue>>,
    pageSizeParameter: 'per_page' | 'page_size',
    signal: AbortSignal,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    let page = 1;
    let expectedCount: number | undefined;
    while (page <= maximumPages) {
      const url = this.endpoint(path);
      for (const [name, value] of Object.entries(query)) {
        if (typeof value === 'string') {
          url.searchParams.set(name, value);
        } else {
          for (const item of value) {url.searchParams.append(name, item);}
        }
      }
      url.searchParams.set('page', String(page));
      url.searchParams.set(pageSizeParameter, String(pageSize));
      const payload = asRecord(await this.requestJson(url, signal), context + ' response');
      const pageItems = payload[collectionKey];
      if (!Array.isArray(pageItems)) {throw new TypeError(context + ' response must include a ' + collectionKey + ' array');}
      items.push(...pageItems);
      if (typeof payload.total_count === 'number' && Number.isInteger(payload.total_count) && payload.total_count >= 0) {
        expectedCount = payload.total_count;
      }
      if (pageItems.length === 0) {break;}
      if (expectedCount !== undefined && items.length >= expectedCount) {break;}
      if (expectedCount === undefined && pageItems.length < pageSize) {break;}
      page += 1;
    }
    if (page > maximumPages) {throw new RangeError(context + ' pagination exceeded the configured page limit');}
    return items;
  }

  private endpoint(path: string): URL {
    return new URL(path.replace(/^\/+/, ''), this.apiBase);
  }

  private async readSecretKey(): Promise<string> {
    const secret = this.config.secretKeyFile === undefined
      ? this.config.secretKey ?? ''
      : await readFile(resolve(this.baseDirectory, this.config.secretKeyFile), 'utf8');
    const token = secret.trim();
    if (token.length === 0) {throw new TypeError('Scaleway secret key must not be empty');}
    return token;
  }

  private async requestJson(url: URL, signal: AbortSignal): Promise<unknown> {
    for (let attempt = 0; attempt <= maximumRetries; attempt += 1) {
      let response: Response;
      const secretKey = await this.readSecretKey();
      try {
        response = await this.client.request(url, {
          headers: {
            accept: 'application/json',
            'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
            'x-auth-token': secretKey,
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        }, {
          preserveRequestHeaders: ['x-auth-token'],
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
        throw new ScalewayApiError(
          response.status,
          'Scaleway API returned HTTP ' + response.status + (detail ? ': ' + detail : ''),
        );
      }

      try {
        return await response.json();
      } catch (error) {
        throw new TypeError('Scaleway API returned invalid JSON: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    throw new Error('Scaleway API request retry limit was exceeded');
  }
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Scaleway discovery was aborted'));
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
      reject(signal.reason ?? new Error('Scaleway discovery was aborted'));
    }
    signal.addEventListener('abort', abort, { once: true });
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

export async function validateScalewaySdConfig(config: ScalewaySdConfig, baseDirectory: string): Promise<void> {
  const discovery = new ScalewayDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
