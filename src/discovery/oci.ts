import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Headers, Response as UndiciResponse } from 'undici';
import type { OciSdConfig } from '../config/index.js';
import { HttpClient } from '../util/http-client.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import type { OciAuthenticationProvider, OciCommonSdk, OciRegion, OciRequestSigner, OciSigningRequest } from './oci-types.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;
const maximumAttempts = 8;
const maximumPages = 10_000;
const rateLimitRps = 10;
const rateLimitBurst = 50;
const metaPrefix = '__meta_oci_';
type JsonRecord = Record<string, unknown>;

type OciProvider = OciAuthenticationProvider & Readonly<{
  getRegion(): OciRegion;
  closeProvider?: () => void;
}>;

type OciRuntime = Readonly<{
  client: HttpClient;
  signer: OciRequestSigner;
  provider: OciProvider;
  tenancy: string;
  identityEndpoint: string;
  computeEndpoint: string;
}>;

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

function optionalBoolean(value: unknown, context: string): boolean | undefined {
  if (value === undefined || value === null) {return undefined;}
  if (typeof value !== 'boolean') {throw new TypeError(context + ' must be a boolean');}
  return value;
}

function sanitizeLabelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function hostPort(host: string, port: number): string {
  const unwrapped = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return unwrapped.includes(':') ? '[' + unwrapped + ']:' + port : unwrapped + ':' + port;
}

function wrappedIPv6Addresses(addresses: readonly string[]): string {
  return addresses.length === 0 ? '' : ',' + addresses.join(',') + ',';
}

function stringifyDefinedTag(value: unknown): string | undefined {
  if (typeof value === 'string') {return value;}
  if (typeof value === 'number' && Number.isFinite(value)) {return String(value);}
  if (typeof value === 'boolean') {return String(value);}
  return undefined;
}

function addFreeformTagLabels(value: unknown, labels: Record<string, string>): void {
  if (value === undefined || value === null) {return;}
  const tags = record(value, 'OCI instance.freeformTags');
  for (const [name, tagValue] of Object.entries(tags)) {
    if (typeof tagValue !== 'string') {throw new TypeError('OCI instance.freeformTags.' + name + ' must be a string');}
    labels[metaPrefix + 'tag_' + sanitizeLabelName(name)] = tagValue;
  }
}

function addDefinedTagLabels(value: unknown, labels: Record<string, string>): void {
  if (value === undefined || value === null) {return;}
  const namespaces = record(value, 'OCI instance.definedTags');
  for (const [namespace, tagValue] of Object.entries(namespaces)) {
    const tags = record(tagValue, 'OCI instance.definedTags.' + namespace);
    for (const [name, tag] of Object.entries(tags)) {
      const stringValue = stringifyDefinedTag(tag);
      if (stringValue === undefined) {continue;}
      labels[metaPrefix + 'defined_tag_' + sanitizeLabelName(namespace) + '_' + sanitizeLabelName(name)] = stringValue;
    }
  }
}

function instanceTarget(
  instance: JsonRecord,
  vnic: JsonRecord,
  tenancy: string,
  port: number,
  instanceId: string,
  compartmentId: string,
): FileTargetGroup | undefined {
  const privateIp = optionalString(vnic.privateIp, 'OCI VNIC.privateIp') ?? '';
  const publicIp = optionalString(vnic.publicIp, 'OCI VNIC.publicIp') ?? '';
  const hostnameLabel = optionalString(vnic.hostnameLabel, 'OCI VNIC.hostnameLabel') ?? '';
  const vnicId = optionalString(vnic.id, 'OCI VNIC.id') ?? '';
  const rawIpv6 = vnic.ipv6Addresses;
  if (rawIpv6 !== undefined && rawIpv6 !== null && !Array.isArray(rawIpv6)) {
    throw new TypeError('OCI VNIC.ipv6Addresses must be an array');
  }
  const ipv6Addresses = ((rawIpv6 ?? []) as unknown[]).map((address, index) => {
    if (typeof address !== 'string') {throw new TypeError('OCI VNIC.ipv6Addresses[' + index + '] must be a string');}
    return address;
  }).sort();
  const address = privateIp || publicIp || ipv6Addresses[0];
  if (!address) {return undefined;}

  const labels: Record<string, string> = {
    [metaPrefix + 'instance_id']: instanceId,
    [metaPrefix + 'instance_name']: optionalString(instance.displayName, 'OCI instance.displayName') ?? '',
    [metaPrefix + 'instance_state']: optionalString(instance.lifecycleState, 'OCI instance.lifecycleState') ?? '',
    [metaPrefix + 'instance_shape']: optionalString(instance.shape, 'OCI instance.shape') ?? '',
    [metaPrefix + 'availability_domain']: optionalString(instance.availabilityDomain, 'OCI instance.availabilityDomain') ?? '',
    [metaPrefix + 'fault_domain']: optionalString(instance.faultDomain, 'OCI instance.faultDomain') ?? '',
    [metaPrefix + 'region']: optionalString(instance.region, 'OCI instance.region') ?? '',
    [metaPrefix + 'tenancy_id']: tenancy,
    [metaPrefix + 'compartment_id']: compartmentId,
    [metaPrefix + 'image_id']: optionalString(instance.imageId, 'OCI instance.imageId') ?? '',
    [metaPrefix + 'vnic_id']: vnicId,
    [metaPrefix + 'private_ip']: privateIp,
    [metaPrefix + 'public_ip']: publicIp,
    [metaPrefix + 'hostname_label']: hostnameLabel,
    [metaPrefix + 'ipv6_addresses']: wrappedIPv6Addresses(ipv6Addresses),
  };

  addFreeformTagLabels(instance.freeformTags, labels);
  addDefinedTagLabels(instance.definedTags, labels);

  const targetAddress = hostPort(address, port);
  labels.__address__ = targetAddress;
  return Object.freeze({
    targets: Object.freeze([targetAddress]),
    labels: Object.freeze(labels),
  });
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {return Promise.reject(signal.reason ?? new Error('Operation aborted'));}
  return new Promise((resolveDelay, rejectDelay) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolveDelay();
    }, milliseconds);
    const abort = (): void => {
      clearTimeout(timer);
      rejectDelay(signal.reason ?? new Error('Operation aborted'));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

function retryAfterMs(value: string | null): number | undefined {
  if (value === null) {return undefined;}
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {return seconds * 1_000;}
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function retryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export class OciDiscovery {
  private runtimePromise: Promise<OciRuntime> | undefined;
  private rateTokens = rateLimitBurst;
  private rateUpdatedAt = Date.now();

  constructor(
    private readonly config: OciSdConfig,
    private readonly baseDirectory = process.cwd(),
  ) {}

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const runtime = await this.runtime();
    const compartments = await this.listCompartments(runtime, signal);
    const groups: FileTargetGroup[] = [];

    for (const compartmentId of compartments) {
      const instancesEndpoint = new URL('/20160918/instances', runtime.computeEndpoint);
      instancesEndpoint.searchParams.set('compartmentId', compartmentId);
      const instances = await this.listArray(runtime, instancesEndpoint, signal, 'OCI instances');
      for (const instance of instances) {
        const instanceId = optionalString(instance.id, 'OCI instance.id');
        const instanceCompartmentId = optionalString(instance.compartmentId, 'OCI instance.compartmentId');
        if (instanceId === undefined || instanceCompartmentId === undefined) {continue;}

        let vnic: JsonRecord | undefined;
        try {
          vnic = await this.primaryVnic(runtime, instanceCompartmentId, instanceId, signal);
        } catch (error) {
          if (signal.aborted) {throw error;}
          continue;
        }
        if (vnic === undefined || optionalBoolean(vnic.isPrimary, 'OCI VNIC.isPrimary') !== true) {continue;}
        const target = instanceTarget(instance, vnic, runtime.tenancy, this.config.port, instanceId, instanceCompartmentId);
        if (target !== undefined) {groups.push(target);}
      }
    }
    return Object.freeze(groups);
  }

  async validate(): Promise<void> {
    const runtime = await this.runtime();
    await runtime.client.validate();
  }

  async close(): Promise<void> {
    const runtime = await this.runtimePromise?.catch(() => undefined);
    if (runtime === undefined) {return;}
    await runtime.client.close();
    runtime.provider.closeProvider?.();
  }

  private async runtime(): Promise<OciRuntime> {
    if (this.runtimePromise === undefined) {this.runtimePromise = this.createRuntime();}
    return this.runtimePromise;
  }

  private async createRuntime(): Promise<OciRuntime> {
    const oci = await loadProviderPackage<OciCommonSdk>('oci-common', 'Oracle Cloud Infrastructure');
    const configuredRegion = oci.Region.fromRegionId(this.config.region);
    let provider: OciProvider;
    let tenancy: string;
    if (this.config.auth === 'instance_principal') {
      const builder = new oci.InstancePrincipalsAuthenticationDetailsProviderBuilder();
      const instanceProvider = await builder.build();
      provider = instanceProvider as unknown as OciProvider;
      tenancy = builder.tenancyId;
    } else {
      const keyFile = resolve(this.baseDirectory, this.config.keyFile ?? '');
      const privateKey = await readFile(keyFile, 'utf8');
      const passphrase = this.config.keyPassphraseFile === undefined
        ? this.config.keyPassphrase ?? ''
        : (await readFile(resolve(this.baseDirectory, this.config.keyPassphraseFile), 'utf8')).replace(/[\r\n]+$/u, '');
      provider = new oci.SimpleAuthenticationDetailsProvider(
        this.config.tenancy ?? '',
        this.config.user ?? '',
        this.config.fingerprint ?? '',
        privateKey,
        passphrase.length === 0 ? null : passphrase,
        configuredRegion,
      ) as OciProvider;
      tenancy = (provider as OciProvider & Readonly<{ getTenantId(): string }>).getTenantId();
    }

    const region = provider.getRegion() ?? configuredRegion;
    if (tenancy.length === 0) {throw new Error('OCI authentication provider did not supply a tenancy OCID');}
    const domain = region.realm.secondLevelDomain;
    const regionId = region.regionId;
    return Object.freeze({
      client: new HttpClient(this.config.httpConfig, this.baseDirectory),
      signer: new oci.DefaultRequestSigner(provider),
      provider,
      tenancy,
      identityEndpoint: 'https://identity.' + regionId + '.' + domain,
      computeEndpoint: 'https://iaas.' + regionId + '.' + domain,
    });
  }

  private async waitForPermit(signal: AbortSignal): Promise<void> {
    while (true) {
      const now = Date.now();
      this.rateTokens = Math.min(rateLimitBurst, this.rateTokens + (now - this.rateUpdatedAt) * rateLimitRps / 1_000);
      this.rateUpdatedAt = now;
      if (this.rateTokens >= 1) {
        this.rateTokens -= 1;
        return;
      }
      const waitMs = Math.ceil((1 - this.rateTokens) * 1_000 / rateLimitRps);
      await abortableDelay(waitMs, signal);
    }
  }

  private async request(
    runtime: OciRuntime,
    url: URL,
    signal: AbortSignal,
  ): Promise<Readonly<{ responseHeaders: Headers; payload: unknown }>> {
    for (let attempt = 0; ; attempt += 1) {
      await this.waitForPermit(signal);
      const headers = await runtime.client.configuredHeaders(signal, false);
      headers.set('user-agent', 'prometheus-ts/' + PROMETHEUS_TS_VERSION);
      const request: OciSigningRequest = {
        method: 'GET',
        uri: url.toString(),
        headers,
      };
      await runtime.signer.signHttpRequest(request);
      headers.delete('host');

      let response: UndiciResponse;
      try {
        response = await runtime.client.request(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        }, {
          followRedirects: false,
          skipConfiguredHeaders: true,
          skipConfiguredAuthorization: true,
        });
      } catch (error) {
        if (signal.aborted || attempt + 1 >= maximumAttempts) {throw error;}
        const backoff = Math.min(30_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 500);
        await abortableDelay(backoff, signal);
        continue;
      }

      if (response.status === 200) {
        const body = await response.text();
        let payload: unknown;
        try {
          payload = JSON.parse(body) as unknown;
        } catch (error) {
          throw new TypeError('OCI API returned invalid JSON: '
            + (error instanceof Error ? error.message : String(error)));
        }
        return Object.freeze({ responseHeaders: response.headers, payload });
      }

      const body = await response.text();
      if (retryableStatus(response.status) && attempt + 1 < maximumAttempts) {
        const backoff = retryAfterMs(response.headers.get('retry-after'))
          ?? Math.min(30_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 500);
        await abortableDelay(backoff, signal);
        continue;
      }
      throw new Error('OCI API returned HTTP ' + response.status + (body ? ': ' + body.slice(0, 512) : ''));
    }
  }

  private async listArray(
    runtime: OciRuntime,
    endpoint: URL,
    signal: AbortSignal,
    context: string,
  ): Promise<readonly JsonRecord[]> {
    const items: JsonRecord[] = [];
    const seenPages = new Set<string>();
    let page: string | null = null;
    for (let pageIndex = 0; pageIndex < maximumPages; pageIndex += 1) {
      const pageUrl = new URL(endpoint);
      pageUrl.searchParams.set('limit', '100');
      if (page !== null) {pageUrl.searchParams.set('page', page);}
      const result = await this.request(runtime, pageUrl, signal);
      if (!Array.isArray(result.payload)) {throw new TypeError(context + ' response must be an array');}
      items.push(...result.payload.map((entry, index) => record(entry, context + '[' + index + ']')));
      page = result.responseHeaders.get('opc-next-page');
      if (page === null || page.length === 0) {return Object.freeze(items);}
      if (seenPages.has(page)) {throw new Error(context + ' API returned a repeated pagination token');}
      seenPages.add(page);
    }
    throw new Error(context + ' API exceeded the maximum page count');
  }

  private async listCompartments(runtime: OciRuntime, signal: AbortSignal): Promise<readonly string[]> {
    if (this.config.compartments.length > 0) {return this.config.compartments;}

    const visited = new Set<string>();
    const queue = [runtime.tenancy];
    const compartments: string[] = [];
    while (queue.length > 0) {
      const parent = queue.shift() as string;
      if (visited.has(parent)) {continue;}
      visited.add(parent);
      compartments.push(parent);
      const endpoint = new URL('/20160918/compartments', runtime.identityEndpoint);
      endpoint.searchParams.set('compartmentId', parent);
      endpoint.searchParams.set('accessLevel', 'ACCESSIBLE');
      endpoint.searchParams.set('compartmentIdInSubtree', 'false');
      try {
        const children = await this.listArray(runtime, endpoint, signal, 'OCI compartments');
        for (const child of children) {
          const id = optionalString(child.id, 'OCI compartment.id');
          const state = optionalString(child.lifecycleState, 'OCI compartment.lifecycleState');
          if (id !== undefined && state === 'ACTIVE' && !visited.has(id)) {queue.push(id);}
        }
      } catch (error) {
        if (signal.aborted) {throw error;}
      }
    }
    return Object.freeze(compartments);
  }

  private async primaryVnic(
    runtime: OciRuntime,
    compartmentId: string,
    instanceId: string,
    signal: AbortSignal,
  ): Promise<JsonRecord | undefined> {
    const endpoint = new URL('/20160918/vnicAttachments', runtime.computeEndpoint);
    endpoint.searchParams.set('compartmentId', compartmentId);
    endpoint.searchParams.set('instanceId', instanceId);
    const attachments = await this.listArray(runtime, endpoint, signal, 'OCI VNIC attachments');
    for (const attachment of attachments) {
      const vnicId = optionalString(attachment.vnicId, 'OCI VNIC attachment.vnicId');
      const lifecycleState = optionalString(attachment.lifecycleState, 'OCI VNIC attachment.lifecycleState');
      if (vnicId === undefined || lifecycleState !== 'ATTACHED') {continue;}
      const vnicUrl = new URL('/20160918/vnics/' + encodeURIComponent(vnicId), runtime.computeEndpoint);
      const result = await this.request(runtime, vnicUrl, signal);
      const vnic = record(result.payload, 'OCI VNIC');
      if (optionalBoolean(vnic.isPrimary, 'OCI VNIC.isPrimary') === true) {return vnic;}
    }
    return undefined;
  }
}

export async function validateOciSdConfig(config: OciSdConfig, baseDirectory: string): Promise<void> {
  const discovery = new OciDiscovery(config, baseDirectory);
  try {
    await discovery.validate();
  } finally {
    await discovery.close();
  }
}
