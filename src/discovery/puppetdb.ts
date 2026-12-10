import type { PuppetDbSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { FileTargetGroup } from './file.js';

const metaPrefix = '__meta_puppetdb_';
const parameterPrefix = metaPrefix + 'parameter_';
const requestTimeoutMs = 30_000;
const acceptedContentType = /^application\/json(?:;\s*charset=(?:"utf-8"|utf-8))?$/iu;

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function text(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function sanitizeLabel(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/g, '_');
}

function hostPort(host: string, port: number): string {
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

function parameterValue(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (!Array.isArray(value)) {return undefined;}
  const values = value.map(parameterValue).filter((item): item is string => item !== undefined);
  return values.length === 0 ? undefined : ',' + values.join(',') + ',';
}

function parameterLabels(parameters: unknown, prefix = ''): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [name, value] of Object.entries(record(parameters))) {
    const key = sanitizeLabel(name);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      Object.assign(labels, parameterLabels(value, prefix + sanitizeLabel(key + '_')));
      continue;
    }
    const rendered = parameterValue(value);
    if (rendered !== undefined && rendered.length > 0) {labels[prefix + key] = rendered;}
  }
  return labels;
}

function resourceTargetGroups(
  resources: readonly JsonRecord[],
  config: PuppetDbSdConfig,
): readonly FileTargetGroup[] {
  const groups: FileTargetGroup[] = [];
  for (const resource of resources) {
    const certname = text(resource.certname);
    const labels: Record<string, string> = {
      [metaPrefix + 'query']: config.query,
      [metaPrefix + 'certname']: certname,
      [metaPrefix + 'resource']: text(resource.resource),
      [metaPrefix + 'type']: text(resource.type),
      [metaPrefix + 'title']: text(resource.title),
      [metaPrefix + 'exported']: String(resource.exported === true),
      [metaPrefix + 'file']: text(resource.file),
      [metaPrefix + 'environment']: text(resource.environment),
    };
    const tags = Array.isArray(resource.tags) ? resource.tags.map(text).filter((tag) => tag.length > 0) : [];
    if (tags.length > 0) {labels[metaPrefix + 'tags'] = ',' + tags.join(',') + ',';}
    if (config.includeParameters) {Object.assign(labels, parameterLabels(resource.parameters, parameterPrefix));}
    groups.push(targetGroup(hostPort(certname, config.port), labels));
  }
  return Object.freeze(groups);
}

function queryUrl(config: PuppetDbSdConfig): URL {
  const url = new URL(config.url);
  url.pathname = url.pathname.replace(/\/+$/u, '') + '/pdb/query/v4';
  return url;
}

export class PuppetDbDiscovery {
  private readonly client: HttpClient;
  private readonly endpoint: URL;

  constructor(private readonly config: PuppetDbSdConfig, baseDirectory = process.cwd()) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
    this.endpoint = queryUrl(config);
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const response = await this.client.request(this.endpoint, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'prometheus-ts/' + PROMETHEUS_TS_VERSION,
      },
      body: JSON.stringify({ query: this.config.query }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    if (response.status !== 200) {
      const detail = (await response.text().catch(() => '')).slice(0, 512);
      throw new Error('PuppetDB API returned HTTP ' + response.status + (detail ? ': ' + detail : ''));
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!acceptedContentType.test(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new TypeError('PuppetDB API returned an unsupported content type: ' + contentType);
    }
    const body = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(body) as unknown;
    } catch (error) {
      throw new TypeError('PuppetDB API returned invalid JSON: ' + (error as Error).message);
    }
    if (!Array.isArray(payload)) {throw new TypeError('PuppetDB API response must be a resource array');}
    const resources = payload.map((value, index) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError('PuppetDB resource[' + index + '] must be an object');
      }
      return value as JsonRecord;
    });
    return resourceTargetGroups(resources, this.config);
  }

  async validate(): Promise<void> {
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export async function validatePuppetDbSdConfig(config: PuppetDbSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new PuppetDbDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
