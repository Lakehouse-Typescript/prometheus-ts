import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const awsMock = vi.hoisted(() => ({
  send: vi.fn(),
  destroy: vi.fn(),
  constructorFailure: '',
}));

function commandClass(name: string): new (input: unknown) => { input: unknown } {
  const Command = class {
    readonly input: unknown;

    constructor(input: unknown) {
      this.input = input;
    }
  };
  Object.defineProperty(Command, 'name', { value: name });
  return Command;
}

function clientClass(service: string): new (...args: unknown[]) => {
  send(command: { input: unknown }): Promise<unknown>;
  destroy(): void;
} {
  return class {
    constructor() {
      if (awsMock.constructorFailure === service) {throw new Error(`${service} client construction failed`);}
    }

    async send(command: { input: unknown }): Promise<unknown> {
      return awsMock.send(service, (command as object).constructor.name, command.input);
    }

    destroy(): void {
      awsMock.destroy(service);
    }
  };
}

vi.mock('@aws-sdk/client-ec2', () => ({
  EC2Client: clientClass('ec2'),
  DescribeAvailabilityZonesCommand: commandClass('DescribeAvailabilityZonesCommand'),
  DescribeInstancesCommand: commandClass('DescribeInstancesCommand'),
  DescribeNetworkInterfacesCommand: commandClass('DescribeNetworkInterfacesCommand'),
}));

vi.mock('@aws-sdk/client-ecs', () => ({
  ECSClient: clientClass('ecs'),
  DescribeClustersCommand: commandClass('DescribeClustersCommand'),
  DescribeContainerInstancesCommand: commandClass('DescribeContainerInstancesCommand'),
  DescribeServicesCommand: commandClass('DescribeServicesCommand'),
  DescribeTasksCommand: commandClass('DescribeTasksCommand'),
  ListClustersCommand: commandClass('ListClustersCommand'),
  ListServicesCommand: commandClass('ListServicesCommand'),
  ListTasksCommand: commandClass('ListTasksCommand'),
}));

vi.mock('@aws-sdk/client-elasticache', () => ({
  ElastiCacheClient: clientClass('elasticache'),
  DescribeCacheClustersCommand: commandClass('DescribeCacheClustersCommand'),
  DescribeServerlessCachesCommand: commandClass('DescribeServerlessCachesCommand'),
  ListTagsForResourceCommand: commandClass('ListTagsForResourceCommand'),
}));

vi.mock('@aws-sdk/client-lightsail', () => ({
  LightsailClient: clientClass('lightsail'),
  GetInstancesCommand: commandClass('GetInstancesCommand'),
}));

vi.mock('@aws-sdk/client-kafka', () => ({
  KafkaClient: clientClass('msk'),
  DescribeClusterV2Command: commandClass('DescribeClusterV2Command'),
  ListClustersV2Command: commandClass('ListClustersV2Command'),
  ListNodesCommand: commandClass('ListNodesCommand'),
}));

vi.mock('@aws-sdk/client-mq', () => ({
  MqClient: clientClass('mq'),
  DescribeBrokerCommand: commandClass('DescribeBrokerCommand'),
  ListBrokersCommand: commandClass('ListBrokersCommand'),
}));

vi.mock('@aws-sdk/client-rds', () => ({
  RDSClient: clientClass('rds'),
  DescribeDBClustersCommand: commandClass('DescribeDBClustersCommand'),
  DescribeDBInstancesCommand: commandClass('DescribeDBInstancesCommand'),
}));

import { Ec2Discovery, validateEc2SdConfig } from '../src/discovery/ec2.js';
import { EcsDiscovery, validateEcsSdConfig } from '../src/discovery/ecs.js';
import { ElasticacheDiscovery, validateElasticacheSdConfig } from '../src/discovery/elasticache.js';
import { LightsailDiscovery } from '../src/discovery/lightsail.js';
import { MqDiscovery, validateMqSdConfig } from '../src/discovery/mq.js';
import { MskDiscovery } from '../src/discovery/msk.js';
import { RdsDiscovery } from '../src/discovery/rds.js';
import * as awsRuntimeModule from '../src/discovery/aws.js';

function runtime(): any {
  return {
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'secret' },
    requestHandler: {},
    httpClient: { close: vi.fn(async () => undefined) },
    close: vi.fn(async () => undefined),
  };
}

function sdkMock(clientName: string, service: string, commandNames: readonly string[]): Record<string, unknown> {
  return Object.fromEntries([
    [clientName, clientClass(service)],
    ...commandNames.map((name) => [name, commandClass(name)]),
  ]);
}

const ec2SdkMock = sdkMock('EC2Client', 'ec2', [
  'DescribeAvailabilityZonesCommand', 'DescribeInstancesCommand', 'DescribeNetworkInterfacesCommand',
]);
const ecsSdkMock = sdkMock('ECSClient', 'ecs', [
  'DescribeClustersCommand', 'DescribeContainerInstancesCommand', 'DescribeServicesCommand',
  'DescribeTasksCommand', 'ListClustersCommand', 'ListServicesCommand', 'ListTasksCommand',
]);
const discoverySdkMocks = new Map<unknown, Record<string, unknown>>([
  [Ec2Discovery, ec2SdkMock],
  [EcsDiscovery, ecsSdkMock],
  [ElasticacheDiscovery, sdkMock('ElastiCacheClient', 'elasticache', [
    'DescribeCacheClustersCommand', 'DescribeServerlessCachesCommand', 'ListTagsForResourceCommand',
  ])],
  [LightsailDiscovery, sdkMock('LightsailClient', 'lightsail', ['GetInstancesCommand'])],
  [MskDiscovery, sdkMock('KafkaClient', 'msk', [
    'DescribeClusterV2Command', 'ListClustersV2Command', 'ListNodesCommand',
  ])],
  [MqDiscovery, sdkMock('MqClient', 'mq', ['DescribeBrokerCommand', 'ListBrokersCommand'])],
  [RdsDiscovery, sdkMock('RDSClient', 'rds', ['DescribeDBClustersCommand', 'DescribeDBInstancesCommand'])],
]);

function createDiscovery(Discovery: unknown, config: Record<string, unknown>): any {
  const sdk = discoverySdkMocks.get(Discovery);
  if (!sdk) {throw new TypeError('Unsupported discovery SDK fixture');}
  return Discovery === EcsDiscovery
    ? new (Discovery as any)(config, runtime(), sdk, ec2SdkMock)
    : new (Discovery as any)(config, runtime(), sdk);
}

const signal = (): AbortSignal => new AbortController().signal;

beforeEach(() => {
  awsMock.send.mockReset();
  awsMock.destroy.mockReset();
  awsMock.constructorFailure = '';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AWS discovery response mapping', () => {
  test.each([
    { provider: RdsDiscovery, command: 'DescribeDBClustersCommand',
      clusters: [],
      message: 'RDS DescribeDBClusters returned a repeated marker' },
    { provider: RdsDiscovery, command: 'DescribeDBClustersCommand',
      clusters: ['database'], message: 'repeated marker for database' },
    { provider: RdsDiscovery, command: 'DescribeDBInstancesCommand',
      clusters: ['database'], message: 'repeated marker for database' },
    { provider: MskDiscovery, command: 'ListClustersV2Command',
      clusters: [],
      message: 'MSK ListClustersV2 returned a repeated pagination token' },
    { provider: MskDiscovery, command: 'ListNodesCommand',
      clusters: ['database'],
      message: 'MSK ListNodes returned a repeated pagination token' },
    { provider: MqDiscovery, command: 'ListBrokersCommand',
      clusters: [],
      message: 'MQ ListBrokers returned a repeated pagination token' },
  ])('stops repeated pagination for $command ($clusters)', async (scenario) => {
    let repeatedCalls = 0;
    awsMock.send.mockImplementation(async (
      _service: string, command: string,
    ) => {
      if (command === scenario.command) {
        repeatedCalls += 1;
        return { Marker: 'repeat', NextToken: 'repeat' };
      }
      if (command === 'DescribeDBClustersCommand') {
        return { DBClusters: [{
          DBClusterArn: 'arn:cluster:database',
          DBClusterIdentifier: 'database',
        }] };
      }
      if (command === 'DescribeClusterV2Command') {
        return { ClusterInfo: {
          ClusterArn: 'database', ClusterType: 'PROVISIONED',
        } };
      }
      throw new Error('unexpected command ' + command);
    });
    const discovery = createDiscovery(scenario.provider, {
      region: 'us-east-1', port: 9100, requestConcurrency: 1,
      clusters: scenario.clusters, filters: [],
    });
    try {
      await expect(discovery.read(signal())).rejects.toThrow(scenario.message);
      expect(repeatedCalls).toBe(2);
    } finally {
      await discovery.close();
    }
  });

  test('maps EC2 instance networking, availability zones, tags, and skips unusable instances', async () => {
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeAvailabilityZonesCommand') {
        return { AvailabilityZones: [{ ZoneName: 'us-east-1a', ZoneId: 'use1-az1' }, {}, { ZoneName: 'us-east-1b' }] };
      }
      return { Reservations: [
        {
          OwnerId: '123456789012',
          Instances: [
            {
              InstanceId: 'i-1', PrivateIpAddress: '192.0.2.3', PublicIpAddress: '198.51.100.3',
              PublicDnsName: 'host.example', PrivateDnsName: 'internal.example', Platform: 'windows',
              ImageId: 'ami-1', InstanceType: 'm7.large', InstanceLifecycle: 'spot', Architecture: 'arm64',
              State: { Name: 'running' }, Placement: { AvailabilityZone: 'us-east-1a' }, VpcId: 'vpc-1',
              SubnetId: 'subnet-primary', Tags: [{ Key: 'team/name', Value: 'metrics' }, { Key: 'empty' }],
              NetworkInterfaces: [
                { SubnetId: 'subnet-a', Attachment: { DeviceIndex: 0 }, Ipv6Addresses: [{ Ipv6Address: '2001:db8::1', IsPrimaryIpv6: true }] },
                { SubnetId: 'subnet-b', Attachment: { DeviceIndex: 1 }, Ipv6Addresses: [{ Ipv6Address: '2001:db8::2', IsPrimaryIpv6: true }] },
              ],
            },
            { InstanceId: 'i-no-address' },
          ],
        },
      ] };
    });
    const discovery = createDiscovery(Ec2Discovery, {
      region: 'us-east-1', port: 9100, filters: [{ name: 'state', values: ['running'] }], endpoint: undefined,
    });

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      targets: ['192.0.2.3:9100'],
      labels: {
        __meta_ec2_region: 'us-east-1', __meta_ec2_owner_id: '123456789012',
        __meta_ec2_availability_zone_id: 'use1-az1', __meta_ec2_ipv6_addresses: ',2001:db8::1,2001:db8::2,',
        __meta_ec2_primary_ipv6_addresses: ',2001:db8::1,2001:db8::2,', __meta_ec2_subnet_id: ',subnet-a,subnet-b,',
        __meta_ec2_tag_team_name: 'metrics',
      },
    });
    await expect(discovery.read(signal())).resolves.toHaveLength(1);
    await discovery.close();
    expect(awsMock.destroy).toHaveBeenCalledWith('ec2');
  });

  test('maps IPv6-only EC2 instances and sparse network metadata', async () => {
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeAvailabilityZonesCommand') {return {};}
      return { Reservations: [{ Instances: [
        {
          InstanceId: 'private-only', PrivateIpAddress: '192.0.2.10',
          Tags: [{ Value: 'missing-key' }, { Key: 'missing-value' }],
        },
        {
          InstanceId: 'vpc-without-interfaces', PrivateIpAddress: '192.0.2.11', VpcId: 'vpc-empty',
          Placement: { AvailabilityZone: 'zone-not-listed' },
        },
        {
          InstanceId: 'ipv6-only', VpcId: 'vpc-six',
          NetworkInterfaces: [
            { Ipv6Addresses: [{ Ipv6Address: '2001:db8::skip' }] },
            { SubnetId: 'subnet-empty' },
            { SubnetId: 'subnet-a', Ipv6Addresses: [
              {},
              { Ipv6Address: '2001:db8::a11', IsPrimaryIpv6: false },
              { Ipv6Address: '2001:db8::a12', IsPrimaryIpv6: true, Attachment: {} },
              { Ipv6Address: '2001:db8::a13', IsPrimaryIpv6: true, Attachment: { DeviceIndex: -1 } },
            ] },
            { SubnetId: 'subnet-a' },
          ],
          Tags: [{}],
        },
      ] }] };
    });
    const discovery = createDiscovery(Ec2Discovery, { region: 'us-east-1', port: 9100, filters: [] });

    const groups = await discovery.read(signal());

    expect(groups.map((group: any) => group.targets[0])).toEqual([
      '192.0.2.10:9100', '192.0.2.11:9100', '[2001:db8::a11]:9100',
    ]);
    expect(groups[1]?.labels).toMatchObject({ __meta_ec2_availability_zone_id: '', __meta_ec2_subnet_id: ',,' });
    expect(groups[2]?.labels).toMatchObject({
      __meta_ec2_default_ipv6_address: '2001:db8::a11',
      __meta_ec2_ipv6_addresses: ',2001:db8::a11,2001:db8::a12,2001:db8::a13,',
      __meta_ec2_subnet_id: ',subnet-empty,subnet-a,',
    });
    await discovery.close();
  });

  test('contains availability-zone lookup failures and respects aborts', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeAvailabilityZonesCommand') {throw 'zone metadata unavailable';}
      return { Reservations: [{}] };
    });
    const discovery = createDiscovery(Ec2Discovery, { region: 'us-east-1', port: 9100, filters: [] });
    await expect(discovery.read(signal())).resolves.toEqual([]);
    await expect(discovery.read(signal())).resolves.toEqual([]);
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(expect.stringContaining('zone metadata unavailable'));
    await discovery.close();

    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeAvailabilityZonesCommand') {throw new Error('zone API failed');}
      return { Reservations: [{}] };
    });
    const errorDiscovery = createDiscovery(Ec2Discovery, { region: 'us-east-1', port: 9100, filters: [] });
    await expect(errorDiscovery.read(signal())).resolves.toEqual([]);
    expect(write).toHaveBeenCalledTimes(2);
    await errorDiscovery.close();

    const controller = new AbortController();
    const abortReason = new Error('stop zone lookup');
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeAvailabilityZonesCommand') {
        controller.abort(abortReason);
        throw abortReason;
      }
      return {};
    });
    const abortedDiscovery = createDiscovery(Ec2Discovery, { region: 'us-east-1', port: 9100, filters: [] });
    await expect(abortedDiscovery.read(controller.signal)).rejects.toBe(abortReason);
    await abortedDiscovery.close();
  });

  test('paginates EC2 reservations and rejects repeated next tokens', async () => {
    let page = 0;
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeAvailabilityZonesCommand') {return { AvailabilityZones: [] };}
      page += 1;
      return {
        Reservations: [{ Instances: [{ PrivateIpAddress: `192.0.2.${page}` }] }],
        ...(page === 1 ? { NextToken: 'next' } : {}),
      };
    });
    const discovery = createDiscovery(Ec2Discovery, { region: 'us-east-1', port: 9100, filters: [] });
    await expect(discovery.read(signal())).resolves.toMatchObject([
      { targets: ['192.0.2.1:9100'] }, { targets: ['192.0.2.2:9100'] },
    ]);
    await discovery.close();

    page = 0;
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeAvailabilityZonesCommand') {return {};}
      page += 1;
      return { NextToken: 'repeated' };
    });
    const repeated = createDiscovery(Ec2Discovery, { region: 'us-east-1', port: 9100, filters: [] });
    await expect(repeated.read(signal())).rejects.toThrow('repeated pagination token');
    await repeated.close();
  });

  test('creates EC2 clients safely and delegates configuration validation', async () => {
    const activeRuntime = runtime();
    vi.spyOn(awsRuntimeModule, 'createAwsRuntime').mockResolvedValue(activeRuntime);
    const discovery = await Ec2Discovery.create({ region: 'us-east-1', endpoint: 'http://localhost' } as never, '/tmp');
    await discovery.close();
    expect(activeRuntime.close).toHaveBeenCalledOnce();
    expect(awsMock.destroy).toHaveBeenCalledWith('ec2');

    const failedRuntime = runtime();
    vi.spyOn(awsRuntimeModule, 'createAwsRuntime').mockResolvedValue(failedRuntime);
    awsMock.constructorFailure = 'ec2';
    await expect(Ec2Discovery.create({ region: 'us-east-1' } as never, '/tmp'))
      .rejects.toThrow('ec2 client construction failed');
    expect(failedRuntime.close).toHaveBeenCalledOnce();

    const config = { region: 'us-east-1' } as never;
    const validate = vi.spyOn(awsRuntimeModule, 'validateAwsSdConfig').mockResolvedValue(undefined);
    await expect(validateEc2SdConfig(config, '/tmp')).resolves.toBeUndefined();
    expect(validate).toHaveBeenCalledWith(config, '/tmp');
  });

  test('enriches awsvpc and bridge ECS tasks from services, ENIs, and EC2 instances', async () => {
    awsMock.send.mockImplementation(async (service: string, command: string) => {
      if (service === 'ecs') {
        switch (command) {
          case 'ListClustersCommand': return { clusterArns: ['arn:cluster:prod'] };
          case 'DescribeClustersCommand': return { clusters: [{ clusterArn: 'arn:cluster:prod', clusterName: 'prod', status: 'ACTIVE', tags: [{ key: 'team/name', value: 'platform' }] }] };
          case 'ListServicesCommand': return { serviceArns: ['arn:service:api'] };
          case 'ListTasksCommand': return { taskArns: ['arn:task:one', 'arn:task:two'] };
          case 'DescribeServicesCommand': return { services: [{ serviceName: 'api', serviceArn: 'arn:service:api', status: 'ACTIVE', tags: [{ key: 'owner', value: 'runtime' }] }] };
          case 'DescribeTasksCommand': return { tasks: [
            {
              taskArn: 'arn:task:one', taskDefinitionArn: 'arn:definition:api', group: 'service:api', launchType: 'FARGATE',
              healthStatus: 'HEALTHY', desiredStatus: 'RUNNING', lastStatus: 'RUNNING', platformFamily: 'Linux',
              platformVersion: '1.4.0', availabilityZone: 'us-east-1a', tags: [{ key: 'build/id', value: '42' }],
              attachments: [{ type: 'ElasticNetworkInterface', details: [
                { name: 'privateIPv4Address', value: '10.0.0.8' }, { name: 'subnetId', value: 'subnet-a' },
                { name: 'networkInterfaceId', value: 'eni-1' },
              ] }],
            },
            { taskArn: 'arn:task:two', group: 'family:worker', containerInstanceArn: 'arn:container:one' },
          ] };
          case 'DescribeContainerInstancesCommand': return { containerInstances: [{ containerInstanceArn: 'arn:container:one', ec2InstanceId: 'i-2' }] };
          default: throw new Error('unexpected ECS command ' + command);
        }
      }
      if (command === 'DescribeNetworkInterfacesCommand') {
        return { NetworkInterfaces: [{ NetworkInterfaceId: 'eni-1', Association: { PublicIp: '198.51.100.8' } }] };
      }
      return { Reservations: [{ Instances: [{
        InstanceId: 'i-2', PrivateIpAddress: '10.0.0.9', PublicIpAddress: '198.51.100.9', SubnetId: 'subnet-b',
        InstanceType: 'm6i.large', Tags: [{ Key: 'role', Value: 'worker' }],
      }] }] };
    });
    const discovery = createDiscovery(EcsDiscovery, {
      region: 'us-east-1', clusters: [], requestConcurrency: 2, port: 9100,
    });

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      targets: ['10.0.0.8:9100'],
      labels: {
        __meta_ecs_network_mode: 'awsvpc', __meta_ecs_public_ip: '198.51.100.8',
        __meta_ecs_service_arn: 'arn:service:api', __meta_ecs_tag_cluster_team_name: 'platform',
        __meta_ecs_tag_service_owner: 'runtime', __meta_ecs_tag_task_build_id: '42', __meta_ecs_subnet_id: 'subnet-a',
      },
    });
    expect(groups[1]).toMatchObject({
      targets: ['10.0.0.9:9100'],
      labels: {
        __meta_ecs_network_mode: 'bridge', __meta_ecs_ec2_instance_id: 'i-2',
        __meta_ecs_ec2_instance_type: 'm6i.large', __meta_ecs_public_ip: '198.51.100.9',
        __meta_ecs_tag_ec2_role: 'worker',
      },
    });
    await discovery.close();
  });

  test('maps paginated ECS inventories with sparse optional metadata', async () => {
    const clusterPage = { count: 0 };
    const servicePages = new Map<string, number>();
    const taskPages = new Map<string, number>();
    const networkPage = { count: 0 };
    const instancePages = new Map<string, number>();
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      switch (command) {
        case 'ListClustersCommand':
          clusterPage.count += 1;
          return clusterPage.count === 1
            ? { clusterArns: ['arn:cluster:a'], nextToken: 'cluster-page-2' }
            : { clusterArns: ['arn:cluster:b', 'arn:cluster:c', 'arn:cluster:d'] };
        case 'DescribeClustersCommand':
          return { clusters: [
            {
              clusterArn: 'arn:cluster:a',
              tags: [{ key: 'team/name', value: 'runtime' }, { key: 'missing-value' }, { value: 'missing-key' }],
            },
            {},
          ] };
        case 'ListServicesCommand': {
          if (input.cluster === 'arn:cluster:b') {return { serviceArns: ['arn:service:empty-response'] };}
          if (input.cluster !== 'arn:cluster:a') {return {};}
          const page = (servicePages.get(input.cluster) ?? 0) + 1;
          servicePages.set(input.cluster, page);
          return page === 1
            ? { serviceArns: ['arn:service:partial'], nextToken: 'service-page-2' }
            : { serviceArns: ['arn:service:without-name'] };
        }
        case 'ListTasksCommand': {
          if (input.cluster === 'arn:cluster:b') {return { taskArns: ['task-bridge', 'task-missing-host'] };}
          if (input.cluster === 'arn:cluster:c') {return { taskArns: ['task-container-no-response'] };}
          if (input.cluster === 'arn:cluster:d') {return { taskArns: ['task-no-description'] };}
          const page = (taskPages.get(input.cluster) ?? 0) + 1;
          taskPages.set(input.cluster, page);
          return page === 1
            ? { taskArns: ['task-awsvpc'], nextToken: 'task-page-2' }
            : { taskArns: ['task-empty-address', 'task-no-network', 'task-awsvpc-no-map', 'task-bridge-no-map', 'task-empty-details'] };
        }
        case 'DescribeServicesCommand':
          if (input.cluster === 'arn:cluster:b') {return {};}
          return { services: [
            { serviceName: 'partial', tags: [{ key: 'owner/name', value: 'platform' }, { value: 'missing-key' }, { key: 'missing-value' }] },
            {},
          ] };
        case 'DescribeTasksCommand':
          if (input.cluster === 'arn:cluster:d') {return {};}
          if (input.cluster === 'arn:cluster:c') {
            return { tasks: [{ taskArn: 'task-container-no-response', containerInstanceArn: 'ci-no-response' }] };
          }
          return input.cluster === 'arn:cluster:a'
            ? { tasks: [
              {
                taskArn: 'task-awsvpc', group: 'service:partial', containerInstanceArn: 'ci-awsvpc',
                launchType: 'FARGATE', platformFamily: 'Linux',
                attachments: [{ type: 'ElasticNetworkInterface', details: [
                  { name: 'privateIPv4Address', value: '2001:db8::8' },
                  { name: 'subnetId', value: '' },
                  { name: 'networkInterfaceId', value: 'eni-public' },
                ] }],
                tags: [{ key: 'build/id', value: '42' }, { key: 'no-value' }, { value: 'no-key' }],
              },
              {
                taskArn: 'task-empty-address', group: 'service:missing',
                attachments: [{ type: 'ElasticNetworkInterface', details: [
                  { name: 'privateIPv4Address', value: '' }, { name: 'subnetId', value: '' },
                  { name: 'networkInterfaceId', value: 'eni-unmapped' },
                ] }],
              },
              {
                taskArn: 'task-awsvpc-no-map', containerInstanceArn: 'ci-unknown',
                attachments: [{ type: 'ElasticNetworkInterface', details: [
                  { name: 'privateIPv4Address', value: '2001:db8::9' },
                ] }],
              },
              { taskArn: 'task-bridge-no-map', containerInstanceArn: 'ci-unknown' },
              { taskArn: 'task-empty-details', attachments: [{ type: 'ElasticNetworkInterface' }] },
              { taskArn: 'task-no-network' },
            ] }
            : { tasks: [
              { taskArn: 'task-bridge', group: 'service:missing', containerInstanceArn: 'ci-empty' },
              { taskArn: 'task-missing-host', containerInstanceArn: 'ci-missing' },
            ] };
        case 'DescribeContainerInstancesCommand':
          if (input.cluster === 'arn:cluster:c') {return {};}
          return input.cluster === 'arn:cluster:a'
            ? { containerInstances: [{ containerInstanceArn: 'ci-awsvpc', ec2InstanceId: 'i-full' }] }
            : { containerInstances: [
              { containerInstanceArn: 'ci-empty', ec2InstanceId: 'i-empty' },
              { containerInstanceArn: 'ci-missing', ec2InstanceId: 'i-missing' },
              { containerInstanceArn: 'ci-without-id' },
            ] };
        case 'DescribeNetworkInterfacesCommand':
          networkPage.count += 1;
          return networkPage.count === 1
            ? {
              NetworkInterfaces: [
                { NetworkInterfaceId: 'eni-public', Association: { PublicIp: '198.51.100.8' } },
                { Association: { PublicIp: '198.51.100.9' } },
              ],
              NextToken: 'network-page-2',
            }
            : {};
        case 'DescribeInstancesCommand': {
          const key = [...input.InstanceIds].sort().join(',');
          const page = (instancePages.get(key) ?? 0) + 1;
          instancePages.set(key, page);
          if (input.InstanceIds.includes('i-full')) {
            return page === 1
              ? {
                Reservations: [{ Instances: [{
                  InstanceId: 'i-full', PrivateIpAddress: '10.0.0.8', PublicIpAddress: '198.51.100.8',
                  SubnetId: 'subnet-full', InstanceType: 'm7.large', Tags: [
                    { Key: 'role/name', Value: 'worker' }, { Key: 'missing-value' }, { Value: 'missing-key' },
                  ],
                }] }],
                NextToken: 'instance-page-2',
              }
              : {};
          }
          return { Reservations: [
            {},
            { Instances: [
              { InstanceId: 'i-empty', PrivateIpAddress: '10.0.0.9' },
              { InstanceId: 'i-missing-private' },
              { PrivateIpAddress: '10.0.0.10' },
            ] },
          ] };
        }
        default:
          throw new Error(`unexpected ECS mapping command ${command}`);
      }
    });
    const discovery = createDiscovery(EcsDiscovery, {
      region: 'us-east-1', clusters: [], requestConcurrency: 2, port: 9100,
    });

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(3);
    expect(groups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        targets: ['[2001:db8::8]:9100'],
        labels: expect.objectContaining({
          __meta_ecs_service: 'partial', __meta_ecs_tag_cluster_team_name: 'runtime',
          __meta_ecs_tag_service_owner_name: 'platform', __meta_ecs_tag_task_build_id: '42',
          __meta_ecs_tag_ec2_role_name: 'worker', __meta_ecs_public_ip: '198.51.100.8',
        }),
      }),
      expect.objectContaining({
        targets: ['10.0.0.9:9100'],
        labels: expect.objectContaining({ __meta_ecs_network_mode: 'bridge', __meta_ecs_ec2_instance_id: 'i-empty' }),
      }),
    ]));
    await discovery.close();
  });

  test('handles empty ECS inventories and delegates client creation and config validation', async () => {
    awsMock.send.mockResolvedValue({});
    const explicit = createDiscovery(EcsDiscovery, {
      region: 'us-east-1', clusters: ['arn:cluster:empty'], requestConcurrency: 1, port: 9100,
    });
    await expect(explicit.read(signal())).resolves.toEqual([]);
    expect(awsMock.send).not.toHaveBeenCalledWith('ecs', 'ListClustersCommand', expect.anything());
    await explicit.close();

    const empty = createDiscovery(EcsDiscovery, { region: 'us-east-1', clusters: [], requestConcurrency: 1, port: 9100 });
    await expect(empty.read(signal())).resolves.toEqual([]);
    await empty.close();

    const activeRuntime = runtime();
    vi.spyOn(awsRuntimeModule, 'createAwsRuntime').mockResolvedValue(activeRuntime);
    const created = await EcsDiscovery.create({
      region: 'us-east-1', endpoint: 'http://localhost', clusters: [], requestConcurrency: 1, port: 9100,
    } as never, '/tmp');
    await created.close();
    expect(activeRuntime.close).toHaveBeenCalledOnce();
    expect(awsMock.destroy).toHaveBeenCalledWith('ecs');
    expect(awsMock.destroy).toHaveBeenCalledWith('ec2');

    const failedRuntime = runtime();
    vi.spyOn(awsRuntimeModule, 'createAwsRuntime').mockResolvedValue(failedRuntime);
    awsMock.constructorFailure = 'ecs';
    await expect(EcsDiscovery.create({ region: 'us-east-1' } as never, '/tmp'))
      .rejects.toThrow('ecs client construction failed');
    expect(failedRuntime.close).toHaveBeenCalledOnce();

    const config = { region: 'us-east-1' } as never;
    const validate = vi.spyOn(awsRuntimeModule, 'validateAwsSdConfig').mockResolvedValue(undefined);
    await expect(validateEcsSdConfig(config, '/tmp')).resolves.toBeUndefined();
    expect(validate).toHaveBeenCalledWith(config, '/tmp');
  });

  test('rejects repeated ECS pagination tokens and stops concurrent work after failures', async () => {
    const repeatedCases = [
      {
        command: 'ListClustersCommand', configClusters: [],
        response: { clusterArns: ['arn:cluster:one'], nextToken: 'repeat' },
      },
      {
        command: 'ListServicesCommand', configClusters: ['arn:cluster:one'],
        response: { serviceArns: [], nextToken: 'repeat' },
      },
      {
        command: 'ListTasksCommand', configClusters: ['arn:cluster:one'],
        response: { taskArns: [], nextToken: 'repeat' },
      },
      {
        command: 'DescribeNetworkInterfacesCommand', configClusters: ['arn:cluster:one'],
        response: { NetworkInterfaces: [], NextToken: 'repeat' },
        tasks: [{ taskArn: 'task-eni', attachments: [{ type: 'ElasticNetworkInterface', details: [
          { name: 'networkInterfaceId', value: 'eni-repeat' },
        ] }] }],
      },
      {
        command: 'DescribeInstancesCommand', configClusters: ['arn:cluster:one'],
        response: { Reservations: [], NextToken: 'repeat' },
        tasks: [{ taskArn: 'task-ec2', containerInstanceArn: 'ci-repeat' }],
        containerInstances: [{ containerInstanceArn: 'ci-repeat', ec2InstanceId: 'i-repeat' }],
      },
    ] as const;

    for (const scenario of repeatedCases) {
      let repeatedCalls = 0;
      awsMock.send.mockImplementation(async (_service: string, command: string) => {
        if (command === scenario.command) {
          repeatedCalls += 1;
          return scenario.response;
        }
        if (command === 'ListTasksCommand') {return 'tasks' in scenario ? { taskArns: ['task'] } : {};}
        if (command === 'DescribeTasksCommand') {return { tasks: scenario.tasks ?? [] };}
        if (command === 'DescribeContainerInstancesCommand') {return { containerInstances: scenario.containerInstances ?? [] };}
        return {};
      });
      const discovery = createDiscovery(EcsDiscovery, {
        region: 'us-east-1', clusters: [...scenario.configClusters], requestConcurrency: 1, port: 9100,
      });
      await expect(discovery.read(signal()), scenario.command).rejects.toThrow('repeated');
      expect(repeatedCalls).toBe(2);
      await discovery.close();
    }

    const failure = new Error('service request failed');
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      if (command === 'ListServicesCommand' && input.cluster === 'arn:cluster:failed') {throw failure;}
      return {};
    });
    const failed = createDiscovery(EcsDiscovery, {
      region: 'us-east-1', clusters: ['arn:cluster:failed', 'arn:cluster:ok'], requestConcurrency: 2, port: 9100,
    });
    await expect(failed.read(signal())).rejects.toBe(failure);
    await failed.close();
  });

  test('maps node and serverless ElastiCache targets with scoped tags', async () => {
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      switch (command) {
        case 'DescribeServerlessCachesCommand':
          return { ServerlessCaches: [{
            ARN: 'arn:aws:elasticache:us-east-1:1:serverlesscache:cache-one', ServerlessCacheName: input.ServerlessCacheName,
            Status: 'available', Engine: 'redis', FullEngineVersion: '7.1.0', MajorEngineVersion: '7',
            Description: 'shared cache', CreateTime: new Date('2025-01-01T00:00:00.000Z'), KmsKeyId: 'kms-1',
            SnapshotRetentionLimit: 7, Endpoint: { Address: 'cache.example', Port: 6379 },
            ReaderEndpoint: { Address: 'reader.example', Port: 6380 }, SecurityGroupIds: ['sg-1'], SubnetIds: ['subnet-1'],
            CacheUsageLimits: { DataStorage: { Minimum: 1, Maximum: 5, Unit: 'GB' }, ECPUPerSecond: { Minimum: 10, Maximum: 20 } },
          }] };
        case 'DescribeCacheClustersCommand':
          return { CacheClusters: [{
            ARN: 'arn:aws:elasticache:us-east-1:1:cachecluster:cache-node', CacheClusterId: 'cache-node', CacheClusterStatus: 'available',
            Engine: 'memcached', EngineVersion: '1.6', CacheNodeType: 'cache.t3.small', AtRestEncryptionEnabled: true,
            AuthTokenEnabled: false, AutoMinorVersionUpgrade: true, NumCacheNodes: 1, SnapshotRetentionLimit: 3,
            SecurityGroups: [{ SecurityGroupId: 'sg-2', Status: 'active' }],
            PendingModifiedValues: { CacheNodeType: 'cache.t3.medium' },
            LogDeliveryConfigurations: [{
              LogType: 'slow-log', DestinationDetails: {
                CloudWatchLogsDetails: { LogGroup: '/cache/slow' },
              },
            }],
            Tags: [], CacheNodes: [
              { CacheNodeId: '0001', CacheNodeStatus: 'available', CustomerAvailabilityZone: 'us-east-1a', Endpoint: { Address: '2001:db8::10', Port: 11211 } },
              { CacheNodeId: '0002' },
            ],
          }] };
        default:
          return { TagList: [{ Key: 'team/name', Value: input.ResourceName.includes('serverless') ? 'platform' : 'data' }, { Key: 'bad' }] };
      }
    });
    const discovery = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 3,
      clusters: ['arn:aws:elasticache:us-east-1:1:serverlesscache:cache-one', 'cache-node', 'arn:invalid:shape'],
    });

    const groups = await discovery.read(signal());
    const serverlessPrefix = '__meta_elasticache_serverless_cache_';
    const clusterPrefix = '__meta_elasticache_cache_cluster_';

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      targets: ['cache.example:6379'],
      labels: {
        __meta_elasticache_deployment_option: 'serverless', __meta_elasticache_serverless_cache_name: 'cache-one',
        __meta_elasticache_serverless_cache_cache_usage_limit_data_storage_maximum: '5',
        __meta_elasticache_serverless_cache_cache_usage_limit_data_storagemaximum: '5',
        [serverlessPrefix + 'cache_usage_limit_ecpu_per_secondmaximum']:
          '20',
        __meta_elasticache_serverless_cache_tag_team_name: 'platform',
      },
    });
    expect(groups[1]).toMatchObject({
      targets: ['[2001:db8::10]:11211'],
      labels: {
        __meta_elasticache_deployment_option: 'node', __meta_elasticache_cache_cluster_cache_cluster_id: 'cache-node',
        __meta_elasticache_cache_cluster_security_group_membership_id_0: 'sg-2',
        [clusterPrefix + 'pending_modified_values_cache_node_type']:
          'cache.t3.medium',
        [clusterPrefix + 'log_delivery_configuration_log_group_0']:
          '/cache/slow',
        __meta_elasticache_cache_cluster_tag_team_name: 'data',
      },
    });
    await discovery.close();
  });

  test('paginates ElastiCache listings and resolves both cache ARN resource types', async () => {
    const seen: Array<{ command: string; input: any }> = [];
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      seen.push({ command, input });
      if (command === 'DescribeServerlessCachesCommand') {
        if (input.ServerlessCacheName) {return { ServerlessCaches: [{
          ARN: `arn:aws:elasticache:us-east-1:1:serverlesscache:${input.ServerlessCacheName}`,
          ServerlessCacheName: input.ServerlessCacheName,
        }] };}
        if (!input.NextToken) {return {
          ServerlessCaches: [{ ARN: 'arn:aws:elasticache:us-east-1:1:serverlesscache:listed-one', Endpoint: { Address: 'cache-one', Port: 6379 } }],
          NextToken: 'serverless-next',
        };}
        return { ServerlessCaches: [{
          ARN: 'arn:aws:elasticache:us-east-1:1:serverlesscache:listed-two',
          Endpoint: { Address: '2001:db8::2', Port: 6380 },
        }] };
      }
      if (command === 'DescribeCacheClustersCommand') {
        if (input.CacheClusterId) {return { CacheClusters: [{
          ARN: `arn:aws:elasticache:us-east-1:1:cachecluster:${input.CacheClusterId}`,
          AuthTokenLastModifiedDate: new Date('2025-01-01T00:00:00Z'),
          CacheClusterCreateTime: new Date('2024-01-01T00:00:00Z'),
          ConfigurationEndpoint: { Address: 'configuration-node', Port: 6379 },
          ReplicationGroupLogDeliveryEnabled: true,
          TransitEncryptionEnabled: false,
          CacheNodes: [{
            CacheNodeCreateTime: new Date('2024-02-01T00:00:00Z'),
            Endpoint: { Address: input.CacheClusterId, Port: 11211 },
          }],
        }] };}
        if (!input.Marker) {return {
          CacheClusters: [{
            ARN: 'arn:aws:elasticache:us-east-1:1:cachecluster:listed-one',
            AuthTokenLastModifiedDate: new Date('2025-01-01T00:00:00Z'),
            CacheClusterCreateTime: new Date('2024-01-01T00:00:00Z'),
            ConfigurationEndpoint: { Address: 'configuration-node', Port: 6379 },
            ReplicationGroupLogDeliveryEnabled: true,
            TransitEncryptionEnabled: false,
            CacheNodes: [{
              CacheNodeCreateTime: new Date('2024-02-01T00:00:00Z'),
              Endpoint: { Address: 'node-one', Port: 11211 },
            }],
          }],
          Marker: 'cluster-next',
        };}
        return { CacheClusters: [{
          ARN: 'arn:aws:elasticache:us-east-1:1:cachecluster:listed-two',
          CacheNodes: [{ Endpoint: { Address: 'node-two', Port: 11211 } }],
        }] };
      }
      return { TagList: [{ Key: 'owner', Value: 'metrics' }] };
    });
    const discovery = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 2,
      clusters: [],
    });

    const groups = await discovery.read(signal());

    expect(groups.map((group: any) => group.targets[0])).toEqual([
      'cache-one:6379', '[2001:db8::2]:6380', 'node-one:11211', 'node-two:11211',
    ]);
    expect(seen.filter(({ command }) => command === 'DescribeServerlessCachesCommand').map(({ input }) => input.NextToken))
      .toEqual([undefined, 'serverless-next']);
    expect(seen.filter(({ command }) => command === 'DescribeCacheClustersCommand').map(({ input }) => input.Marker))
      .toEqual([undefined, 'cluster-next']);
    expect(groups[0]?.labels.__meta_elasticache_serverless_cache_tag_owner).toBe('metrics');
    await discovery.close();

    awsMock.send.mockClear();
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      if (command === 'DescribeServerlessCachesCommand') {return { ServerlessCaches: [{
        ARN: `arn:aws:elasticache:us-east-1:1:serverlesscache:${input.ServerlessCacheName}`,
      }] };}
      if (command === 'DescribeCacheClustersCommand') {return {
        CacheClusters: [{ ARN: `arn:aws:elasticache:us-east-1:1:cachecluster:${input.CacheClusterId}`, CacheNodes: [] }],
      };}
      return { TagList: [] };
    });
    const selected = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 1,
      clusters: [
        '',
        'arn:invalid:shape',
        'arn:aws:elasticache:us-east-1:1:unsupported:ignored',
        'arn:aws:elasticache:us-east-1:1:serverlesscache:selected',
        'arn:aws:elasticache:us-east-1:1:replicationgroup:replica',
        'arn:aws:elasticache:us-east-1:1:cachecluster:node',
      ],
    });
    await expect(selected.read(signal())).resolves.toEqual([]);
    expect(awsMock.send).toHaveBeenCalledWith('elasticache', 'DescribeCacheClustersCommand', expect.objectContaining({ CacheClusterId: 'replica' }));
    expect(awsMock.send).toHaveBeenCalledWith('elasticache', 'DescribeCacheClustersCommand', expect.objectContaining({ CacheClusterId: 'node' }));
    await selected.close();
  });

  test('rejects repeated ElastiCache pagination tokens and selected-cache request failures', async () => {
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeServerlessCachesCommand') {return { ServerlessCaches: [], NextToken: 'repeat' };}
      if (command === 'DescribeCacheClustersCommand') {return { CacheClusters: [] };}
      return { TagList: [] };
    });
    const repeated = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 1, clusters: [],
    });
    await expect(repeated.read(signal())).rejects.toThrow('returned a repeated token');
    await repeated.close();

    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeServerlessCachesCommand') {return { ServerlessCaches: [] };}
      if (command === 'DescribeCacheClustersCommand') {return { CacheClusters: [], Marker: 'repeat' };}
      return { TagList: [] };
    });
    const repeatedMarker = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 1, clusters: [],
    });
    await expect(repeatedMarker.read(signal())).rejects.toThrow('returned a repeated marker');
    await repeatedMarker.close();

    awsMock.send.mockRejectedValue(new Error('cache API unavailable'));
    const selected = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 1, clusters: ['named-cache'],
    });
    await expect(selected.read(signal())).rejects.toThrow('cache API unavailable');
    await selected.close();
  });

  test('skips ElastiCache resources with incomplete endpoints and closes created runtimes', async () => {
    const createRuntime = vi.spyOn(awsRuntimeModule, 'createAwsRuntime');
    const activeRuntime = runtime();
    createRuntime.mockResolvedValue(activeRuntime);
    const created = await ElasticacheDiscovery.create({
      region: 'us-east-1', endpoint: 'http://127.0.0.1:9000', requestConcurrency: 1,
      clusters: [],
    } as never, '/tmp');
    await created.close();
    expect(activeRuntime.close).toHaveBeenCalledOnce();

    const failedRuntime = runtime();
    createRuntime.mockResolvedValue(failedRuntime);
    awsMock.constructorFailure = 'elasticache';
    await expect(ElasticacheDiscovery.create({ region: 'us-east-1' } as never, '/tmp'))
      .rejects.toThrow('elasticache client construction failed');
    expect(failedRuntime.close).toHaveBeenCalledOnce();

    awsMock.constructorFailure = '';
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeServerlessCachesCommand') {return {
        ServerlessCaches: [
          {
            CacheUsageLimits: { DataStorage: {}, ECPUPerSecond: {} },
          },
          {
            ARN: 'arn:aws:elasticache:us-east-1:1:serverlesscache:partial',
            Endpoint: { Address: 'cache-without-port' },
            ReaderEndpoint: { Address: 'reader-without-port' },
            CacheUsageLimits: { DataStorage: {}, ECPUPerSecond: {} },
          },
          {
            ServerlessCacheName: 'without-usage-limits',
            Endpoint: { Address: 'cache-without-usage-port' },
          },
        ],
      };}
      if (command === 'DescribeCacheClustersCommand') {return {
        CacheClusters: [
          {
            ARN: 'arn:aws:elasticache:us-east-1:1:cachecluster:partial',
            ConfigurationEndpoint: { Address: 'configuration-without-port' },
            CacheNodes: [{}, { Endpoint: { Address: 'node-without-port' } }],
          },
          { CacheNodes: undefined },
        ],
      };}
      return {};
    });
    const sparse = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 1, clusters: [],
    });
    await expect(sparse.read(signal())).resolves.toEqual([]);
    await sparse.close();

    awsMock.send.mockResolvedValue({});
    const missingSelectedFields = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 1,
      clusters: ['arn:aws:elasticache:us-east-1:1:serverlesscache:selected', 'selected-cluster'],
    });
    await expect(missingSelectedFields.read(signal())).resolves.toEqual([]);
    await missingSelectedFields.close();

    const missingListedFields = createDiscovery(ElasticacheDiscovery, {
      region: 'us-east-1', port: 9121, requestConcurrency: 1, clusters: [],
    });
    await expect(missingListedFields.read(signal())).resolves.toEqual([]);
    await missingListedFields.close();

    const config = { region: 'us-east-1' } as never;
    const validate = vi.spyOn(awsRuntimeModule, 'validateAwsSdConfig').mockResolvedValue(undefined);
    await validateElasticacheSdConfig(config, '/tmp');
    expect(validate).toHaveBeenCalledWith(config, '/tmp');
  });

  test('maps Lightsail IPv6 instances and ignores instances without private addresses', async () => {
    awsMock.send.mockResolvedValue({ instances: [
      {
        privateIpAddress: '2001:db8::20', location: { availabilityZone: 'us-east-1a' }, blueprintId: 'ubuntu',
        bundleId: 'nano', name: 'metrics', state: { name: 'running' }, supportCode: 'support-1',
        ipv6Addresses: ['2001:db8::20', '2001:db8::21'], tags: [{ key: 'team/name', value: 'ops' }, { key: 'incomplete' }],
      },
      { name: 'no-ip' },
    ] });
    const discovery = createDiscovery(LightsailDiscovery, { region: 'us-east-1', port: 9100 });

    await expect(discovery.read(signal())).resolves.toMatchObject([{
      targets: ['[2001:db8::20]:9100'],
      labels: {
        __meta_lightsail_region: 'us-east-1', __meta_lightsail_availability_zone: 'us-east-1a',
        __meta_lightsail_ipv6_addresses: ',2001:db8::20,2001:db8::21,', __meta_lightsail_tag_team_name: 'ops',
      },
    }]);
    await discovery.close();
  });

  test('maps Lightsail IPv4 instances with optional metadata and empty responses', async () => {
    awsMock.send.mockResolvedValue({ instances: [
      {
        privateIpAddress: '10.0.0.4', ipv6Addresses: [],
        tags: [{ key: 'missing-value' }, { value: 'missing-key' }, { key: 'service/name', value: 'api' }],
      },
      { privateIpAddress: '10.0.0.5' },
    ] });
    const discovery = createDiscovery(LightsailDiscovery, {
      region: 'us-east-1', port: 9100, endpoint: 'http://localhost:4566',
    });

    await expect(discovery.read(signal())).resolves.toMatchObject([
      { targets: ['10.0.0.4:9100'], labels: { __meta_lightsail_tag_service_name: 'api' } },
      { targets: ['10.0.0.5:9100'] },
    ]);
    await discovery.close();

    awsMock.send.mockResolvedValue({});
    const empty = createDiscovery(LightsailDiscovery, { region: 'us-east-1', port: 9100 });
    await expect(empty.read(signal())).resolves.toEqual([]);
    await empty.close();
  });

  test('expands provisioned MSK broker and controller endpoints and skips serverless clusters', async () => {
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeClusterV2Command') {return { ClusterInfo: { ClusterArn: 'arn:cluster:events', ClusterName: 'events', ClusterType: 'PROVISIONED', State: 'ACTIVE', CurrentVersion: '2', Tags: { 'team/name': 'streaming' }, Provisioned: {
        CurrentBrokerSoftwareInfo: { KafkaVersion: '3.7', ConfigurationArn: 'arn:config', ConfigurationRevision: 4 },
        OpenMonitoring: { Prometheus: { JmxExporter: { EnabledInBroker: true }, NodeExporter: { EnabledInBroker: false } } },
      } } };}
      if (command === 'ListNodesCommand') {return { NodeInfoList: [
        { NodeARN: 'arn:broker', InstanceType: 'kafka.m7g.large', BrokerNodeInfo: {
          AttachedENIId: 'eni-1', BrokerId: 1, ClientSubnet: 'subnet-1', ClientVpcIpAddress: '10.0.0.1', Endpoints: ['2001:db8::1', 'broker.example'],
        } },
        { NodeARN: 'arn:controller', ControllerNodeInfo: { Endpoints: ['controller.example'] } },
        { NodeARN: 'arn:empty' },
      ] };}
      throw new Error('unexpected MSK command ' + command);
    });
    const discovery = createDiscovery(MskDiscovery, {
      region: 'us-east-1', port: 11001, requestConcurrency: 2, clusters: ['arn:cluster:events'],
    });

    const groups = await discovery.read(signal());

    expect(groups.map((group: any) => group.targets[0])).toEqual(['[2001:db8::1]:11001', 'broker.example:11001', 'controller.example:11001']);
    expect(groups[0].labels).toMatchObject({
      __meta_msk_cluster_tag_team_name: 'streaming', __meta_msk_cluster_kafka_version: '3.7',
      __meta_msk_cluster_configuration_revision: '4', __meta_msk_broker_node_exporter_enabled: 'false',
      __meta_msk_broker_endpoint_index: '0',
    });
    await discovery.close();
  });

  test('lists MSK clusters and nodes across pages, skipping non-provisioned and unnamed clusters', async () => {
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      if (command === 'ListClustersV2Command') {
        if (!input.NextToken) {return {
          ClusterInfoList: [
            { ClusterArn: 'arn:cluster:first', ClusterType: 'PROVISIONED', Provisioned: {} },
            { ClusterType: 'PROVISIONED' },
          ],
          NextToken: 'clusters-next',
        };}
        return { ClusterInfoList: [{ ClusterArn: 'arn:cluster:second', ClusterType: 'PROVISIONED' }] };
      }
      if (command === 'ListNodesCommand') {
        if (input.ClusterArn === 'arn:cluster:first' && !input.NextToken) {return { NextToken: 'nodes-next' };}
        if (input.ClusterArn === 'arn:cluster:first') {return {
          NodeInfoList: [{ ControllerNodeInfo: { Endpoints: ['2001:db8::30'] } }],
        };}
        return { NodeInfoList: [{ ControllerNodeInfo: { Endpoints: ['controller.example'] } }] };
      }
      throw new Error('unexpected MSK command ' + command);
    });
    const discovery = createDiscovery(MskDiscovery, { region: 'us-east-1', port: 11002, requestConcurrency: 2, clusters: [] });

    const groups = await discovery.read(signal());

    expect(groups.map((group: any) => group.targets[0])).toEqual([
      '[2001:db8::30]:11002', 'controller.example:11002',
    ]);
    expect(groups[0].labels).toMatchObject({
      __meta_msk_cluster_name: '', __meta_msk_cluster_state: '', __meta_msk_node_type: 'CONTROLLER',
      __meta_msk_controller_endpoint_index: '0',
    });
    await discovery.close();
  });

  test('propagates failed concurrent MSK cluster descriptions and remains closable', async () => {
    awsMock.send.mockRejectedValue(new Error('cluster unavailable'));
    const discovery = createDiscovery(MskDiscovery, {
      region: 'us-east-1', port: 11002, requestConcurrency: 2, clusters: ['arn:cluster:broken'],
    });

    await expect(discovery.read(signal())).rejects.toThrow('cluster unavailable');
    await discovery.close();
  });

  test('lists MQ brokers and exports endpoint, state, logging, LDAP, and tag labels', async () => {
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      if (command === 'ListBrokersCommand') {return { BrokerSummaries: [{ BrokerId: 'b-1' }, {}, { BrokerId: 'b-2' }, { BrokerId: 'b-3' }] };}
      if (command === 'DescribeBrokerCommand' && input.BrokerId === 'b-2') {return { BrokerInstances: [] };}
      if (command === 'DescribeBrokerCommand' && input.BrokerId === 'b-3') {return {};}
      if (command === 'DescribeBrokerCommand') {return {
        BrokerId: 'b-1', BrokerArn: 'arn:broker', BrokerName: 'events', BrokerState: 'RUNNING', EngineType: 'RABBITMQ',
        EngineVersion: '3.13', AuthenticationStrategy: 'simple', DeploymentMode: 'SINGLE_INSTANCE',
        SecurityGroups: ['sg-1'], SubnetIds: ['subnet-a', 'subnet-b'], StorageType: 'EBS', StorageSize: 10,
        AutoMinorVersionUpgrade: true, PubliclyAccessible: false, Created: new Date('2025-02-03T04:05:06.000Z'),
        Configurations: { Current: { Id: 'cfg-1', Revision: 2 } },
        DataReplicationMetadata: { DataReplicationRole: 'PRIMARY', DataReplicationCounterpart: { BrokerId: 'b-2', Region: 'us-west-2' } },
        EncryptionOptions: { UseAwsOwnedKey: false, KmsKeyId: 'kms-1' },
        Logs: { Audit: true, General: false, Pending: { Audit: false, General: true } },
        LdapServerMetadata: { Hosts: ['ldap-1', 'ldap-2'], RoleBase: 'ou=roles', RoleSearchSubtree: true },
        MaintenanceWindowStartTime: { DayOfWeek: 'MONDAY', TimeOfDay: '02:00', TimeZone: 'UTC' },
        Tags: { 'team/name': 'platform' },
        BrokerInstances: [{ IpAddress: '192.0.2.44', Endpoints: ['https://mq.example:5671', 'amqp://ignored'] }],
      };}
      throw new Error('unexpected MQ command ' + command);
    });
    const discovery = createDiscovery(MqDiscovery, { region: 'us-east-1', requestConcurrency: 2 });

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      targets: ['mq.example:5671'],
      labels: {
        __meta_mq_broker_id: 'b-1', __meta_mq_configurations_current_revision: '2',
        __meta_mq_data_replication_metadata_data_replication_counterpart_region: 'us-west-2',
        __meta_mq_logs_audit: 'true', __meta_mq_logs_pending_general: 'true', __meta_mq_ldap_server_metadata_hosts: 'ldap-1,ldap-2',
        __meta_mq_maintenance_window_start_time_time_zone: 'UTC', __meta_mq_tags_team_name: 'platform',
        __meta_mq_broker_instance_ip_address: '192.0.2.44',
      },
    });
    await discovery.close();
  });

  test('paginates sparse MQ broker lists and reports concurrent describe failures', async () => {
    const requests: unknown[] = [];
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      if (command === 'ListBrokersCommand') {
        requests.push(input);
        if (input.NextToken === undefined) {return { BrokerSummaries: [{ BrokerId: 'b-1' }], NextToken: 'page-2' };}
        if (input.NextToken === 'page-2') {return { BrokerSummaries: [{ BrokerId: 'b-2' }], NextToken: 'page-3' };}
        return {};
      }
      if (command === 'DescribeBrokerCommand' && input.BrokerId === 'b-1') {return {
        PendingStorageSize: 42,
        BrokerInstances: [{ IpAddress: '192.0.2.42', Endpoints: ['https://mq.example:5671'] }],
      };}
      if (command === 'DescribeBrokerCommand') {return { BrokerInstances: [{}] };}
      throw new Error('unexpected MQ command ' + command);
    });
    const discovery = createDiscovery(MqDiscovery, {
      region: 'us-east-1', endpoint: 'http://localhost:4566', requestConcurrency: 2,
    });

    await expect(discovery.read(signal())).resolves.toMatchObject([{
      targets: ['mq.example:5671'],
      labels: { __meta_mq_pending_storage_size: '42' },
    }]);
    expect(requests).toEqual([
      { MaxResults: 100 }, { MaxResults: 100, NextToken: 'page-2' }, { MaxResults: 100, NextToken: 'page-3' },
    ]);
    await discovery.close();

    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'ListBrokersCommand') {return { BrokerSummaries: [{ BrokerId: 'broken' }] };}
      if (command === 'DescribeBrokerCommand') {throw new Error('broker unavailable');}
      throw new Error('unexpected MQ command ' + command);
    });
    const failed = createDiscovery(MqDiscovery, { region: 'us-east-1', requestConcurrency: 1 });
    await expect(failed.read(signal())).rejects.toThrow('broker unavailable');
    await failed.close();
  });

  test('joins RDS clusters and instances with writer state, scalar labels, and tags', async () => {
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeDBClustersCommand') {return { DBClusters: [{
        DBClusterArn: 'arn:cluster:db', DBClusterIdentifier: 'database', Engine: 'postgres', EngineVersion: '16.2',
        Port: 5432, PubliclyAccessible: false, StorageEncrypted: true, BackupRetentionPeriod: 7,
        ClusterCreateTime: new Date('2025-03-04T05:06:07.000Z'), TagList: [{ Key: 'owner/team', Value: 'data' }, {}],
        DBClusterMembers: [
          { DBInstanceIdentifier: 'writer', IsClusterWriter: true },
          { DBInstanceIdentifier: 'reader', IsClusterWriter: false },
          { DBInstanceIdentifier: 'unknown' },
        ],
      }] };}
      if (command === 'DescribeDBInstancesCommand') {return { DBInstances: [
        {
          DBInstanceIdentifier: 'writer', DBInstanceArn: 'arn:instance:writer', DBInstanceClass: 'db.r7g.large',
          DBInstanceStatus: 'available', Engine: 'postgres', EngineVersion: '16.2', DbInstancePort: 5432,
          MultiAZ: true, PubliclyAccessible: false, InstanceCreateTime: new Date('2025-03-04T05:06:07.000Z'),
          Endpoint: { Address: '2001:db8::30', Port: 5432, HostedZoneId: 'zone-1' },
              ListenerEndpoint: { Address: 'writer-listener.example', HostedZoneId: 'listener-zone', Port: 6432 },
          DBSubnetGroup: { DBSubnetGroupName: 'database-subnets' }, TagList: [{ Key: 'role', Value: 'primary' }],
        },
        { DBInstanceIdentifier: 'missing-endpoint' },
      ] };}
      throw new Error('unexpected RDS command ' + command);
    });
    const discovery = createDiscovery(RdsDiscovery, {
      region: 'us-east-1', clusters: [], requestConcurrency: 2, port: 9100,
      filters: [{ name: 'engine', values: ['postgres'] }],
    });

    const groups = await discovery.read(signal());

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      targets: ['[2001:db8::30]:9100'],
      labels: {
        __meta_rds_cluster_identifier: 'database', __meta_rds_cluster_engine: 'postgres',
        __meta_rds_cluster_backup_retention_period: '7', __meta_rds_cluster_tag_owner_team: 'data',
        __meta_rds_instance_identifier: 'writer', __meta_rds_instance_is_cluster_writer: 'true',
        __meta_rds_instance_endpoint_hosted_zone_id: 'zone-1',
        __meta_rds_instance_listener_endpoint_hosted_zone_id: 'listener-zone',
        __meta_rds_instance_listener_endpoint_address: 'writer-listener.example',
        __meta_rds_instance_listener_endpoint_port: '6432',
        __meta_rds_instance_subnet_group: 'database-subnets', __meta_rds_instance_tag_role: 'primary',
      },
    });
    await discovery.close();
  });

  test('paginates explicitly selected RDS clusters and reports missing identifiers', async () => {
    const clusterRequests: unknown[] = [];
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      if (command === 'DescribeDBClustersCommand') {
        clusterRequests.push(input);
        if (input.Marker === undefined) {return { DBClusters: [], Marker: 'clusters-next' };}
        return { DBClusters: [{ DBClusterArn: 'arn:cluster:database', DBClusterIdentifier: 'database' }] };
      }
      if (command === 'DescribeDBInstancesCommand') {return { DBInstances: [] };}
      throw new Error('unexpected RDS command ' + command);
    });
    const selected = createDiscovery(RdsDiscovery, {
      region: 'us-east-1', clusters: ['database'], requestConcurrency: 1, port: 9100, filters: [],
    });

    await expect(selected.read(signal())).resolves.toEqual([]);
    expect(clusterRequests).toEqual([
      { DBClusterIdentifier: 'database', MaxRecords: 100 },
      { DBClusterIdentifier: 'database', MaxRecords: 100, Marker: 'clusters-next' },
    ]);
    await selected.close();

    awsMock.send.mockResolvedValue({ DBClusters: [] });
    const missing = createDiscovery(RdsDiscovery, {
      region: 'us-east-1', clusters: ['missing'], requestConcurrency: 1, port: 9100, filters: [],
    });
    await expect(missing.read(signal())).rejects.toThrow('No RDS DB cluster found for missing');
    await missing.close();
  });

  test('handles sparse RDS pages, optional endpoints and instances without cluster membership', async () => {
    let listedClusterPage = 0;
    let instancePage = 0;
    awsMock.send.mockImplementation(async (_service: string, command: string, input: any) => {
      if (command === 'DescribeDBClustersCommand' && input.DBClusterIdentifier === undefined) {
        listedClusterPage += 1;
        return listedClusterPage === 1
          ? { Marker: 'next-clusters' }
          : { DBClusters: [{ DBClusterArn: 'arn:cluster:database', DBClusterIdentifier: 'database' }] };
      }
      if (command === 'DescribeDBInstancesCommand') {
        instancePage += 1;
        return instancePage === 1
          ? { Marker: 'next-instances' }
          : { DBInstances: [
            {
              DBInstanceIdentifier: 'not-a-member',
              Endpoint: { Address: '192.0.2.20', Port: 5432 },
              ListenerEndpoint: { Port: 6432 },
            },
            { Endpoint: { Address: '198.51.100.40', Port: 5432 } },
          ] };
      }
      throw new Error('unexpected RDS command ' + command);
    });
    const discovery = createDiscovery(RdsDiscovery, {
      region: 'us-east-1', port: 9100, requestConcurrency: 1, clusters: [], filters: [],
      endpoint: 'http://localhost:4566',
    });

    await expect(discovery.read(signal())).resolves.toMatchObject([
      {
        targets: ['192.0.2.20:9100'],
        labels: {
          __meta_rds_instance_identifier: 'not-a-member',
          __meta_rds_instance_endpoint_address: '192.0.2.20',
          __meta_rds_instance_endpoint_port: '5432',
          __meta_rds_instance_listener_endpoint_port: '6432',
        },
      },
      { targets: ['198.51.100.40:9100'] },
    ]);
    await discovery.close();

    let selectedClusterPage = 0;
    awsMock.send.mockImplementation(async (_service: string, command: string) => {
      if (command === 'DescribeDBClustersCommand') {
        selectedClusterPage += 1;
        return selectedClusterPage === 1
          ? { Marker: 'next-selected-clusters' }
          : { DBClusters: [{ DBClusterArn: 'arn:cluster:selected' }] };
      }
      if (command === 'DescribeDBInstancesCommand') {return {};}
      throw new Error('unexpected RDS command ' + command);
    });
    const selected = createDiscovery(RdsDiscovery, {
      region: 'us-east-1', port: 9100, requestConcurrency: 1, clusters: ['selected'], filters: [],
    });
    await expect(selected.read(signal())).resolves.toEqual([]);
    await selected.close();

    awsMock.send.mockResolvedValue({ DBClusters: [{ DBClusterIdentifier: 'without-arn' }] });
    const withoutArn = createDiscovery(RdsDiscovery, {
      region: 'us-east-1', port: 9100, requestConcurrency: 1, clusters: ['without-arn'], filters: [],
    });
    await expect(withoutArn.read(signal())).resolves.toEqual([]);
    await withoutArn.close();
  });

  test('closes the AWS runtime if RDS client construction fails', async () => {
    const activeRuntime = runtime();
    vi.spyOn(awsRuntimeModule, 'createAwsRuntime').mockResolvedValue(activeRuntime);
    awsMock.constructorFailure = 'rds';

    await expect(RdsDiscovery.create({ region: 'us-east-1' } as never, '/tmp'))
      .rejects.toThrow('rds client construction failed');
    expect(activeRuntime.close).toHaveBeenCalledOnce();
  });

  test('closes the AWS runtime if Lightsail client construction fails', async () => {
    const activeRuntime = runtime();
    vi.spyOn(awsRuntimeModule, 'createAwsRuntime').mockResolvedValue(activeRuntime);
    awsMock.constructorFailure = 'lightsail';

    await expect(LightsailDiscovery.create({ region: 'us-east-1', port: 9100 } as never, '/tmp'))
      .rejects.toThrow('lightsail client construction failed');
    expect(activeRuntime.close).toHaveBeenCalledOnce();
  });

  test('closes the AWS runtime if MQ client construction fails', async () => {
    const activeRuntime = runtime();
    vi.spyOn(awsRuntimeModule, 'createAwsRuntime').mockResolvedValue(activeRuntime);
    awsMock.constructorFailure = 'mq';

    await expect(MqDiscovery.create({ region: 'us-east-1' } as never, '/tmp'))
      .rejects.toThrow('mq client construction failed');
    expect(activeRuntime.close).toHaveBeenCalledOnce();
  });

  test('validates MQ configuration through the shared AWS validator', async () => {
    const config = { region: 'us-east-1' } as never;
    const validate = vi.spyOn(awsRuntimeModule, 'validateAwsSdConfig').mockResolvedValue(undefined);

    await validateMqSdConfig(config, '/tmp');

    expect(validate).toHaveBeenCalledWith(config, '/tmp');
  });
});
