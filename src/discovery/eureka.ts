import type { EurekaSdConfig } from '../config/index.js';
import { XMLParser } from 'fast-xml-parser';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';
import type { Response } from 'undici';

const requestTimeoutMs = 30_000;
const maximumRetries = 3;
const maximumRetryDelayMs = 30_000;
const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const labelPrefix = '__meta_eureka_';
const instanceLabelPrefix = labelPrefix + 'app_instance_';
const xmlParser = new XMLParser({
  attributeNamePrefix: '@',
  ignoreAttributes: false,
  parseAttributeValue: false,
  parseTagValue: false,
  processEntities: false,
  textNodeName: '$',
  trimValues: true,
});

type JsonRecord = Record<string, unknown>;
type PortInfo = Readonly<{ port: number; enabled: boolean }>;

class EurekaApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'EurekaApiError';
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

function field(record: JsonRecord, camelName: string, pascalName: string): unknown {
  return record[camelName] ?? record[pascalName];
}

function scalarLabel(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function list(value: unknown): unknown[] {
  if (value === undefined || value === null) {return [];}
  return Array.isArray(value) ? value : [value];
}

function validXmlCodePoint(value: number): boolean {
  return value === 0x9 || value === 0xa || value === 0xd
    || (value >= 0x20 && value <= 0xd7ff)
    || (value >= 0xe000 && value <= 0xfffd)
    || (value >= 0x10000 && value <= 0x10ffff);
}

function decodeXmlText(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (entity, reference: string) => {
    if (reference === 'amp') {return '&';}
    if (reference === 'lt') {return '<';}
    if (reference === 'gt') {return '>';}
    if (reference === 'quot') {return '"';}
    if (reference === 'apos') {return "'";}
    const codePoint = reference.startsWith('#x') || reference.startsWith('#X')
      ? Number.parseInt(reference.slice(2), 16)
      : Number.parseInt(reference.slice(1), 10);
    if (!Number.isInteger(codePoint) || !validXmlCodePoint(codePoint)) {
      throw new TypeError('Eureka XML contains an invalid numeric character reference: ' + entity);
    }
    return String.fromCodePoint(codePoint);
  });
}

function decodeXmlValues(value: unknown): unknown {
  if (typeof value === 'string') {return decodeXmlText(value);}
  if (Array.isArray(value)) {return value.map(decodeXmlValues);}
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeXmlValues(item)]));
  }
  return value;
}

function parseXmlPayload(value: string): unknown {
  try {
    return decodeXmlValues(xmlParser.parse(value));
  } catch (error) {
    throw new TypeError('Eureka API returned invalid XML: ' + (error instanceof Error ? error.message : String(error)));
  }
}

function boolLabel(value: unknown): boolean {
  if (typeof value === 'boolean') {return value;}
  if (typeof value === 'number') {return value !== 0;}
  if (typeof value === 'string') {return value.toLowerCase() === 'true' || value === '1';}
  return false;
}

function portInfo(value: unknown): PortInfo | undefined {
  if (value === undefined || value === null) {return undefined;}
  const record = recordOrEmpty(value);
  const portValue = record.$ ?? record['#text'] ?? record.value ?? value;
  const port = Number(portValue);
  if (!Number.isFinite(port)) {return undefined;}
  return Object.freeze({
    port: Math.trunc(port),
    enabled: boolLabel(record['@enabled'] ?? record.enabled),
  });
}

function sanitizedLabelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/g, '_');
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return formattedHost + ':' + port;
}

function addMetadataLabels(labels: Record<string, string>, prefix: string, value: unknown): void {
  const metadata = recordOrEmpty(value);
  for (const [key, item] of Object.entries(metadata)) {
    const labelName = prefix + sanitizedLabelName(key);
    labels[labelName] = scalarLabel(item);
  }
}

function targetForInstance(application: JsonRecord, instanceValue: unknown): FileTargetGroup {
  const instance = recordOrEmpty(instanceValue);
  const instanceId = scalarLabel(field(instance, 'instanceId', 'InstanceId'));
  const hostName = scalarLabel(field(instance, 'hostName', 'HostName'));
  const port = portInfo(field(instance, 'port', 'Port'));
  const securePort = portInfo(field(instance, 'securePort', 'SecurePort'));
  const dataCenterInfo = recordOrEmpty(field(instance, 'dataCenterInfo', 'DataCenterInfo'));
  const labels: Record<string, string> = {
    instance: instanceId,
    [labelPrefix + 'app_name']: scalarLabel(field(application, 'name', 'Name')),
    [instanceLabelPrefix + 'hostname']: hostName,
    [instanceLabelPrefix + 'homepage_url']: scalarLabel(field(instance, 'homePageUrl', 'HomePageUrl')),
    [instanceLabelPrefix + 'statuspage_url']: scalarLabel(field(instance, 'statusPageUrl', 'StatusPageUrl')),
    [instanceLabelPrefix + 'healthcheck_url']: scalarLabel(field(instance, 'healthCheckUrl', 'HealthCheckUrl')),
    [instanceLabelPrefix + 'ip_addr']: scalarLabel(field(instance, 'ipAddr', 'IpAddr')),
    [instanceLabelPrefix + 'vip_address']: scalarLabel(field(instance, 'vipAddress', 'VipAddress')),
    [instanceLabelPrefix + 'secure_vip_address']: scalarLabel(field(instance, 'secureVipAddress', 'SecureVipAddress')),
    [instanceLabelPrefix + 'status']: scalarLabel(field(instance, 'status', 'Status')),
    [instanceLabelPrefix + 'country_id']: scalarLabel(field(instance, 'countryId', 'CountryId') ?? 0),
    [instanceLabelPrefix + 'id']: instanceId,
  };

  if (port !== undefined) {
    labels[instanceLabelPrefix + 'port'] = String(port.port);
    labels[instanceLabelPrefix + 'port_enabled'] = String(port.enabled);
  }
  if (securePort !== undefined) {
    labels[instanceLabelPrefix + 'secure_port'] = String(securePort.port);
    labels[instanceLabelPrefix + 'secure_port_enabled'] = String(securePort.enabled);
  }

  if (Object.keys(dataCenterInfo).length > 0) {
    labels[instanceLabelPrefix + 'datacenterinfo_name'] = scalarLabel(field(dataCenterInfo, 'name', 'Name'));
    addMetadataLabels(
      labels,
      instanceLabelPrefix + 'datacenterinfo_metadata_',
      field(dataCenterInfo, 'metadata', 'Metadata'),
    );
  }
  addMetadataLabels(labels, instanceLabelPrefix + 'metadata_', field(instance, 'metadata', 'Metadata'));

  const address = hostPort(hostName, port?.port ?? 80);
  labels.__address__ = address;
  return Object.freeze({
    targets: Object.freeze([address]),
    labels: Object.freeze(labels),
  });
}

function extractApplications(value: unknown): JsonRecord[] {
  const root = asRecord(value, 'Eureka applications response');
  const rawApplications = field(root, 'applications', 'Applications');
  if (rawApplications === undefined || rawApplications === null) {
    throw new TypeError('Eureka applications response must include applications');
  }
  const applications = recordOrEmpty(rawApplications);
  const applicationList = field(applications, 'application', 'Application');
  if (applicationList === undefined || applicationList === null) {return [];}
  return list(applicationList).map((application, index) => asRecord(application, 'Eureka application[' + index + ']'));
}

export class EurekaDiscovery {
  private readonly client: HttpClient;
  private readonly endpoint: URL;

  constructor(private readonly config: EurekaSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
    this.endpoint = new URL(config.server.replace(/\/+$/, '') + '/apps');
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const payload = await this.requestPayload(signal);
    const targetGroups: FileTargetGroup[] = [];
    for (const application of extractApplications(payload)) {
      const instances = field(application, 'instance', 'Instance');
      for (const instance of list(instances)) {targetGroups.push(targetForInstance(application, instance));}
    }
    return Object.freeze(targetGroups);
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async requestPayload(signal: AbortSignal): Promise<unknown> {
    for (let attempt = 0; attempt <= maximumRetries; attempt += 1) {
      let response: Response;
      try {
        response = await this.client.request(this.endpoint, {
          headers: {
            accept: 'application/json, application/xml;q=0.9',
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
        throw new EurekaApiError(
          response.status,
          'Eureka API returned HTTP ' + response.status + (detail ? ': ' + detail : ''),
        );
      }

      try {
        const payload = await response.text();
        const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (/\b(?:application|text)\/(?:[\w.-]+\+)?xml\b/.test(contentType)
          || (contentType.length === 0 && payload.trimStart().startsWith('<'))) {
          return parseXmlPayload(payload);
        }
        if (/\b(?:application|text)\/(?:[\w.-]+\+)?json\b/.test(contentType) || contentType.length === 0) {
          try {
            return JSON.parse(payload) as unknown;
          } catch (error) {
            throw new TypeError('Eureka API returned invalid JSON: ' + (error instanceof Error ? error.message : String(error)));
          }
        }
        throw new TypeError('Eureka API returned an unsupported content type: ' + contentType);
      } catch (error) {
        if (error instanceof TypeError) {throw error;}
        throw new TypeError('Unable to parse Eureka API response: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    throw new Error('Eureka API request retry limit was exceeded');
  }
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Eureka discovery was aborted'));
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
      reject(signal.reason ?? new Error('Eureka discovery was aborted'));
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

export async function validateEurekaSdConfig(config: EurekaSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new EurekaDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
