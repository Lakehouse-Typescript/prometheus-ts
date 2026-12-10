import type { MqSdConfig } from '../config/index.js';
import { createAwsRuntime, validateAwsSdConfig, type AwsRuntime } from './aws.js';
import type { AwsSdkClient } from './aws-sdk-types.js';
import type { DescribeBrokerResponse, MqListBrokersResponse, MqSdk } from './aws-mq-types.js';
import { iterateAwsPages } from './aws-pagination.js';
import type { FileTargetGroup } from './file.js';
import { loadProviderPackage } from './provider-package.js';

const requestTimeoutMs = 30_000;
const httpsPrefix = 'https://';

function requestSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;
  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= values.length) {return;}
      try {
        results[index] = await operation(values[index] as T, index);
      } catch (error) {
        failed = true;
        failure = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(values.length, concurrency) }, () => worker()));
  if (failed) {throw failure;}
  return results;
}

function labelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

function setValue(labels: Record<string, string>, name: string, value: string | undefined): void {
  if (value !== undefined) {labels[name] = value;}
}

function setBoolean(labels: Record<string, string>, name: string, value: boolean | undefined): void {
  if (value !== undefined) {labels[name] = String(value);}
}

function setStringArray(labels: Record<string, string>, name: string, values: readonly string[] | undefined): void {
  if (values !== undefined) {labels[name] = values.join(',');}
}

function addConfigurations(labels: Record<string, string>, prefix: string, current: DescribeBrokerResponse['Configurations']): void {
  const configuration = current?.Current;
  setValue(labels, `${prefix}current_id`, configuration?.Id);
  if (configuration?.Revision !== undefined) {
    labels[`${prefix}current_revision`] = String(configuration.Revision);
  }
}

function addDataReplicationMetadata(
  labels: Record<string, string>,
  prefix: string,
  metadata: DescribeBrokerResponse['DataReplicationMetadata'],
): void {
  if (metadata === undefined) {return;}
  setValue(labels, `${prefix}data_replication_role`, metadata.DataReplicationRole);
  setValue(labels, `${prefix}data_replication_counterpart_broker_id`, metadata.DataReplicationCounterpart?.BrokerId);
  setValue(labels, `${prefix}data_replication_counterpart_region`, metadata.DataReplicationCounterpart?.Region);
}

function addLdapMetadata(
  labels: Record<string, string>,
  prefix: string,
  metadata: DescribeBrokerResponse['LdapServerMetadata'],
): void {
  if (metadata === undefined) {return;}
  setStringArray(labels, `${prefix}hosts`, metadata.Hosts);
  setValue(labels, `${prefix}role_base`, metadata.RoleBase);
  setValue(labels, `${prefix}role_search_matching`, metadata.RoleSearchMatching);
  setValue(labels, `${prefix}service_account_username`, metadata.ServiceAccountUsername);
  setValue(labels, `${prefix}user_base`, metadata.UserBase);
  setValue(labels, `${prefix}user_search_matching`, metadata.UserSearchMatching);
  setValue(labels, `${prefix}role_name`, metadata.RoleName);
  setBoolean(labels, `${prefix}role_search_subtree`, metadata.RoleSearchSubtree);
  setValue(labels, `${prefix}user_role_name`, metadata.UserRoleName);
  setBoolean(labels, `${prefix}user_search_subtree`, metadata.UserSearchSubtree);
}

function brokerLabels(broker: DescribeBrokerResponse): Record<string, string> {
  const labels: Record<string, string> = {
    __meta_mq_authentication_strategy: String(broker.AuthenticationStrategy ?? ''),
    __meta_mq_broker_state: String(broker.BrokerState ?? ''),
    __meta_mq_deployment_mode: String(broker.DeploymentMode ?? ''),
    __meta_mq_engine_type: String(broker.EngineType ?? ''),
    __meta_mq_security_groups: (broker.SecurityGroups ?? []).join(','),
    __meta_mq_storage_type: String(broker.StorageType ?? ''),
    __meta_mq_subnet_ids: (broker.SubnetIds ?? []).join(','),
  };
  setBoolean(labels, '__meta_mq_auto_minor_version_upgrade', broker.AutoMinorVersionUpgrade);
  setValue(labels, '__meta_mq_broker_arn', broker.BrokerArn);
  setValue(labels, '__meta_mq_broker_id', broker.BrokerId);
  setValue(labels, '__meta_mq_broker_name', broker.BrokerName);
  addConfigurations(labels, '__meta_mq_configurations_', broker.Configurations);
  if (broker.Created !== undefined) {
    labels.__meta_mq_created = broker.Created.toISOString().replace(/\.\d{3}Z$/u, 'Z');
  }
  setValue(labels, '__meta_mq_data_replication_mode', broker.DataReplicationMode);
  addDataReplicationMetadata(labels, '__meta_mq_data_replication_metadata_', broker.DataReplicationMetadata);
  if (broker.EncryptionOptions !== undefined) {
    setBoolean(labels, '__meta_mq_encryption_options_use_aws_owned_key', broker.EncryptionOptions.UseAwsOwnedKey);
    setValue(labels, '__meta_mq_encryption_options_kms_key_id', broker.EncryptionOptions.KmsKeyId);
  }
  setValue(labels, '__meta_mq_engine_version', broker.EngineVersion);
  setValue(labels, '__meta_mq_host_instance_type', broker.HostInstanceType);
  addLdapMetadata(labels, '__meta_mq_ldap_server_metadata_', broker.LdapServerMetadata);
  const logs = broker.Logs;
  if (logs !== undefined) {
    setBoolean(labels, '__meta_mq_logs_audit', logs.Audit);
    setValue(labels, '__meta_mq_logs_audit_log_group', logs.AuditLogGroup);
    setBoolean(labels, '__meta_mq_logs_general', logs.General);
    setValue(labels, '__meta_mq_logs_general_log_group', logs.GeneralLogGroup);
    setBoolean(labels, '__meta_mq_logs_pending_audit', logs.Pending?.Audit);
    setBoolean(labels, '__meta_mq_logs_pending_general', logs.Pending?.General);
  }
  if (broker.MaintenanceWindowStartTime !== undefined) {
    setValue(labels, '__meta_mq_maintenance_window_start_time_day_of_week', broker.MaintenanceWindowStartTime.DayOfWeek);
    setValue(labels, '__meta_mq_maintenance_window_start_time_time_of_day', broker.MaintenanceWindowStartTime.TimeOfDay);
    setValue(labels, '__meta_mq_maintenance_window_start_time_time_zone', broker.MaintenanceWindowStartTime.TimeZone);
  }
  setValue(labels, '__meta_mq_pending_authentication_strategy', broker.PendingAuthenticationStrategy);
  setValue(labels, '__meta_mq_pending_data_replication_mode', broker.PendingDataReplicationMode);
  addDataReplicationMetadata(labels, '__meta_mq_pending_data_replication_metadata_', broker.PendingDataReplicationMetadata);
  setValue(labels, '__meta_mq_pending_engine_version', broker.PendingEngineVersion);
  setValue(labels, '__meta_mq_pending_host_instance_type', broker.PendingHostInstanceType);
  addLdapMetadata(labels, '__meta_mq_pending_ldap_server_metadata_', broker.PendingLdapServerMetadata);
  setStringArray(labels, '__meta_mq_pending_security_groups', broker.PendingSecurityGroups);
  if (broker.PendingStorageSize !== undefined) {labels.__meta_mq_pending_storage_size = String(broker.PendingStorageSize);}
  setBoolean(labels, '__meta_mq_publicly_accessible', broker.PubliclyAccessible);
  if (broker.StorageSize !== undefined) {labels.__meta_mq_storage_size = String(broker.StorageSize);}
  for (const [key, value] of Object.entries(broker.Tags ?? {})) {
    labels[`__meta_mq_tags_${labelName(key)}`] = value;
  }
  return labels;
}

function brokerTargets(broker: DescribeBrokerResponse): FileTargetGroup[] {
  const groups: FileTargetGroup[] = [];
  const labels = brokerLabels(broker);
  for (const instance of broker.BrokerInstances ?? []) {
    for (const endpoint of instance.Endpoints ?? []) {
      if (!endpoint.startsWith(httpsPrefix)) {continue;}
      const targetAddress = endpoint.slice(httpsPrefix.length);
      const endpointLabels = {
        ...labels,
        __meta_mq_broker_instance_endpoint: endpoint,
        __address__: targetAddress,
      };
      setValue(endpointLabels, '__meta_mq_broker_instance_ip_address', instance.IpAddress);
      groups.push(Object.freeze({
        targets: Object.freeze([targetAddress]),
        labels: Object.freeze(endpointLabels),
      }));
    }
  }
  return groups;
}

export class MqDiscovery {
  private readonly sdk: MqSdk;
  private readonly client: AwsSdkClient;

  private constructor(
    private readonly config: MqSdConfig,
    private readonly runtime: AwsRuntime,
    sdk: MqSdk,
  ) {
    this.sdk = sdk;
    this.client = new sdk.MqClient({
      region: runtime.region,
      credentials: runtime.credentials,
      requestHandler: runtime.requestHandler,
      ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    });
  }

  static async create(config: MqSdConfig, baseDirectory: string, signal?: AbortSignal): Promise<MqDiscovery> {
    const sdk = await loadProviderPackage<MqSdk>('@aws-sdk/client-mq', 'AWS MQ');
    const runtime = await createAwsRuntime(config, baseDirectory, signal);
    try {
      return new MqDiscovery(config, runtime, sdk);
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }

  async read(signal: AbortSignal): Promise<readonly FileTargetGroup[]> {
    const brokerIds: string[] = [];
    for await (const response of iterateAwsPages(
      (nextToken) => this.client.send<MqListBrokersResponse>(new this.sdk.ListBrokersCommand({
        MaxResults: 100,
        ...(nextToken === undefined ? {} : { NextToken: nextToken }),
      }), { abortSignal: requestSignal(signal) }),
      (response) => response.NextToken,
      {
        continueWhile: (nextToken) => nextToken !== undefined,
        repeatedTokenError: () => new Error('MQ ListBrokers returned a repeated pagination token'),
      },
    )) {
      for (const broker of response.BrokerSummaries ?? []) {
        if (broker.BrokerId !== undefined) {brokerIds.push(broker.BrokerId);}
      }
    }

    const groups = await mapConcurrent(brokerIds, this.config.requestConcurrency, async (brokerId) => {
      const broker = await this.client.send<DescribeBrokerResponse>(new this.sdk.DescribeBrokerCommand({ BrokerId: brokerId }), {
        abortSignal: requestSignal(signal),
      });
      return brokerTargets(broker);
    });
    return Object.freeze(groups.flat());
  }

  async close(): Promise<void> {
    this.client.destroy();
    await this.runtime.close();
  }
}

export async function validateMqSdConfig(config: MqSdConfig, baseDirectory: string): Promise<void> {
  await validateAwsSdConfig(config, baseDirectory);
}
