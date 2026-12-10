import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Headers, type Response } from 'undici';
import type { OutscaleSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { OutscaleHashSdk, OutscaleSignatureSdk, OutscaleSignatureV4, OutscaleSigningRequest } from './outscale-signer-types.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;
const maximumPages = 10_000;
const metaPrefix = '__meta_outscale_vm_';
type JsonRecord = Record<string, unknown>;

function record(value: unknown, context: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(context + ' must be an object');
  }
  return value as JsonRecord;
}

function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined || value === null) {return undefined;}
  if (typeof value !== 'string') {throw new TypeError(context + ' must be a string');}
  return value;
}

function hostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return formattedHost + ':' + port;
}

function targetGroup(vmValue: unknown, config: OutscaleSdConfig): FileTargetGroup | undefined {
  const vm = record(vmValue, 'Outscale VM');
  const privateIp = optionalString(vm.PrivateIp, 'Outscale VM.PrivateIp');
  const publicIp = optionalString(vm.PublicIp, 'Outscale VM.PublicIp');
  const address = privateIp || publicIp;
  if (!address) {return undefined;}

  const labels: Record<string, string> = {
    [metaPrefix + 'instance_id']: optionalString(vm.VmId, 'Outscale VM.VmId') ?? '',
    [metaPrefix + 'region']: config.region,
    [metaPrefix + 'state']: optionalString(vm.State, 'Outscale VM.State') ?? '',
  };
  const placement = vm.Placement === undefined || vm.Placement === null
    ? undefined
    : record(vm.Placement, 'Outscale VM.Placement');
  const subregion = placement === undefined
    ? undefined
    : optionalString(placement.SubregionName, 'Outscale VM.Placement.SubregionName');
  if (subregion !== undefined) {labels[metaPrefix + 'subregion'] = subregion;}
  if (privateIp !== undefined) {labels[metaPrefix + 'private_ip'] = privateIp;}
  if (publicIp !== undefined) {labels[metaPrefix + 'public_ip'] = publicIp;}

  if (vm.Tags !== undefined && vm.Tags !== null) {
    if (!Array.isArray(vm.Tags)) {throw new TypeError('Outscale VM.Tags must be an array');}
    for (const [index, tagValue] of vm.Tags.entries()) {
      const tag = record(tagValue, 'Outscale VM.Tags[' + index + ']');
      const key = optionalString(tag.Key, 'Outscale VM.Tags[' + index + '].Key') ?? '';
      const value = optionalString(tag.Value, 'Outscale VM.Tags[' + index + '].Value') ?? '';
      if (key.length === 0 || value.length === 0) {continue;}
      const safeKey = key.replace(/[^a-zA-Z0-9_]/g, '_');
      labels[metaPrefix + 'tag_' + safeKey] = value;
    }
  }

  labels.__address__ = hostPort(address, config.port);
  return Object.freeze({
    targets: Object.freeze([labels.__address__]),
    labels: Object.freeze(labels),
  });
}

export class OutscaleDiscovery {
  private readonly client: HttpClient;
  private readonly endpoint: URL;

  constructor(
    private readonly config: OutscaleSdConfig,
    private readonly baseDirectory = process.cwd(),
  ) {
    this.client = new HttpClient(config.httpConfig, baseDirectory);
    this.endpoint = new URL(config.endpoint.endsWith('/') ? config.endpoint : config.endpoint + '/');
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const signer = await this.createSigner();
    const groups: FileTargetGroup[] = [];
    const seenTokens = new Set<string>();
    let nextPageToken: string | undefined;

    for (let page = 0; page < maximumPages; page += 1) {
      const body = JSON.stringify(nextPageToken === undefined ? {} : { NextPageToken: nextPageToken });
      const response = await this.request(body, signer, signal);
      const responseBody = await response.text();
      if (response.status !== 200) {
        throw new Error('Outscale API returned HTTP ' + response.status
          + (responseBody ? ': ' + responseBody.slice(0, 512) : ''));
      }

      let payloadValue: unknown;
      try {
        payloadValue = JSON.parse(responseBody) as unknown;
      } catch (error) {
        throw new TypeError('Outscale ReadVms returned invalid JSON: '
          + (error instanceof Error ? error.message : String(error)));
      }
      const payload = record(payloadValue, 'Outscale ReadVms response');
      if (payload.Vms !== undefined && payload.Vms !== null) {
        if (!Array.isArray(payload.Vms)) {throw new TypeError('Outscale ReadVms response.Vms must be an array');}
        for (const vm of payload.Vms) {
          const group = targetGroup(vm, this.config);
          if (group !== undefined) {groups.push(group);}
        }
      }

      const token = optionalString(payload.NextPageToken, 'Outscale ReadVms response.NextPageToken');
      if (token === undefined || token.length === 0) {return Object.freeze(groups);}
      if (seenTokens.has(token)) {throw new Error('Outscale ReadVms returned a repeated pagination token');}
      seenTokens.add(token);
      nextPageToken = token;
    }
    throw new Error('Outscale ReadVms exceeded the maximum page count');
  }

  async validate(): Promise<void> {
    await this.createSigner();
    await this.client.validate();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async secretKey(): Promise<string> {
    const secret = this.config.secretKey ?? (this.config.secretKeyFile === undefined
      ? ''
      : (await readFile(resolve(this.baseDirectory, this.config.secretKeyFile), 'utf8')).trim());
    if (secret.length === 0) {throw new TypeError('Outscale secret key must not be empty');}
    return secret;
  }

  private async createSigner(): Promise<OutscaleSignatureV4> {
    const [{ Hash }, { SignatureV4: SignatureV4Constructor }, secretAccessKey] = await Promise.all([
      loadProviderPackage<OutscaleHashSdk>('@smithy/hash-node', 'Outscale'),
      loadProviderPackage<OutscaleSignatureSdk>('@smithy/signature-v4', 'Outscale'),
      this.secretKey(),
    ]);
    return new SignatureV4Constructor({
      service: 'osc',
      region: this.config.region,
      credentials: {
        accessKeyId: this.config.accessKey,
        secretAccessKey,
      },
      sha256: Hash.bind(null, 'sha256'),
    });
  }

  private async request(body: string, signer: OutscaleSignatureV4, signal: AbortSignal): Promise<Response> {
    const url = new URL('ReadVms', this.endpoint);
    const headers = await this.client.configuredHeaders(signal, false);
    headers.set('accept', 'application/json');
    headers.set('content-type', 'application/json');
    headers.set('user-agent', 'prometheus-ts/' + PROMETHEUS_TS_VERSION);
    headers.set('host', url.host);

    const hostname = url.hostname.startsWith('[') && url.hostname.endsWith(']')
      ? url.hostname.slice(1, -1)
      : url.hostname;
    const request: OutscaleSigningRequest = {
      protocol: url.protocol,
      hostname,
      ...(url.port.length === 0 ? {} : { port: Number(url.port) }),
      method: 'POST',
      path: url.pathname + url.search,
      headers: Object.fromEntries(headers.entries()),
      body,
    };
    const signed = await signer.sign(request);
    const requestHeaders = new Headers();
    for (const [name, value] of Object.entries(signed.headers)) {
      if (name.toLowerCase() !== 'host' && value !== undefined) {requestHeaders.set(name, value);}
    }

    return this.client.request(url, {
      method: 'POST',
      headers: requestHeaders,
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    }, {
      followRedirects: false,
      preserveRequestHeaders: [...requestHeaders.keys()],
      skipConfiguredHeaders: true,
    });
  }
}

export async function validateOutscaleSdConfig(config: OutscaleSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new OutscaleDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
