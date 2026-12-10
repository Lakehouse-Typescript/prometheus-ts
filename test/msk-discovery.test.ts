import { afterEach, describe, expect, test, vi } from 'vitest';

const mskMocks = vi.hoisted(() => ({
  createAwsRuntime: vi.fn(async (..._args: unknown[]) => undefined as unknown),
  validateAwsSdConfig: vi.fn(async (..._args: unknown[]) => undefined),
  send: vi.fn(async (..._args: unknown[]) => ({} as unknown)),
  destroy: vi.fn(),
  constructorError: undefined as unknown,
  clientOptions: [] as unknown[],
}));

vi.mock('../src/discovery/aws.js', () => ({
  createAwsRuntime: (...args: unknown[]) => mskMocks.createAwsRuntime(...args),
  validateAwsSdConfig: (...args: unknown[]) => mskMocks.validateAwsSdConfig(...args),
}));

vi.mock('@aws-sdk/client-kafka', () => {
  class KafkaClient {
    constructor(options: unknown) {
      mskMocks.clientOptions.push(options);
      if (mskMocks.constructorError !== undefined) {throw mskMocks.constructorError;}
    }

    send(command: unknown, options: unknown): Promise<unknown> {
      return mskMocks.send(command, options);
    }

    destroy(): void {
      mskMocks.destroy();
    }
  }
  class DescribeClusterV2Command {
    readonly kind = 'describe';
    constructor(readonly input: Record<string, unknown>) {}
  }
  class ListClustersV2Command {
    readonly kind = 'list-clusters';
    constructor(readonly input: Record<string, unknown>) {}
  }
  class ListNodesCommand {
    readonly kind = 'list-nodes';
    constructor(readonly input: Record<string, unknown>) {}
  }
  return { KafkaClient, DescribeClusterV2Command, ListClustersV2Command, ListNodesCommand };
});

import { parsePrometheusConfig } from '../src/config/index.js';
import { MskDiscovery, validateMskSdConfig } from '../src/discovery/msk.js';
import type { AwsRuntime } from '../src/discovery/aws.js';
import type { MskSdConfig } from '../src/config/index.js';

afterEach(() => {
  vi.clearAllMocks();
  mskMocks.constructorError = undefined;
  mskMocks.clientOptions.length = 0;
});

function config(overrides: Record<string, unknown> = {}): MskSdConfig {
  const parsed = parsePrometheusConfig({
    scrape_configs: [{
      job_name: 'msk-tests',
      msk_sd_configs: [{ region: 'us-east-1', port: 9098, ...overrides }],
    }],
  });
  const result = parsed.scrapeConfigs[0]?.mskSdConfigs[0];
  if (!result) {throw new Error('Expected a parsed MSK configuration');}
  return result;
}

function runtime(): AwsRuntime {
  return {
    region: 'us-east-1',
    credentials: { accessKeyId: 'access', secretAccessKey: 'secret' },
    httpClient: {} as AwsRuntime['httpClient'],
    requestHandler: {} as AwsRuntime['requestHandler'],
    close: vi.fn(async () => undefined),
  };
}

type Command = { kind: string; input: Record<string, unknown> };

describe('MSK discovery', () => {
  test('discovers clusters, paginates broker nodes, and maps broker and controller labels', async () => {
    const currentRuntime = runtime();
    mskMocks.createAwsRuntime.mockImplementation(async () => currentRuntime);
    mskMocks.send.mockImplementation(async (input: unknown, options: unknown) => {
      const { kind, input: command } = input as Command;
      expect(options).toMatchObject({ abortSignal: expect.any(AbortSignal) });
      if (kind === 'describe') {
        const arn = command.ClusterArn;
        if (arn === 'serverless') {return { ClusterInfo: { ClusterType: 'SERVERLESS' } };}
        if (arn === 'missing-arn') {return { ClusterInfo: { ClusterType: 'PROVISIONED' } };}
        if (arn === 'minimal') {
          return {
            ClusterInfo: {
              ClusterType: 'PROVISIONED', ClusterArn: 'minimal',
              Provisioned: { OpenMonitoring: { Prometheus: {} } },
            },
          };
        }
        return {
          ClusterInfo: {
            ClusterName: 'payments', ClusterArn: 'primary', ClusterType: 'PROVISIONED',
            State: 'ACTIVE', CurrentVersion: 'v3',
            Provisioned: {
              CurrentBrokerSoftwareInfo: { KafkaVersion: '3.7', ConfigurationArn: 'config-arn', ConfigurationRevision: 4 },
              OpenMonitoring: { Prometheus: {
                JmxExporter: { EnabledInBroker: true }, NodeExporter: { EnabledInBroker: true },
              } },
            },
            Tags: { 'team/name': 'observability' },
          },
        };
      }
      if (kind === 'list-nodes') {
        if (command.ClusterArn === 'primary' && command.NextToken === undefined) {
          return {
            NodeInfoList: [
              {
                NodeARN: 'broker-arn', AddedToClusterTime: 'today', InstanceType: 'kafka.m7g.large',
                BrokerNodeInfo: {
                  AttachedENIId: 'eni-1', BrokerId: 7, ClientSubnet: 'subnet-1', ClientVpcIpAddress: '10.0.0.7',
                  Endpoints: ['10.0.0.7', '2001:db8::7'],
                },
              },
              { ControllerNodeInfo: { Endpoints: ['controller.example'] } },
              { NodeARN: 'unclassified' },
              { BrokerNodeInfo: {} },
            ],
            NextToken: 'page-2',
          };
        }
        if (command.ClusterArn === 'primary') {
          expect(command.NextToken).toBe('page-2');
          return {};
        }
        if (command.ClusterArn === 'minimal') {
          return { NodeInfoList: [
            { ControllerNodeInfo: {} },
            { BrokerNodeInfo: { Endpoints: ['bare-broker'] } },
          ] };
        }
      }
      throw new Error(`Unexpected MSK command ${kind}`);
    });

    const selected = config({
      endpoint: 'https://kafka.example',
      clusters: ['primary', 'serverless', 'missing-arn', 'minimal'],
      request_concurrency: 1,
    });
    const signal = new AbortController().signal;
    const discovery = await MskDiscovery.create(selected, '/config', signal);
    expect(mskMocks.createAwsRuntime).toHaveBeenCalledWith(selected, '/config', signal);
    expect(mskMocks.clientOptions[0]).toMatchObject({ region: 'us-east-1', endpoint: 'https://kafka.example/' });

    const groups = await discovery.read(signal);
    expect(groups).toHaveLength(4);
    expect(groups.map(({ targets }) => targets[0])).toEqual([
      '10.0.0.7:9098', '[2001:db8::7]:9098', 'controller.example:9098', 'bare-broker:9098',
    ]);
    expect(groups[0]?.labels).toMatchObject({
      __meta_msk_cluster_name: 'payments',
      __meta_msk_cluster_state: 'ACTIVE',
      __meta_msk_cluster_kafka_version: '3.7',
      __meta_msk_cluster_configuration_arn: 'config-arn',
      __meta_msk_cluster_configuration_revision: '4',
      __meta_msk_cluster_jmx_exporter_enabled: 'true',
      __meta_msk_cluster_tag_team_name: 'observability',
      __meta_msk_node_type: 'BROKER',
      __meta_msk_broker_id: '7',
      __meta_msk_broker_node_exporter_enabled: 'true',
      __meta_msk_broker_endpoint_index: '0',
    });
    expect(groups[2]?.labels).toMatchObject({
      __meta_msk_node_type: 'CONTROLLER',
      __meta_msk_controller_endpoint_index: '0',
    });
    expect(groups[3]?.labels).not.toHaveProperty('__meta_msk_broker_node_exporter_enabled');
    await discovery.close();
    expect(mskMocks.destroy).toHaveBeenCalledOnce();
    expect(currentRuntime.close).toHaveBeenCalledOnce();
  });

  test('lists clusters across pages and applies defaults for sparse cluster data', async () => {
    const currentRuntime = runtime();
    mskMocks.createAwsRuntime.mockImplementation(async () => currentRuntime);
    mskMocks.send.mockImplementation(async (input: unknown) => {
      const { kind, input: command } = input as Command;
      if (kind === 'list-clusters' && command.NextToken === undefined) {
        expect(command).toMatchObject({ ClusterTypeFilter: 'PROVISIONED', MaxResults: 100 });
        return {
          ClusterInfoList: [{
            ClusterArn: 'listed',
            Provisioned: {
              CurrentBrokerSoftwareInfo: {},
              OpenMonitoring: { Prometheus: { JmxExporter: {}, NodeExporter: {} } },
            },
          }],
          NextToken: 'next',
        };
      }
      if (kind === 'list-clusters') {
        expect(command.NextToken).toBe('next');
        return {};
      }
      if (kind === 'list-nodes') {
        expect(command).toMatchObject({ ClusterArn: 'listed', MaxResults: 100 });
        return {
          NodeInfoList: [{
            BrokerNodeInfo: { Endpoints: ['minimal-broker'] },
          }],
        };
      }
      throw new Error(`Unexpected MSK command ${kind}`);
    });
    const discovery = await MskDiscovery.create(config(), '/config');
    const groups = await discovery.read(new AbortController().signal);
    expect(mskMocks.clientOptions[0]).not.toHaveProperty('endpoint');
    expect(groups).toHaveLength(1);
    expect(groups[0]?.targets).toEqual(['minimal-broker:9098']);
    expect(groups[0]?.labels).toMatchObject({
      __meta_msk_cluster_arn: 'listed',
      __meta_msk_cluster_type: '',
      __meta_msk_cluster_kafka_version: '',
      __meta_msk_cluster_jmx_exporter_enabled: 'false',
      __meta_msk_broker_node_exporter_enabled: 'false',
    });
    await discovery.close();
  });

  test('closes the AWS runtime on client construction failure and delegates validation', async () => {
    const currentRuntime = runtime();
    mskMocks.createAwsRuntime.mockImplementation(async () => currentRuntime);
    const failure = new Error('Kafka client configuration failed');
    mskMocks.constructorError = failure;
    await expect(MskDiscovery.create(config(), '/config')).rejects.toBe(failure);
    expect(currentRuntime.close).toHaveBeenCalledOnce();

    mskMocks.constructorError = undefined;
    mskMocks.validateAwsSdConfig.mockResolvedValue(undefined);
    const selected = config();
    await expect(validateMskSdConfig(selected, '/config')).resolves.toBeUndefined();
    expect(mskMocks.validateAwsSdConfig).toHaveBeenCalledWith(selected, '/config');
  });

  test('propagates discovery request failures and stops dispatching work', async () => {
    const currentRuntime = runtime();
    mskMocks.createAwsRuntime.mockImplementation(async () => currentRuntime);
    const failure = new Error('DescribeCluster failed');
    mskMocks.send.mockRejectedValue(failure);
    const discovery = await MskDiscovery.create(config({ clusters: ['first', 'second'], request_concurrency: 1 }), '/config');
    await expect(discovery.read(new AbortController().signal)).rejects.toBe(failure);
    expect(mskMocks.send).toHaveBeenCalledOnce();
    await discovery.close();
  });
});
