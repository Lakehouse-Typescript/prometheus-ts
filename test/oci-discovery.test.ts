import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Headers } from 'undici';
import { OciDiscovery, validateOciSdConfig } from '../src/discovery/oci.js';
import { HttpClient } from '../src/util/http-client.js';

const ociMock = vi.hoisted(() => ({
  sign: vi.fn(),
  closeProvider: vi.fn(),
  buildInstancePrincipal: vi.fn(),
  simpleProviderArguments: vi.fn(),
  instanceTenancy: 'ocid1.tenancy.oc1..instance-principal' as string,
  simpleTenancy: 'ocid1.tenancy.oc1..tenant' as string,
  instanceRegionId: 'eu-frankfurt-1' as string | null,
  simpleRegionId: 'us-phoenix-1' as string | null,
  includeCloseProvider: true,
}));

vi.mock('oci-common', () => {
  const region = (regionId: string) => ({ regionId, realm: { secondLevelDomain: 'oraclecloud.com' } });
  class SimpleProvider {
    constructor(...args: unknown[]) { ociMock.simpleProviderArguments(...args); }
    getTenantId(): string { return ociMock.simpleTenancy; }
    getRegion(): ReturnType<typeof region> {
      return ociMock.simpleRegionId === null ? null as unknown as ReturnType<typeof region> : region(ociMock.simpleRegionId);
    }
  }
  class Signer {
    async signHttpRequest(request: { headers: Headers }): Promise<void> {
      ociMock.sign(request);
      request.headers.set('authorization', 'Signature version="1"');
    }
  }
  class InstancePrincipalsBuilder {
    tenancyId = ociMock.instanceTenancy;
    async build(): Promise<{ getRegion: () => ReturnType<typeof region>; closeProvider: () => void }> {
      ociMock.buildInstancePrincipal();
      return {
        getRegion: () => ociMock.instanceRegionId === null
          ? null as unknown as ReturnType<typeof region> : region(ociMock.instanceRegionId),
        ...(ociMock.includeCloseProvider ? { closeProvider: ociMock.closeProvider } : {}),
      };
    }
  }
  return {
    Region: { fromRegionId: region },
    SimpleAuthenticationDetailsProvider: SimpleProvider,
    DefaultRequestSigner: Signer,
    InstancePrincipalsAuthenticationDetailsProviderBuilder: InstancePrincipalsBuilder,
  };
});

const request = vi.spyOn(HttpClient.prototype, 'request');
const configuredHeaders = vi.spyOn(HttpClient.prototype, 'configuredHeaders');
const validateHttpClient = vi.spyOn(HttpClient.prototype, 'validate');
const closeHttpClient = vi.spyOn(HttpClient.prototype, 'close');
const directories: string[] = [];

afterEach(async () => {
  request.mockReset();
  configuredHeaders.mockReset();
  validateHttpClient.mockReset();
  closeHttpClient.mockReset();
  ociMock.sign.mockClear();
  ociMock.closeProvider.mockClear();
  ociMock.buildInstancePrincipal.mockClear();
  ociMock.simpleProviderArguments.mockClear();
  ociMock.instanceTenancy = 'ocid1.tenancy.oc1..instance-principal';
  ociMock.simpleTenancy = 'ocid1.tenancy.oc1..tenant';
  ociMock.instanceRegionId = 'eu-frankfurt-1';
  ociMock.simpleRegionId = 'us-phoenix-1';
  ociMock.includeCloseProvider = true;
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function config(overrides: Record<string, unknown> = {}): any {
  return {
    auth: 'instance_principal', region: 'us-ashburn-1', compartments: [], port: 9100,
    refreshIntervalMs: 60_000, ...overrides,
  };
}

function response(payload: unknown, init: ResponseInit = {}): Response {
  return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), { status: 200, ...init });
}

function mock(handler: (url: URL, init: RequestInit) => Response | Promise<Response>): void {
  configuredHeaders.mockResolvedValue(new Headers() as never);
  request.mockImplementation(async (input, init = {}) => {
    const url = input instanceof URL ? input : new URL(input.toString());
    expect(new Headers(init.headers).get('authorization')).toBe('Signature version="1"');
    expect(new Headers(init.headers).get('user-agent')).toMatch(/^prometheus-ts\//);
    return handler(url, init as RequestInit) as never;
  });
}

async function settleWithFakeTimers<T>(operation: Promise<T>): Promise<T> {
  let settled = false;
  const deadline = performance.now() + 10_000;
  void operation.then(
    () => {settled = true;},
    () => {settled = true;},
  );
  while (!settled && performance.now() < deadline) {
    await yieldToEventLoop();
    if (!settled && vi.getTimerCount() > 0) {
      await vi.advanceTimersToNextTimerAsync();
    }
  }
  if (!settled) {throw new Error('Operation did not settle with fake timers');}
  return operation;
}

function useDiscoveryFakeTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
}

async function readInstances(
  instances: unknown,
  attachments: unknown = [{ vnicId: 'primary', lifecycleState: 'ATTACHED' }],
  vnic: unknown = { isPrimary: true, privateIp: '10.0.0.1' },
  signal: AbortSignal = new AbortController().signal,
): Promise<readonly unknown[]> {
  mock((url) => {
    if (url.pathname === '/20160918/instances') {return response(instances);}
    if (url.pathname === '/20160918/vnicAttachments') {return response(attachments);}
    if (url.pathname.startsWith('/20160918/vnics/')) {return response(vnic);}
    throw new Error('unexpected OCI request ' + url);
  });
  const discovery = new OciDiscovery(config({ compartments: ['configured'] }));
  try {
    return await discovery.read(signal);
  } finally {
    await discovery.close();
  }
}

describe('OCI discovery', () => {
  test('traverses active compartments, paginates API results and builds targets from primary VNICs', async () => {
    const seen: URL[] = [];
    mock((url) => {
      seen.push(url);
      if (url.pathname === '/20160918/compartments') {
        const parent = url.searchParams.get('compartmentId');
        if (parent === 'ocid1.tenancy.oc1..instance-principal' && url.searchParams.get('page') === null) {
          return response([{ id: 'ocid1.compartment.active', lifecycleState: 'ACTIVE' }], { headers: { 'opc-next-page': 'comp-page-2' } });
        }
        if (parent === 'ocid1.tenancy.oc1..instance-principal') {return response([{ id: 'ocid1.compartment.inactive', lifecycleState: 'DELETED' }]);}
        return response([]);
      }
      if (url.pathname === '/20160918/instances') {
        const parent = url.searchParams.get('compartmentId');
        if (parent === 'ocid1.compartment.active') {return response([]);}
        if (url.searchParams.get('page') === 'instance-page-2') {return response([
          { id: 'ocid1.instance.no-compartment' },
          { id: 'ocid1.instance.primary', compartmentId: 'ocid1.tenancy.oc1..instance-principal', displayName: 'api', lifecycleState: 'RUNNING', shape: 'VM.Standard.E5', availabilityDomain: 'AD-1', faultDomain: 'FAULT-1', region: 'us-phoenix-1', imageId: 'image-1', freeformTags: { 'team/name': 'platform' }, definedTags: { Operations: { CostCenter: 17, Active: true, ignored: null } } },
        ]);}
        return response([{ id: 'missing-compartment' }], { headers: { 'opc-next-page': 'instance-page-2' } });
      }
      if (url.pathname === '/20160918/vnicAttachments') {return response([
        { vnicId: 'detached', lifecycleState: 'DETACHED' },
        { vnicId: 'secondary', lifecycleState: 'ATTACHED' },
        { vnicId: 'primary', lifecycleState: 'ATTACHED' },
      ]);}
      if (url.pathname === '/20160918/vnics/secondary') {return response({ isPrimary: false });}
      if (url.pathname === '/20160918/vnics/primary') {return response({
        id: 'vnic-id', isPrimary: true, privateIp: '10.0.0.10', publicIp: '198.51.100.10', hostnameLabel: 'api-1',
        ipv6Addresses: ['2001:db8::2', '2001:db8::1'],
      });}
      throw new Error('unexpected OCI API request ' + url);
    });
    const discovery = new OciDiscovery(config());

    const groups = await discovery.read(new AbortController().signal);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      targets: ['10.0.0.10:9100'],
      labels: {
        __meta_oci_instance_name: 'api', __meta_oci_instance_state: 'RUNNING',
        __meta_oci_instance_shape: 'VM.Standard.E5', __meta_oci_tenancy_id: 'ocid1.tenancy.oc1..instance-principal',
        __meta_oci_vnic_id: 'vnic-id', __meta_oci_private_ip: '10.0.0.10',
        __meta_oci_ipv6_addresses: ',2001:db8::1,2001:db8::2,',
        __meta_oci_tag_team_name: 'platform', __meta_oci_defined_tag_Operations_CostCenter: '17',
        __meta_oci_defined_tag_Operations_Active: 'true',
      },
    });
    expect(seen.some((url) => url.searchParams.get('page') === 'comp-page-2')).toBe(true);
    expect(seen.some((url) => url.searchParams.get('page') === 'instance-page-2')).toBe(true);
    expect(seen.every((url) => url.hostname === 'iaas.eu-frankfurt-1.oraclecloud.com' || url.hostname === 'identity.eu-frankfurt-1.oraclecloud.com')).toBe(true);
    await discovery.close();
    expect(ociMock.closeProvider).toHaveBeenCalledOnce();
  });

  test('uses configured compartments and retries a rate-limited response with Retry-After', async () => {
    let attempts = 0;
    mock((url) => {
      if (url.pathname === '/20160918/instances') {
        attempts += 1;
        if (attempts === 1) {return response('slow down', { status: 429, headers: { 'retry-after': '0' } });}
        return response([]);
      }
      if (url.pathname === '/20160918/vnicAttachments' || url.pathname.startsWith('/20160918/vnics/')) {
        throw new Error('an empty instance collection should not query VNICS');
      }
      throw new Error('configured compartments should skip identity enumeration: ' + url);
    });
    const discovery = new OciDiscovery(config({ compartments: ['ocid1.compartment.configured'] }));
    await expect(discovery.read(new AbortController().signal)).resolves.toEqual([]);
    expect(attempts).toBe(2);
    await discovery.close();
  });

  test('supports API key auth files and reports malformed payloads, repeated pages and terminal HTTP errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-oci-'));
    directories.push(directory);
    await writeFile(join(directory, 'key.pem'), 'private key contents');
    mock((url) => {
      if (url.pathname === '/20160918/compartments') {return response([]);}
      if (url.pathname === '/20160918/instances') {return response('{');}
      throw new Error('unexpected OCI request ' + url);
    });
    const discovery = new OciDiscovery(config({
      auth: 'api_key', tenancy: 'tenancy-id', user: 'user-id', fingerprint: 'fingerprint', keyFile: 'key.pem',
      compartments: ['tenancy-id'],
    }), directory);
    await expect(discovery.read(new AbortController().signal)).rejects.toThrow('invalid JSON');
    await discovery.close();

    mock((url) => url.pathname === '/20160918/instances' ? response('invalid') : response([]));
    const jsonParse = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => { throw 'non-Error parser failure'; });
    const nonError = new OciDiscovery(config({ compartments: ['tenancy-id'] }));
    try {
      await expect(nonError.read(new AbortController().signal)).rejects.toThrow('invalid JSON: non-Error parser failure');
    } finally {
      jsonParse.mockRestore();
    }
    await nonError.close();

    mock((url) => {
      if (url.pathname === '/20160918/instances') {return response([], { headers: { 'opc-next-page': 'repeat' } });}
      throw new Error('unexpected OCI request ' + url);
    });
    const repeated = new OciDiscovery(config({ compartments: ['ocid1.tenancy.oc1..instance-principal'] }));
    await expect(repeated.read(new AbortController().signal)).rejects.toThrow('repeated pagination token');
    await repeated.close();

    mock((url) => url.pathname === '/20160918/instances'
      ? response('denied', { status: 403 })
      : response([]));
    const forbidden = new OciDiscovery(config({ compartments: ['ocid1.tenancy.oc1..instance-principal'] }));
    await expect(forbidden.read(new AbortController().signal)).rejects.toThrow('HTTP 403');
    await forbidden.close();
  });

  test('validates API payload shapes and optional metadata types', async () => {
    await expect(readInstances(null)).rejects.toThrow('OCI instances response must be an array');
    await expect(readInstances([null])).rejects.toThrow('OCI instances[0] must be an object');
    await expect(readInstances([{ id: 7, compartmentId: 'configured' }])).rejects.toThrow('OCI instance.id must be a string');
    await expect(readInstances([{ id: 'instance', compartmentId: 'configured' }], undefined, { isPrimary: 'yes' }))
      .resolves.toEqual([]);
    await expect(readInstances([{ id: 'instance', compartmentId: 'configured' }], undefined, { isPrimary: null }))
      .resolves.toEqual([]);
    await expect(readInstances([{ id: 'instance', compartmentId: 'configured' }], undefined, { isPrimary: true, privateIp: 7 }))
      .rejects.toThrow('OCI VNIC.privateIp must be a string');
    await expect(readInstances([{ id: 'instance', compartmentId: 'configured' }], undefined, { isPrimary: true, ipv6Addresses: 'bad' }))
      .rejects.toThrow('OCI VNIC.ipv6Addresses must be an array');
    await expect(readInstances([{ id: 'instance', compartmentId: 'configured' }], undefined, { isPrimary: true, ipv6Addresses: [7] }))
      .rejects.toThrow('OCI VNIC.ipv6Addresses[0] must be a string');
    await expect(readInstances([{
      id: 'instance', compartmentId: 'configured', freeformTags: { team: 7 },
    }])).rejects.toThrow('OCI instance.freeformTags.team must be a string');
    await expect(readInstances([{
      id: 'instance', compartmentId: 'configured', definedTags: { Operations: null },
    }])).rejects.toThrow('OCI instance.definedTags.Operations must be an object');
    await expect(readInstances([{
      id: 'instance', compartmentId: 'configured', definedTags: { Operations: { CostCenter: 7 } },
    }], undefined, { isPrimary: true, privateIp: '', publicIp: '', ipv6Addresses: [] }))
      .resolves.toEqual([]);
  });

  test('uses IPv6 targets and includes only supported defined-tag values', async () => {
    const groups = await readInstances([{
      id: 'instance', compartmentId: 'configured', freeformTags: null,
      definedTags: { Operations: { Owner: 'platform', CostCenter: 17, Active: false, Unsupported: null, Huge: Number.POSITIVE_INFINITY } },
    }], undefined, {
      id: null, isPrimary: true, privateIp: null, publicIp: null, hostnameLabel: null,
      ipv6Addresses: ['[2001:db8::5]'],
    });

    expect(groups).toMatchObject([{
      targets: ['[2001:db8::5]:9100'],
      labels: {
        __meta_oci_ipv6_addresses: ',[2001:db8::5],',
        __meta_oci_defined_tag_Operations_Owner: 'platform',
        __meta_oci_defined_tag_Operations_CostCenter: '17',
        __meta_oci_defined_tag_Operations_Active: 'false',
      },
    }]);
    expect(groups[0]).not.toHaveProperty('labels.__meta_oci_defined_tag_Operations_Unsupported');
    expect(groups[0]).not.toHaveProperty('labels.__meta_oci_defined_tag_Operations_Huge');
  });

  test('handles instances without optional labels and nullish repeated fields', async () => {
    const ordinary = await readInstances([{ id: 'instance', compartmentId: 'configured' }]);
    expect(ordinary).toHaveLength(1);
    expect(ordinary[0]).toMatchObject({ labels: { __meta_oci_instance_shape: '' } });

    let idReads = 0;
    let compartmentReads = 0;
    const instance = {
      get id() { idReads += 1; return idReads === 1 ? 'instance' : undefined; },
      get compartmentId() { compartmentReads += 1; return compartmentReads === 1 ? 'configured' : undefined; },
    };
    const parse = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => [instance]);
    try {
      const groups = await readInstances('instance payload provided by parser stub');
      expect(groups).toMatchObject([{ labels: { __meta_oci_instance_id: 'instance', __meta_oci_compartment_id: 'configured' } }]);
    } finally {
      parse.mockRestore();
    }
  });

  test('handles empty attachments, missing addresses and provider cleanup before and after initialization', async () => {
    await expect(new OciDiscovery(config()).close()).resolves.toBeUndefined();

    await expect(readInstances([{ id: 'instance', compartmentId: 'configured' }], [
      { lifecycleState: 'ATTACHED' }, { vnicId: 'not-attached', lifecycleState: 'DETACHED' },
    ])).resolves.toEqual([]);

    ociMock.includeCloseProvider = false;
    mock((url) => url.pathname === '/20160918/instances' ? response([]) : response([]));
    const noProviderCloser = new OciDiscovery(config({ compartments: ['configured'] }));
    await noProviderCloser.read(new AbortController().signal);
    await expect(noProviderCloser.close()).resolves.toBeUndefined();
  });

  test('skips duplicate compartments, ignores ordinary compartment failures and propagates aborted discovery', async () => {
    let compartmentRequests = 0;
    mock((url) => {
      if (url.pathname === '/20160918/compartments') {
        compartmentRequests += 1;
        const parent = url.searchParams.get('compartmentId');
        if (parent === 'ocid1.tenancy.oc1..instance-principal') {return response([
          { id: 'ocid1.compartment.a', lifecycleState: 'ACTIVE' },
          { id: 'ocid1.compartment.b', lifecycleState: 'ACTIVE' },
        ]);}
        if (parent === 'ocid1.compartment.a') {return response([
          { id: 'ocid1.compartment.b', lifecycleState: 'ACTIVE' },
        ]);}
        return response([]);
      }
      if (url.pathname === '/20160918/instances') {return response([]);}
      throw new Error('unexpected OCI request ' + url);
    });
    const duplicate = new OciDiscovery(config());
    await expect(duplicate.read(new AbortController().signal)).resolves.toEqual([]);
    expect(compartmentRequests).toBe(3);
    await duplicate.close();

    mock((url) => url.pathname === '/20160918/compartments'
      ? response('denied', { status: 403 })
      : response([]));
    const ordinaryFailure = new OciDiscovery(config());
    await expect(ordinaryFailure.read(new AbortController().signal)).resolves.toEqual([]);
    await ordinaryFailure.close();

    const controller = new AbortController();
    mock((_url) => {
      controller.abort(new Error('compartment discovery aborted'));
      throw new Error('compartment discovery aborted');
    });
    const aborted = new OciDiscovery(config());
    await expect(aborted.read(controller.signal)).rejects.toThrow('compartment discovery aborted');
    await aborted.close();

    const vnicController = new AbortController();
    mock((url) => {
      if (url.pathname === '/20160918/instances') {return response([{ id: 'instance', compartmentId: 'configured' }]);}
      if (url.pathname === '/20160918/vnicAttachments') {return response([{ vnicId: 'primary', lifecycleState: 'ATTACHED' }]);}
      vnicController.abort(new Error('VNIC discovery aborted'));
      throw new Error('VNIC discovery aborted');
    });
    const vnicAborted = new OciDiscovery(config({ compartments: ['configured'] }));
    await expect(vnicAborted.read(vnicController.signal)).rejects.toThrow('VNIC discovery aborted');
    await vnicAborted.close();
  });

  test('reads key passphrases from files and falls back to the configured region', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-oci-passphrase-'));
    directories.push(directory);
    await writeFile(join(directory, 'key.pem'), 'private key contents');
    await writeFile(join(directory, 'passphrase'), 'secret phrase\r\n');
    ociMock.simpleRegionId = null;
    const seenHosts: string[] = [];
    mock((url) => {
      seenHosts.push(url.hostname);
      return response([]);
    });
    const discovery = new OciDiscovery(config({
      auth: 'api_key', tenancy: 'tenancy-id', user: 'user-id', fingerprint: 'fingerprint',
      keyFile: 'key.pem', keyPassphraseFile: 'passphrase', compartments: ['configured'],
    }), directory);

    await discovery.read(new AbortController().signal);

    expect(ociMock.simpleProviderArguments.mock.calls[0]?.[4]).toBe('secret phrase');
    expect(ociMock.simpleProviderArguments.mock.calls[0]?.[5]).toMatchObject({ regionId: 'us-ashburn-1' });
    expect(seenHosts).toEqual(['iaas.us-ashburn-1.oraclecloud.com']);
    await discovery.close();
  });

  test('applies API-key defaults and rejects providers without tenancy', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'prometheus-ts-oci-default-key-'));
    directories.push(directory);
    const keyPath = join(directory, 'key.pem');
    await writeFile(keyPath, 'private key contents');
    mock(() => response([]));
    const defaults = new OciDiscovery(config({ auth: 'api_key', compartments: ['configured'] }), keyPath);
    await defaults.read(new AbortController().signal);
    expect(ociMock.simpleProviderArguments.mock.calls[0]).toEqual([
      '', '', '', 'private key contents', null, expect.objectContaining({ regionId: 'us-ashburn-1' }),
    ]);
    await defaults.close();

    ociMock.simpleTenancy = '';
    const emptyTenancy = new OciDiscovery(config({ auth: 'api_key', compartments: ['configured'] }), keyPath);
    await expect(emptyTenancy.validate()).rejects.toThrow('did not supply a tenancy OCID');
    await expect(emptyTenancy.close()).resolves.toBeUndefined();

    const missingKey = new OciDiscovery(config({ auth: 'api_key', compartments: ['configured'] }), directory);
    await expect(missingKey.validate()).rejects.toThrow();
    await expect(missingKey.close()).resolves.toBeUndefined();
  });

  test('retries a transient network failure and stops immediately when aborted', async () => {
    useDiscoveryFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      mock(() => response([]));
      request.mockRejectedValueOnce(new Error('transient network failure'));
      const discovery = new OciDiscovery(config({ compartments: ['configured'] }));
      const pending = discovery.read(new AbortController().signal);
      await expect(settleWithFakeTimers(pending)).resolves.toEqual([]);
      await discovery.close();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }

    const controller = new AbortController();
    mock(() => response([]));
    request.mockImplementationOnce(async () => {
      controller.abort(new Error('request aborted'));
      throw new Error('request aborted');
    });
    const discovery = new OciDiscovery(config({ compartments: ['configured'] }));
    await expect(discovery.read(controller.signal)).rejects.toThrow('request aborted');
    await discovery.close();
  });

  test('retries invalid Retry-After dates and preserves empty HTTP error bodies', async () => {
    useDiscoveryFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      let attempts = 0;
      mock((url) => {
        if (url.pathname !== '/20160918/instances') {return response([]);}
        attempts += 1;
        return attempts === 1
          ? response('retry', { status: 503, headers: { 'retry-after': 'not a date' } })
          : response([]);
      });
      const discovery = new OciDiscovery(config({ compartments: ['configured'] }));
      const pending = discovery.read(new AbortController().signal);
      await expect(settleWithFakeTimers(pending)).resolves.toEqual([]);
      expect(attempts).toBe(2);
      await discovery.close();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }

    mock((url) => url.pathname === '/20160918/instances' ? response('', { status: 403 }) : response([]));
    const forbidden = new OciDiscovery(config({ compartments: ['configured'] }));
    await expect(forbidden.read(new AbortController().signal)).rejects.toThrow('OCI API returned HTTP 403');
    await forbidden.close();
  });

  test('accepts HTTP-date Retry-After values and caps exhausted retries at eight attempts', async () => {
    useDiscoveryFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      let dateAttempts = 0;
      mock((url) => {
        if (url.pathname !== '/20160918/instances') {return response([]);}
        dateAttempts += 1;
        return dateAttempts === 1
          ? response('retry', { status: 429, headers: { 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' } })
          : response([]);
      });
      const dateRetry = new OciDiscovery(config({ compartments: ['configured'] }));
      const pending = dateRetry.read(new AbortController().signal);
      await expect(settleWithFakeTimers(pending)).resolves.toEqual([]);
      await dateRetry.close();

      let missingHeaderAttempts = 0;
      mock((url) => {
        if (url.pathname !== '/20160918/instances') {return response([]);}
        missingHeaderAttempts += 1;
        return missingHeaderAttempts === 1 ? response('retry', { status: 429 }) : response([]);
      });
      const missingHeader = new OciDiscovery(config({ compartments: ['configured'] }));
      const missingHeaderResult = missingHeader.read(new AbortController().signal);
      await expect(settleWithFakeTimers(missingHeaderResult))
        .resolves.toEqual([]);
      await missingHeader.close();

      let attempts = 0;
      mock((url) => {
        if (url.pathname !== '/20160918/instances') {return response([]);}
        attempts += 1;
        return response('retry', { status: 503, headers: { 'retry-after': '0' } });
      });
      const exhausted = new OciDiscovery(config({ compartments: ['configured'] }));
      const exhaustedResult = exhausted.read(new AbortController().signal);
      await expect(settleWithFakeTimers(exhaustedResult))
        .rejects.toThrow('OCI API returned HTTP 503: retry');
      expect(attempts).toBe(8);
      await exhausted.close();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  test('rate limits paginated API requests and aborts a pending permit wait', async () => {
    useDiscoveryFakeTimers();
    try {
      let page = 0;
      mock((url) => {
        if (url.pathname !== '/20160918/instances') {return response([]);}
        page += 1;
        return response([], { headers: { 'opc-next-page': page < 51 ? `page-${page}` : '' } });
      });
      const discovery = new OciDiscovery(config({ compartments: ['configured'] }));
      const startedAt = Date.now();
      const pending = discovery.read(new AbortController().signal);
      await expect(settleWithFakeTimers(pending)).resolves.toEqual([]);
      expect(page).toBe(51);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
      await discovery.close();

      page = 0;
      const controller = new AbortController();
      mock((url) => {
        if (url.pathname !== '/20160918/instances') {return response([]);}
        page += 1;
        if (page === 50) {setTimeout(() => controller.abort(new Error('permit wait aborted')), 50);}
        return response([], { headers: { 'opc-next-page': `pending-${page}` } });
      });
      const aborted = new OciDiscovery(config({ compartments: ['configured'] }));
      await expect(settleWithFakeTimers(aborted.read(controller.signal)))
        .rejects.toThrow('permit wait aborted');
      expect(page).toBe(50);
      await aborted.close();

      page = 0;
      const alreadyAborted = new AbortController();
      mock((url) => {
        if (url.pathname !== '/20160918/instances') {return response([]);}
        page += 1;
        if (page === 50) {alreadyAborted.abort(new Error('permit already aborted'));}
        return response([], { headers: { 'opc-next-page': `already-${page}` } });
      });
      const preAbortedWait = new OciDiscovery(config({ compartments: ['configured'] }));
      const preAbortedResult = preAbortedWait.read(alreadyAborted.signal);
      await expect(settleWithFakeTimers(preAbortedResult))
        .rejects.toThrow('permit already aborted');
      expect(page).toBe(50);
      await preAbortedWait.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test('uses fallback errors when an abort signal has no reason', async () => {
    type PermitHarness = {
      rateTokens: number;
      rateUpdatedAt: number;
      waitForPermit(signal: AbortSignal): Promise<void>;
    };
    const immediate = new OciDiscovery(config()) as unknown as PermitHarness;
    immediate.rateTokens = 0;
    immediate.rateUpdatedAt = Date.now();
    const alreadyAborted = { aborted: true, reason: null } as unknown as AbortSignal;
    await expect(immediate.waitForPermit(alreadyAborted)).rejects.toThrow('Operation aborted');

    const duringWait = new OciDiscovery(config()) as unknown as PermitHarness;
    duringWait.rateTokens = 0;
    duringWait.rateUpdatedAt = Date.now();
    let abort: (() => void) | undefined;
    const signalState = {
      aborted: false,
      reason: null,
      addEventListener: (_type: string, listener: () => void) => { abort = listener; },
      removeEventListener: () => undefined,
    };
    const pending = duringWait.waitForPermit(signalState as unknown as AbortSignal);
    signalState.aborted = true;
    abort?.();
    await expect(pending).rejects.toThrow('Operation aborted');
  });

  test('validates configurations and closes clients after validation failures', async () => {
    validateHttpClient.mockResolvedValue(undefined);
    closeHttpClient.mockResolvedValue(undefined);

    await expect(validateOciSdConfig(config(), process.cwd())).resolves.toBeUndefined();
    expect(validateHttpClient).toHaveBeenCalledOnce();
    expect(closeHttpClient).toHaveBeenCalledOnce();
    expect(ociMock.closeProvider).toHaveBeenCalledOnce();

    validateHttpClient.mockRejectedValueOnce(new Error('invalid HTTP configuration'));
    await expect(validateOciSdConfig(config(), process.cwd())).rejects.toThrow('invalid HTTP configuration');
    expect(closeHttpClient).toHaveBeenCalledTimes(2);
    expect(ociMock.closeProvider).toHaveBeenCalledTimes(2);

    mock(() => response([]));
    const cachedRuntime = new OciDiscovery(config({ compartments: ['configured'] }));
    await cachedRuntime.read(new AbortController().signal);
    await cachedRuntime.validate();
    await cachedRuntime.close();
  });
});
