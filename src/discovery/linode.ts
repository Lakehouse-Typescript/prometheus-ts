import type { LinodeSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';

const apiBase = new URL('https://api.linode.com/v4/');
const requestTimeoutMs = 30_000;
const pageSize = 500;
const eventPageSize = 25;
const maximumPages = 10_000;
const maximumRetries = 3;
const maximumRetryDelayMs = 30_000;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const labelPrefix = '__meta_linode_';

type JsonRecord = Record<string, unknown>;

class LinodeApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'LinodeApiError';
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

function numberValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {return value;}
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {return parsed;}
  }
  return 0;
}

function nonNullString(value: unknown): string {
  const text = scalarLabel(value);
  return text === 'null' ? '' : text;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(scalarLabel).filter((item) => item.length > 0) : [];
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return formattedHost + ':' + port;
}

function separatedList(values: readonly string[], separator: string): string | undefined {
  return values.length === 0 ? undefined : separator + values.join(separator) + separator;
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
    if (Number.isFinite(seconds) && seconds >= 0) {return Math.min(seconds * 1_000, maximumRetryDelayMs);}
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) {return Math.max(0, Math.min(date - Date.now(), maximumRetryDelayMs));}
  }
  return Math.min(250 * (2 ** retryIndex), 4_000);
}

function formatBytes(value: unknown, multiplier: number): string {
  return String(Math.trunc(numberValue(value) * multiplier));
}

function instanceTarget(
  value: unknown,
  index: number,
  port: number,
  tagSeparator: string,
  ipsByAddress: ReadonlyMap<string, JsonRecord>,
  ipv6RangesByRouteTarget: ReadonlyMap<string, readonly JsonRecord[]>,
): FileTargetGroup | undefined {
  const instance = asRecord(value, 'Linode instances[' + index + ']');
  const instanceIpv4 = Array.isArray(instance.ipv4) ? instance.ipv4.map(scalarLabel) : [];
  if (instanceIpv4.length === 0) {return undefined;}

  let privateIPv4 = '';
  let publicIPv4 = '';
  let publicIPv6 = '';
  let privateIPv4RDNS = '';
  let publicIPv4RDNS = '';
  let publicIPv6RDNS = '';
  const extraIPs: string[] = [];

  for (const address of instanceIpv4) {
    const detailedIp = ipsByAddress.get(address);
    if (detailedIp === undefined) {continue;}
    const detailedAddress = scalarLabel(detailedIp.address);
    if (detailedIp.public === true && publicIPv4.length === 0) {
      publicIPv4 = detailedAddress;
      publicIPv4RDNS = nonNullString(detailedIp.rdns);
    } else if (detailedIp.public === false && privateIPv4.length === 0) {
      privateIPv4 = detailedAddress;
      privateIPv4RDNS = nonNullString(detailedIp.rdns);
    } else {
      extraIPs.push(detailedAddress);
    }
  }

  const ipv6Address = scalarLabel(instance.ipv6).split('/')[0]!;
  const ipv6Ranges: string[] = [];
  if (ipv6Address.length > 0) {
    const detailedIp = ipsByAddress.get(ipv6Address);
    if (detailedIp !== undefined) {
      publicIPv6 = scalarLabel(detailedIp.address);
      publicIPv6RDNS = nonNullString(detailedIp.rdns);
    }
    for (const range of ipv6RangesByRouteTarget.get(ipv6Address) ?? []) {
      ipv6Ranges.push(scalarLabel(range.range) + '/' + scalarLabel(range.prefix));
    }
  }

  const specs = recordOrEmpty(instance.specs);
  const backups = recordOrEmpty(instance.backups);
  const labels: Record<string, string> = {
    [labelPrefix + 'instance_id']: scalarLabel(instance.id),
    [labelPrefix + 'instance_label']: scalarLabel(instance.label),
    [labelPrefix + 'image']: scalarLabel(instance.image),
    [labelPrefix + 'private_ipv4']: privateIPv4,
    [labelPrefix + 'public_ipv4']: publicIPv4,
    [labelPrefix + 'public_ipv6']: publicIPv6,
    [labelPrefix + 'private_ipv4_rdns']: privateIPv4RDNS,
    [labelPrefix + 'public_ipv4_rdns']: publicIPv4RDNS,
    [labelPrefix + 'public_ipv6_rdns']: publicIPv6RDNS,
    [labelPrefix + 'region']: scalarLabel(instance.region),
    [labelPrefix + 'type']: scalarLabel(instance.type),
    [labelPrefix + 'status']: scalarLabel(instance.status),
    [labelPrefix + 'group']: scalarLabel(instance.group),
    [labelPrefix + 'gpus']: String(Math.trunc(numberValue(specs.gpus))),
    [labelPrefix + 'hypervisor']: scalarLabel(instance.hypervisor),
    [labelPrefix + 'backups']: backups.enabled === true ? 'enabled' : 'disabled',
    [labelPrefix + 'specs_disk_bytes']: formatBytes(specs.disk, 1_048_576),
    [labelPrefix + 'specs_memory_bytes']: formatBytes(specs.memory, 1_048_576),
    [labelPrefix + 'specs_vcpus']: String(Math.trunc(numberValue(specs.vcpus))),
    [labelPrefix + 'specs_transfer_bytes']: formatBytes(specs.transfer, 1_073_741_824),
  };

  const tags = separatedList(stringList(instance.tags), tagSeparator);
  if (tags !== undefined) {labels[labelPrefix + 'tags'] = tags;}
  const extraIpLabel = separatedList(extraIPs, tagSeparator);
  if (extraIpLabel !== undefined) {labels[labelPrefix + 'extra_ips'] = extraIpLabel;}
  const ipv6RangeLabel = separatedList(ipv6Ranges, tagSeparator);
  if (ipv6RangeLabel !== undefined) {labels[labelPrefix + 'ipv6_ranges'] = ipv6RangeLabel;}

  const address = hostPort(publicIPv4, port);
  labels.__address__ = address;
  return Object.freeze({
    targets: Object.freeze([address]),
    labels: Object.freeze(labels),
  });
}

export class LinodeDiscovery {
  private readonly client: HttpClient;
  private lastResults: readonly FileTargetGroup[] | undefined;
  private lastRefreshTimestamp = new Date();
  private pollCount = 0;
  private eventPollingEnabled = true;

  constructor(private readonly config: LinodeSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const refreshTimestamp = new Date();
    let needsRefresh = true;

    if (this.lastResults !== undefined && this.eventPollingEnabled) {
      try {
        const events = await this.listEvents(signal);
        this.pollCount += 1;
        if (events.length === 0 && this.pollCount < 10) {needsRefresh = false;}
      } catch (error) {
        if (!(error instanceof LinodeApiError) || error.status !== 401) {throw error;}
        this.eventPollingEnabled = false;
      }
    }

    if (needsRefresh) {
      this.lastResults = await this.refreshData(signal);
      this.pollCount = 0;
    }
    this.lastRefreshTimestamp = refreshTimestamp;
    return this.lastResults!;
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async refreshData(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const [instances, detailedIps, ipv6Ranges] = await Promise.all([
      this.listCollection('linode/instances', 'Linode instances', signal),
      this.listCollection('networking/ips', 'Linode IP addresses', signal),
      this.listCollection('networking/ipv6/ranges', 'Linode IPv6 ranges', signal),
    ]);
    const ipsByAddress = new Map<string, JsonRecord>();
    for (const value of detailedIps) {
      const ip = asRecord(value, 'Linode IP addresses item');
      const address = scalarLabel(ip.address);
      if (address.length > 0) {ipsByAddress.set(address, ip);}
    }
    const ipv6RangesByRouteTarget = new Map<string, JsonRecord[]>();
    for (const value of ipv6Ranges) {
      const range = asRecord(value, 'Linode IPv6 ranges item');
      const routeTarget = scalarLabel(range.route_target);
      if (routeTarget.length === 0) {continue;}
      const matchingRanges = ipv6RangesByRouteTarget.get(routeTarget) ?? [];
      matchingRanges.push(range);
      ipv6RangesByRouteTarget.set(routeTarget, matchingRanges);
    }
    return Object.freeze(instances.flatMap((instance, index) => {
      const group = instanceTarget(
        instance,
        index,
        this.config.port,
        this.config.tagSeparator,
        ipsByAddress,
        ipv6RangesByRouteTarget,
      );
      return group === undefined ? [] : [group];
    }));
  }

  private async listCollection(path: string, context: string, signal: AbortSignal): Promise<unknown[]> {
    const items: unknown[] = [];
    let page = 1;
    let pages = 1;
    while (page <= pages) {
      if (page > maximumPages) {throw new RangeError(context + ' pagination exceeded the configured page limit');}
      const url = new URL(path, apiBase);
      url.searchParams.set('page', String(page));
      url.searchParams.set('page_size', String(pageSize));
      const payload = asRecord(await this.requestJson(url, signal, this.regionFilterHeaders()), context + ' response');
      if (!Array.isArray(payload.data)) {throw new TypeError(context + ' response must include a data array');}
      items.push(...payload.data);
      if (typeof payload.pages === 'number' && Number.isInteger(payload.pages) && payload.pages >= 0) {
        pages = payload.pages;
      } else {
        pages = payload.data.length === pageSize ? page + 1 : page;
      }
      page += 1;
    }
    return items;
  }

  private regionFilterHeaders(): Record<string, string> {
    return this.config.region.length === 0
      ? {}
      : { 'x-filter': JSON.stringify({ region: this.config.region }) };
  }

  private async listEvents(signal: AbortSignal): Promise<unknown[]> {
    const url = new URL('account/events', apiBase);
    url.searchParams.set('page', '1');
    url.searchParams.set('page_size', String(eventPageSize));
    const filter = JSON.stringify({
      created: {
        '+gte': this.lastRefreshTimestamp.toISOString().slice(0, 19),
      },
    });
    const payload = asRecord(await this.requestJson(url, signal, { 'x-filter': filter }), 'Linode events response');
    if (!Array.isArray(payload.data)) {throw new TypeError('Linode events response must include a data array');}
    return payload.data;
  }

  private async requestJson(url: URL, signal: AbortSignal, headers: Record<string, string> = {}): Promise<unknown> {
    for (let attempt = 0; attempt <= maximumRetries; attempt += 1) {
      let response: Response;
      try {
        const apiToken = process.env.LINODE_TOKEN;
        response = await this.client.request(url, {
          headers: {
            accept: 'application/json',
            'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
            ...(apiToken ? { authorization: 'Bearer ' + apiToken } : {}),
            ...headers,
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        }, {
          preserveRequestHeaders: Object.keys(headers).map((header) => header.toLowerCase()),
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
        throw new LinodeApiError(response.status, 'Linode API returned HTTP ' + response.status + (detail ? ': ' + detail : ''));
      }

      try {
        return await response.json();
      } catch (error) {
        throw new TypeError('Linode API returned invalid JSON: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    throw new Error('Linode API request retry limit was exceeded');
  }
}

export async function validateLinodeSdConfig(config: LinodeSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new LinodeDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
