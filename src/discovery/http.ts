import type { HttpSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import { parseTargetGroups, type FileTargetGroup } from './file.js';

const requestTimeoutMs = 30_000;

export async function readHttpTargetGroups(
  config: HttpSdConfig,
  baseDirectory: string,
  signal: AbortSignal,
  client?: HttpClient,
): Promise<readonly FileTargetGroup[]> {
  const ownedClient = client === undefined;
  const httpClient = client ?? new HttpClient(config.httpConfig, baseDirectory);
  const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
  const requestSignal = AbortSignal.any([signal, timeoutSignal]);
  try {
    const response = await httpClient.request(config.url, {
      headers: {
        accept: 'application/json',
        'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
        'x-prometheus-refresh-interval-seconds': String(config.refreshIntervalMs / 1_000),
      },
      signal: requestSignal,
    });
    if (response.status !== 200) {
      throw new Error(`HTTP service discovery returned HTTP ${response.status} for ${config.url}`);
    }
    const contentType = response.headers.get('content-type');
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') {
      throw new TypeError(`HTTP service discovery requires application/json, received ${JSON.stringify(contentType)}`);
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      throw new TypeError(`HTTP service discovery returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    const url = new URL(config.url).toString();
    const groups = parseTargetGroups(parsed, url, { rejectUnknownFields: false });
    return Object.freeze(groups.map((group) => Object.freeze({
      targets: group.targets,
      labels: Object.freeze({ ...group.labels, __meta_url: url }),
    })));
  } finally {
    if (ownedClient) {await httpClient.close();}
  }
}

export async function validateHttpSdConfig(config: HttpSdConfig, baseDirectory: string): Promise<void> {
  const httpClient = new HttpClient(config.httpConfig, baseDirectory);
  try {
    await httpClient.validate();
  } finally {
    await httpClient.close();
  }
}
