import { afterEach, describe, expect, test, vi } from 'vitest';

const azureMock = vi.hoisted(() => ({ getToken: vi.fn() }));

vi.mock('@azure/identity', () => {
  class Credential {
    getToken(scope: string, options?: unknown): Promise<unknown> {
      return azureMock.getToken(scope, options);
    }
  }
  return {
    AzureAuthorityHosts: {
      AzureChina: 'https://login.chinacloudapi.cn/',
      AzurePublicCloud: 'https://login.microsoftonline.com/',
      AzureGovernment: 'https://login.microsoftonline.us/',
    },
    ClientSecretCredential: Credential,
    DefaultAzureCredential: Credential,
    ManagedIdentityCredential: Credential,
    WorkloadIdentityCredential: Credential,
  };
});

import { AzureDiscovery, validateAzureSdConfig } from '../src/discovery/azure.js';
import { HttpClient } from '../src/util/http-client.js';

const request = vi.spyOn(HttpClient.prototype, 'request');

afterEach(() => {
  request.mockReset();
  azureMock.getToken.mockReset();
});

function response(body: string, status = 200, headers: HeadersInit = {}): Response {
  return new Response(body, { status, headers });
}

function mockResponses(handler: (url: URL, init: RequestInit) => Response | Promise<Response>): void {
  request.mockImplementation(async (input, init = {}) => {
    const url = input instanceof URL ? input : new URL(input.toString());
    return handler(url, init as RequestInit) as never;
  });
}

function config(overrides: Record<string, unknown> = {}): any {
  return {
    subscriptionId: 'subscription one', tenantId: 'tenant-1', clientId: 'client-1', clientSecret: 'secret',
    authenticationMethod: 'ManagedIdentity', environment: 'AzurePublicCloud', port: 9100, ...overrides,
  };
}

const signal = (): AbortSignal => new AbortController().signal;

describe('Azure service discovery', () => {
  test('paginates VMs, scale sets and network interfaces and applies cached power state', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'arm-token' });
    const requested: URL[] = [];
    const vmId = '/subscriptions/subscription%20one/resourceGroups/rg%20blue/providers/Microsoft.Compute/virtualMachines/vm-1';
    const scaleSetId = '/subscriptions/subscription%20one/resourceGroups/rg-blue/providers/Microsoft.Compute/virtualMachineScaleSets/web';
    const nicId = '/subscriptions/subscription%20one/resourceGroups/rg-blue/providers/Microsoft.Network/networkInterfaces/nic-1';
    mockResponses((url, init) => {
      requested.push(url);
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer arm-token');
      if (url.pathname.endsWith('/networkInterfaces/nic-1')) {return response(JSON.stringify({ properties: {
        primary: true,
        ipConfigurations: [{ properties: {
          privateIPAddress: '10.0.0.10', publicIPAddress: { properties: { ipAddress: '198.51.100.10' } },
        } }],
      } }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [
        { id: vmId, properties: { instanceView: { statuses: [{ code: 'PowerState/running' }] } } },
      ] }));}
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [
        { id: scaleSetId, name: 'web', properties: { orchestrationMode: 'Flexible' } },
        { id: '/invalid/no-resource-group', name: 'ignored' },
      ] }));}
      if (url.pathname.endsWith('/virtualMachineScaleSets/web/virtualMachines')) {return response(JSON.stringify({ value: [
        {
          id: `${scaleSetId}/virtualMachines/0`, name: 'web_0', instanceId: '0', location: 'westus', tags: { 'team/name': 'web' },
          properties: {
            networkProfile: { networkInterfaces: [{ id: nicId }] },
            storageProfile: { osDisk: { osType: 'Linux' } },
            osProfile: { computerName: 'web-0' }, hardwareProfile: { vmSize: 'Standard_B2s' },
            instanceView: { statuses: [{ code: 'PowerState/stopped' }] },
          },
        },
      ] }));}
      if (url.pathname.endsWith('/virtualMachines') && url.searchParams.get('page') === '2') {return response(JSON.stringify({
        value: [{ name: 'missing-id', properties: {} }, { id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/no-nic', name: 'no-nic' }],
      }));}
      if (url.pathname.endsWith('/virtualMachines')) {
        expect(url.searchParams.get('api-version')).toBe('2026-03-01');
        return response(JSON.stringify({ value: [
          {
            id: vmId, name: 'node-1', instanceId: 1, location: 'eastus', tags: { 'owner/team': 'platform', ignored: 4 },
            properties: {
              networkProfile: { networkInterfaces: [{ id: nicId }] },
              storageProfile: { osDisk: { osType: 'Linux' } }, osProfile: { computerName: 'node-one' },
              hardwareProfile: { vmSize: 'Standard_D2s_v5' },
            },
          },
        ], nextLink: `${url.origin}${url.pathname}?page=2` }));
      }
      throw new Error('unexpected Azure API request ' + url);
    });
    const discovery = new AzureDiscovery(config({ resourceGroup: 'rg blue' }));

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      targets: ['10.0.0.10:9100'],
      labels: {
        __meta_azure_subscription_id: 'subscription one', __meta_azure_tenant_id: 'tenant-1',
        __meta_azure_machine_resource_group: 'rg blue', __meta_azure_machine_name: 'node-1',
        __meta_azure_machine_computer_name: 'node-one', __meta_azure_machine_os_type: 'Linux',
        __meta_azure_machine_state: 'running', __meta_azure_machine_public_ip: '198.51.100.10',
        __meta_azure_machine_tag_owner_team: 'platform',
      },
    });
    expect(groups[1]).toMatchObject({
      targets: ['10.0.0.10:9100'],
      labels: {
        __meta_azure_machine_scale_set: 'web', __meta_azure_machine_state: 'stopped',
        __meta_azure_machine_computer_name: 'web-0', __meta_azure_machine_tag_team_name: 'web',
      },
    });
    expect(requested.some((url) => url.searchParams.get('$expand') === null)).toBe(true);
    expect(requested.some((url) => url.searchParams.get('statusOnly') === 'true')).toBe(true);
    expect(azureMock.getToken).toHaveBeenCalledWith('https://management.azure.com/.default', expect.anything());
    await discovery.close();
  });

  test('retries rate limits, reuses NIC cache entries, and omits targets when the NIC has been removed', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    const nicRequests = new Map<string, number>();
    let throttled = false;
    mockResponses((url) => {
      if (url.pathname.endsWith('/networkInterfaces/nic')) {
        const key = url.pathname;
        nicRequests.set(key, (nicRequests.get(key) ?? 0) + 1);
        if (!throttled) {
          throttled = true;
          return response('slow down', 429, { 'x-ms-retry-after-ms': '0' });
        }
        return response(JSON.stringify({ properties: { primary: true, ipConfigurations: [{ properties: { privateIPAddress: '10.0.0.20' } }] } }));
      }
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      return response(JSON.stringify({ value: [{
        id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/one', name: 'one',
        properties: { networkProfile: { networkInterfaces: [{ id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic' }] } },
      }] }));
    });
    const discovery = new AzureDiscovery(config());
    await expect(discovery.read(signal())).resolves.toHaveLength(1);
    await expect(discovery.read(signal())).resolves.toHaveLength(1);
    expect([...nicRequests.values()]).toEqual([2]);
    await discovery.close();

    const missingNic = new AzureDiscovery(config());
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/networkInterfaces/missing')) {return response('gone', 404);}
      return response(JSON.stringify({ value: [{
        id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/one', name: 'one',
        properties: { networkProfile: { networkInterfaces: [{ id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/missing' }] } },
      }] }));
    });
    await expect(missingNic.read(signal())).resolves.toEqual([]);
    await missingNic.close();
  });

  test('rejects unsupported environments, token failures, malformed pagination, and malformed NIC data', async () => {
    await expect(validateAzureSdConfig(config({ environment: 'AzureUnknown' }), process.cwd()))
      .rejects.toThrow('not supported');
    const missingToken = new AzureDiscovery(config());
    azureMock.getToken.mockResolvedValue(undefined);
    await expect(missingToken.read(signal())).rejects.toThrow('did not return an access token');
    await missingToken.close();

    azureMock.getToken.mockResolvedValue({ token: 'token' });
    const discovery = new AzureDiscovery(config());
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      return response(JSON.stringify({ value: [], nextLink: 'https://evil.example/next' }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('outside the configured cloud endpoint');

    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      return response(JSON.stringify({ value: 'invalid' }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('value must be a sequence');

    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      return response(JSON.stringify({ value: [], nextLink: url.toString() }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('pagination returned a repeated URL');

    mockResponses(() => ({
      status: 200,
      headers: new Headers(),
      body: null,
      json: async () => { throw 'JSON decoder failed'; },
    }) as unknown as Response);
    await expect(discovery.read(signal())).rejects.toThrow('invalid JSON: JSON decoder failed');

    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/networkInterfaces/nic')) {return response(JSON.stringify({ properties: { primary: true, ipConfigurations: [{ properties: {} }] } }));}
      return response(JSON.stringify({ value: [{
        id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/one', name: 'one',
        properties: { networkProfile: { networkInterfaces: [{ id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic' }] } },
      }] }));
    });
    await expect(discovery.read(signal())).rejects.toThrow('could not find a private IP');
    await discovery.close();
  });

  test('supports Azure credential modes, retries Retry-After dates, and keeps cached power state', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    for (const authenticationMethod of ['OAuth', 'ManagedIdentity', 'SDK', 'WorkloadIdentity']) {
      const credentials = new AzureDiscovery(config({
        authenticationMethod,
        ...(authenticationMethod === 'ManagedIdentity' ? { clientId: undefined } : {}),
      }));
      mockResponses(() => response(JSON.stringify({ value: [] })));
      await expect(credentials.read(signal())).resolves.toEqual([]);
      await credentials.close();
    }

    const machineId = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/one';
    let machineListRequests = 0;
    let powerStateRequests = 0;
    mockResponses((url) => {
      if (url.searchParams.get('statusOnly') === 'true') {
        powerStateRequests += 1;
        return powerStateRequests === 1
          ? response(JSON.stringify({ value: [{ id: machineId, properties: { instanceView: { statuses: [{ code: 'PowerState/running' }] } } }] }))
          : response('missing', 404);
      }
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/networkInterfaces/nic')) {
        return response(JSON.stringify({ properties: { primary: true, ipConfigurations: [{ properties: { privateIPAddress: '10.0.0.1' } }] } }));
      }
      if (url.pathname.endsWith('/virtualMachines')) {
        machineListRequests += 1;
        if (machineListRequests === 1) {
          return response('slow down', 429, { 'retry-after': new Date(Date.now() - 1_000).toUTCString() });
        }
        return response(JSON.stringify({ value: [{
          id: machineId,
          name: 'one',
          properties: { networkProfile: { networkInterfaces: [{ id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic' }] } },
        }] }));
      }
      throw new Error('unexpected Azure API request ' + url);
    });
    const discovery = new AzureDiscovery(config());

    await expect(discovery.read(signal())).resolves.toMatchObject([{ labels: { __meta_azure_machine_state: 'running' } }]);
    await expect(discovery.read(signal())).resolves.toMatchObject([{ labels: { __meta_azure_machine_state: 'running' } }]);
    expect(machineListRequests).toBe(3);
    expect(powerStateRequests).toBe(2);
    await discovery.close();
  });

  test('reports invalid JSON and non-object ARM responses', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    for (const [body, message] of [['{', 'invalid JSON'], ['[]', 'response must be an object']]) {
      mockResponses(() => response(body));
      const discovery = new AzureDiscovery(config());
      await expect(discovery.read(signal())).rejects.toThrow(message);
      await discovery.close();
    }
  });

  test('falls back to exponential backoff without retry headers', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    let vmRequests = 0;
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/virtualMachines')) {
        vmRequests += 1;
        return vmRequests === 1 ? response('busy', 429) : response(JSON.stringify({ value: [] }));
      }
      throw new Error('unexpected Azure API request ' + url);
    });
    const discovery = new AzureDiscovery(config());
    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(vmRequests).toBe(2);
    await discovery.close();
  });

  test('uses exponential retry delay and cancels an in-flight retry', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    let vmRequests = 0;
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/virtualMachines')) {
        vmRequests += 1;
        if (vmRequests === 1) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(new TextEncoder().encode('busy')); },
            cancel() { throw new Error('cancel failed'); },
          });
          return new Response(body, { status: 429, headers: {
            'x-ms-retry-after-ms': '-1', 'retry-after': 'not-a-date',
          } });
        }
        return response(JSON.stringify({ value: [] }));
      }
      throw new Error('unexpected Azure API request ' + url);
    });
    const retrying = new AzureDiscovery(config());
    await expect(retrying.read(signal())).resolves.toEqual([]);
    expect(vmRequests).toBe(2);
    await retrying.close();

    let retryStarted = false;
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/virtualMachines')) {
        retryStarted = true;
        return response('busy', 429, { 'retry-after': '30' });
      }
      throw new Error('unexpected Azure API request ' + url);
    });
    const discovery = new AzureDiscovery(config());
    const controller = new AbortController();
    const pending = discovery.read(controller.signal);
    await vi.waitFor(() => expect(retryStarted).toBe(true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(new Error('cancelled retry'));
    await expect(pending).rejects.toThrow('cancelled retry');
    await discovery.close();

    retryStarted = false;
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/virtualMachines')) {
        retryStarted = true;
        return response('busy', 429, { 'retry-after': '30' });
      }
      throw new Error('unexpected Azure API request ' + url);
    });
    const nullReasonController = new AbortController();
    const nullReasonDiscovery = new AzureDiscovery(config());
    const nullReasonPending = nullReasonDiscovery.read(nullReasonController.signal);
    await vi.waitFor(() => expect(retryStarted).toBe(true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    nullReasonController.abort(null);
    await expect(nullReasonPending).rejects.toThrow('Azure request was aborted');
    await nullReasonDiscovery.close();

    let powerStateRetryStarted = false;
    mockResponses((url) => {
      if (url.searchParams.get('statusOnly') === 'true') {
        powerStateRetryStarted = true;
        return response('busy', 429, { 'retry-after': '30' });
      }
      return response(JSON.stringify({ value: [] }));
    });
    const powerStateDiscovery = new AzureDiscovery(config());
    const readPowerStates = (powerStateDiscovery as unknown as {
      readPowerStates(signal: AbortSignal): Promise<Map<string, string>>;
    }).readPowerStates.bind(powerStateDiscovery);
    const powerStateController = new AbortController();
    const powerStatePending = readPowerStates(powerStateController.signal);
    await vi.waitFor(() => expect(powerStateRetryStarted).toBe(true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    powerStateController.abort(null);
    await expect(powerStatePending).rejects.toThrow('Azure request was aborted');
    await powerStateDiscovery.close();

    const preAborted = new AbortController();
    preAborted.abort(null);
    const alreadyAborted = new AzureDiscovery(config());
    await expect(alreadyAborted.read(preAborted.signal)).rejects.toThrow('Azure request was aborted');
    await alreadyAborted.close();
  });

  test('handles uniform scale sets, invalid scale set records, and invalid NIC origins', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    let sawExpandedUniformSet = false;
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [
        null,
        4,
        { name: 'missing-id' },
        { id: '/invalid/no-resource-group', name: 'missing-resource-group' },
        { id: '/subscriptions/s/resourceGroups', name: 'missing-resource-group-name' },
        {
          id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachineScaleSets/no-properties',
          name: 'no-properties',
        },
        {
          id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachineScaleSets/uniform',
          name: 'uniform', properties: { orchestrationMode: 'Uniform' },
        },
      ] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [
        {},
        { id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/no-properties' },
        { id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/no-instance-view', properties: {} },
        { id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/status', properties: {
          instanceView: { statuses: [{}, { code: 42 }, { code: 'Display/Running' }] },
        } },
      ] }));}
      if (url.pathname.endsWith('/virtualMachineScaleSets/uniform/virtualMachines')) {
        sawExpandedUniformSet = url.searchParams.get('$expand') === 'instanceView';
        return response(JSON.stringify({ value: [
          { id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/one', name: 'one' },
          { id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/missing-name' },
        ] }));
      }
      return response(JSON.stringify({ value: [] }));
    });
    const scaleSets = new AzureDiscovery(config());
    await expect(scaleSets.read(signal())).resolves.toEqual([]);
    expect(sawExpandedUniformSet).toBe(true);
    await scaleSets.close();

    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      return response(JSON.stringify({ value: [{
        id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/one', name: 'one',
        properties: { networkProfile: { networkInterfaces: [{ id: 'https://other.example/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic' }] } },
      }] }));
    });
    const invalidNic = new AzureDiscovery(config());
    await expect(invalidNic.read(signal())).rejects.toThrow('outside the configured cloud endpoint');
    await invalidNic.close();

    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/networkInterfaces/missing')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode('gone')); },
          cancel() { throw new Error('NIC response cancellation failed'); },
        });
        return new Response(body, { status: 404 });
      }
      return response(JSON.stringify({ value: [{
        id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/one', name: 'one',
        properties: { networkProfile: { networkInterfaces: [{ id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/missing' }] } },
      }] }));
    });
    const removedNic = new AzureDiscovery(config());
    await expect(removedNic.read(signal())).resolves.toEqual([]);
    await removedNic.close();
  });

  test('reports non-retryable ARM details and evicts failed NIC requests', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      return response('forbidden', 403);
    });
    const forbidden = new AzureDiscovery(config());
    await expect(forbidden.read(signal())).rejects.toThrow('HTTP 403 for /subscriptions/subscription%20one/providers/Microsoft.Compute/virtualMachines: forbidden');
    await forbidden.close();

    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.error(new Error('body read failed')); },
      });
      return new Response(body, { status: 400 });
    });
    const unreadableErrorBody = new AzureDiscovery(config());
    await expect(unreadableErrorBody.read(signal())).rejects.toThrow('HTTP 400 for /subscriptions/subscription%20one/providers/Microsoft.Compute/virtualMachines');
    await unreadableErrorBody.close();

    let nicRequests = 0;
    mockResponses((url) => {
      if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
      if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
      if (url.pathname.endsWith('/networkInterfaces/nic')) {
        nicRequests += 1;
        return response('unavailable', 400);
      }
      return response(JSON.stringify({ value: [{
        id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/one', name: 'one',
        properties: { networkProfile: { networkInterfaces: [{ id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic' }] } },
      }] }));
    });
    const failedNic = new AzureDiscovery(config());
    await expect(failedNic.read(signal())).rejects.toThrow('HTTP 400');
    await expect(failedNic.read(signal())).rejects.toThrow('HTTP 400');
    expect(nicRequests).toBe(2);
    await failedNic.close();
  });

  test('handles empty NICs, non-primary NICs, and IPv6 private addresses', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    const nicId = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic';
    const nicResponses = [
      {},
      { properties: { primary: 'yes' } },
      { properties: { primary: false, ipConfigurations: [] } },
      { properties: { primary: true, ipConfigurations: [
        { properties: null },
        { properties: { privateIPAddress: '2001:db8::5' } },
      ] } },
    ];
    for (const [index, nic] of nicResponses.entries()) {
      mockResponses((url) => {
        if (url.pathname.endsWith('/virtualMachineScaleSets')) {return response(JSON.stringify({ value: [] }));}
        if (url.searchParams.get('statusOnly') === 'true') {return response(JSON.stringify({ value: [] }));}
        if (url.pathname.endsWith('/networkInterfaces/nic')) {return response(JSON.stringify(nic));}
        return response(JSON.stringify({ value: [{
          id: `/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/vm-${index}`,
          name: `vm-${index}`,
          properties: { networkProfile: { networkInterfaces: [{ id: nicId }] } },
        }] }));
      });
      const discovery = new AzureDiscovery(config({ tenantId: undefined }));
      const groups = await discovery.read(signal());
      if (index < 3) {expect(groups).toEqual([]);}
      else {expect(groups[0]).toMatchObject({
        targets: ['[2001:db8::5]:9100'],
        labels: { __meta_azure_tenant_id: '' },
      });}
      await discovery.close();
    }
  });

  test('supports omitted OAuth and SDK tenant credentials in alternate clouds', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    mockResponses(() => response(JSON.stringify({ value: [] })));
    for (const overrides of [
      { authenticationMethod: 'OAuth', tenantId: undefined, clientId: undefined, clientSecret: undefined },
      { authenticationMethod: 'SDK', tenantId: undefined, environment: 'AzureChinaCloud' },
      { authenticationMethod: 'SDK', tenantId: undefined, environment: 'AzureUSGovernmentCloud' },
    ]) {
      const discovery = new AzureDiscovery(config(overrides));
      await expect(discovery.read(signal())).resolves.toEqual([]);
      await discovery.close();
    }
  });

  test('skips sparse scale set lists while mapping Azure resources', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    mockResponses(() => response(JSON.stringify({ value: [] })));
    const discovery = new AzureDiscovery(config());
    vi.spyOn(discovery as unknown as {
      listScaleSets(signal: AbortSignal): Promise<Record<string, unknown>[]>;
    }, 'listScaleSets').mockResolvedValue(new Array<Record<string, unknown>>(1));
    await expect(discovery.read(signal())).resolves.toEqual([]);
    await discovery.close();
  });

  test('runs Azure discovery validation and closes clients on failure', async () => {
    await expect(validateAzureSdConfig(config(), process.cwd())).resolves.toBeUndefined();
    await expect(validateAzureSdConfig(config({
      httpConfig: { basicAuth: { username: 'prometheus', passwordFile: '/missing/azure-password' } },
    }), process.cwd())).rejects.toThrow();
  });

  test('validates Azure HTTP settings and evicts the oldest cached network interface', async () => {
    await validateAzureSdConfig(config(), process.cwd());
    const discovery = new AzureDiscovery(config());
    await expect(discovery.validate()).resolves.toBeUndefined();
    await discovery.close();

    azureMock.getToken.mockResolvedValue({ token: 'token' });
    mockResponses(() => response(JSON.stringify({}))); 
    const cacheDiscovery = new AzureDiscovery(config());
    const internal = cacheDiscovery as unknown as {
      networkInterface(id: string, signal: AbortSignal): Promise<Record<string, unknown>>;
      networkInterfaceCache: Map<string, Promise<unknown>>;
    };
    const ids = Array.from({ length: 5_001 }, (_, index) =>
      `/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic-${index}`);
    await Promise.all(ids.map((id) => internal.networkInterface(id, signal())));
    expect(internal.networkInterfaceCache.size).toBe(5_000);
    const requestsBeforeEvictedLookup = request.mock.calls.length;
    await internal.networkInterface(ids[0]!, signal());
    expect(request.mock.calls.length).toBe(requestsBeforeEvictedLookup + 1);
    await cacheDiscovery.close();
  });

  test('preserves a replacement NIC request after an older request fails', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    let rejectFirst: ((reason: Error) => void) | undefined;
    let nicCalls = 0;
    mockResponses((url) => {
      if (url.pathname.endsWith('/networkInterfaces/nic')) {
        nicCalls += 1;
        if (nicCalls === 1) {return new Promise<Response>((_resolve, reject) => { rejectFirst = reject; });}
        return response(JSON.stringify({ id: 'new request' }));
      }
      throw new Error('unexpected Azure API request ' + url);
    });
    const discovery = new AzureDiscovery(config());
    const internal = discovery as unknown as {
      networkInterface(id: string, signal: AbortSignal): Promise<Record<string, unknown>>;
      networkInterfaceCache: Map<string, Promise<Record<string, unknown>>>;
    };
    const nicId = '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic';
    const oldRequest = internal.networkInterface(nicId, signal());
    await vi.waitFor(() => expect(rejectFirst).toBeTypeOf('function'));
    internal.networkInterfaceCache.delete(nicId.toLowerCase());
    const newRequest = internal.networkInterface(nicId, signal());
    await vi.waitFor(() => expect(internal.networkInterfaceCache.get(nicId.toLowerCase())).toBeDefined());
    const cachedReplacement = internal.networkInterfaceCache.get(nicId.toLowerCase());
    await expect(newRequest).resolves.toEqual({ id: 'new request' });
    rejectFirst?.(new Error('old request failed'));
    await expect(oldRequest).rejects.toThrow('old request failed');
    expect(internal.networkInterfaceCache.get(nicId.toLowerCase())).toBe(cachedReplacement);
    await discovery.close();
  });

  test('stops when the cache reports no oldest entry while over capacity', async () => {
    azureMock.getToken.mockResolvedValue({ token: 'token' });
    mockResponses(() => response(JSON.stringify({ id: 'network interface' })));
    const discovery = new AzureDiscovery(config());
    const deleteSpy = vi.fn();
    const cache = {
      size: 5_001,
      get: () => undefined,
      set: vi.fn(),
      delete: deleteSpy,
      keys: () => ({ next: () => ({ done: true, value: undefined }) }),
    };
    const internal = discovery as unknown as {
      networkInterface(id: string, signal: AbortSignal): Promise<Record<string, unknown>>;
      networkInterfaceCache: Map<string, Promise<Record<string, unknown>>>;
    };
    internal.networkInterfaceCache = cache as unknown as Map<string, Promise<Record<string, unknown>>>;
    await expect(internal.networkInterface(
      '/subscriptions/s/resourceGroups/r/providers/Microsoft.Network/networkInterfaces/nic', signal(),
    )).resolves.toMatchObject({ id: 'network interface' });
    expect(deleteSpy).not.toHaveBeenCalled();
    await discovery.close();
  });
});
