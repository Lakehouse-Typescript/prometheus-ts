import type { NomadSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';

const requestTimeoutMs = 30_000;
const maximumRetries = 3;
const maximumRetryDelayMs = 30_000;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const labelPrefix = '__meta_nomad_';

type JsonRecord = Record<string, unknown>;

class NomadApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'NomadApiError';
  }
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

export class NomadDiscovery {
  private readonly client: HttpClient;
  private readonly apiBase: URL;

  constructor(private readonly config: NomadSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
    this.apiBase = new URL(config.server.endsWith('/') ? config.server : config.server + '/');
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const stubs = await this.listServices(signal);
    const targetGroups: FileTargetGroup[] = [];
    for (const stubValue of stubs) {
      const stub = recordOrEmpty(stubValue);
      const services = field(stub, 'Services', 'services');
      if (!Array.isArray(services)) {continue;}
      for (const serviceValue of services) {
        const service = recordOrEmpty(serviceValue);
        const serviceName = scalarLabel(field(service, 'ServiceName', 'serviceName'));
        if (serviceName.length === 0) {continue;}
        const registrations = await this.readService(serviceName, signal);
        for (const registrationValue of registrations) {
          const registration = recordOrEmpty(registrationValue);
          const address = scalarLabel(field(registration, 'Address', 'address'));
          const datacenter = scalarLabel(field(registration, 'Datacenter', 'datacenter'));
          const nodeId = scalarLabel(field(registration, 'NodeID', 'nodeId'));
          const namespace = scalarLabel(field(registration, 'Namespace', 'namespace'));
          const id = scalarLabel(field(registration, 'ID', 'id'));
          const port = Number(field(registration, 'Port', 'port'));
          const serviceAddress = address;
          const serviceId = id;
          const resolvedServiceName = scalarLabel(field(registration, 'ServiceName', 'serviceName')) || serviceName;
          const labels: Record<string, string> = {
            [labelPrefix + 'address']: address,
            [labelPrefix + 'dc']: datacenter,
            [labelPrefix + 'node_id']: nodeId,
            [labelPrefix + 'namespace']: namespace,
            [labelPrefix + 'service_address']: serviceAddress,
            [labelPrefix + 'service_id']: serviceId,
            [labelPrefix + 'service_port']: String(Number.isFinite(port) ? Math.trunc(port) : 0),
            [labelPrefix + 'service']: resolvedServiceName,
          };
          const tags = separatedList(stringList(field(registration, 'Tags', 'tags')), this.config.tagSeparator);
          if (tags !== undefined) {labels[labelPrefix + 'tags'] = tags;}
          const targetAddress = hostPort(address, Number.isFinite(port) ? Math.trunc(port) : 0);
          labels.__address__ = targetAddress;
          targetGroups.push(Object.freeze({
            targets: Object.freeze([targetAddress]),
            labels: Object.freeze(labels),
          }));
        }
      }
    }
    return Object.freeze(targetGroups);
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async listServices(signal: AbortSignal): Promise<unknown[]> {
    const url = this.endpoint('v1/services');
    this.applyQueryOptions(url);
    const payload = await this.requestJson(url, signal);
    if (!Array.isArray(payload)) {throw new TypeError('Nomad services response must be an array');}
    return payload;
  }

  private async readService(serviceName: string, signal: AbortSignal): Promise<unknown[]> {
    const url = this.endpoint('v1/service/' + encodeURIComponent(serviceName));
    this.applyQueryOptions(url);
    const payload = await this.requestJson(url, signal);
    if (!Array.isArray(payload)) {throw new TypeError('Nomad service registration response must be an array');}
    return payload;
  }

  private applyQueryOptions(url: URL): void {
    url.searchParams.set('namespace', this.config.namespace);
    url.searchParams.set('region', this.config.region);
    if (this.config.allowStale) {url.searchParams.set('stale', 'true');}
  }

  private endpoint(path: string): URL {
    return new URL(path, this.apiBase);
  }

  private async requestJson(url: URL, signal: AbortSignal): Promise<unknown> {
    for (let attempt = 0; attempt <= maximumRetries; attempt += 1) {
      let response: Response;
      try {
        const nomadToken = process.env.NOMAD_TOKEN?.trim();
        response = await this.client.request(url, {
          headers: {
            accept: 'application/json',
            'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
            ...(nomadToken ? { 'x-nomad-token': nomadToken } : {}),
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        }, {
          preserveRequestHeaders: process.env.NOMAD_TOKEN ? ['x-nomad-token'] : [],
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
        throw new NomadApiError(response.status, 'Nomad API returned HTTP ' + response.status + (detail ? ': ' + detail : ''));
      }

      try {
        return await response.json();
      } catch (error) {
        throw new TypeError('Nomad API returned invalid JSON: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    throw new Error('Nomad API request retry limit was exceeded');
  }
}

export async function validateNomadSdConfig(config: NomadSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new NomadDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
