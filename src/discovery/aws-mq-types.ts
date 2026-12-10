import type { AwsSdkClient, AwsSdkClientOptions, AwsSdkCommandConstructor } from './aws-sdk-types.js';

type MqConfiguration = Readonly<{ Id?: string; Revision?: number }>;
type MqDataReplicationMetadata = Readonly<{
  DataReplicationRole?: string;
  DataReplicationCounterpart?: Readonly<{ BrokerId?: string; Region?: string }>;
}>;
type MqLdapServerMetadata = Readonly<{
  Hosts?: readonly string[];
  RoleBase?: string;
  RoleSearchMatching?: string;
  ServiceAccountUsername?: string;
  UserBase?: string;
  UserSearchMatching?: string;
  RoleName?: string;
  RoleSearchSubtree?: boolean;
  UserRoleName?: string;
  UserSearchSubtree?: boolean;
}>;

export type DescribeBrokerResponse = Readonly<{
  AuthenticationStrategy?: string;
  BrokerState?: string;
  DeploymentMode?: string;
  EngineType?: string;
  SecurityGroups?: readonly string[];
  StorageType?: string;
  SubnetIds?: readonly string[];
  AutoMinorVersionUpgrade?: boolean;
  BrokerArn?: string;
  BrokerId?: string;
  BrokerName?: string;
  Configurations?: Readonly<{ Current?: MqConfiguration }>;
  Created?: Date;
  DataReplicationMode?: string;
  DataReplicationMetadata?: MqDataReplicationMetadata;
  EncryptionOptions?: Readonly<{ UseAwsOwnedKey?: boolean; KmsKeyId?: string }>;
  EngineVersion?: string;
  HostInstanceType?: string;
  LdapServerMetadata?: MqLdapServerMetadata;
  Logs?: Readonly<{
    Audit?: boolean;
    AuditLogGroup?: string;
    General?: boolean;
    GeneralLogGroup?: string;
    Pending?: Readonly<{ Audit?: boolean; General?: boolean }>;
  }>;
  MaintenanceWindowStartTime?: Readonly<{ DayOfWeek?: string; TimeOfDay?: string; TimeZone?: string }>;
  PendingAuthenticationStrategy?: string;
  PendingDataReplicationMode?: string;
  PendingDataReplicationMetadata?: MqDataReplicationMetadata;
  PendingEngineVersion?: string;
  PendingHostInstanceType?: string;
  PendingLdapServerMetadata?: MqLdapServerMetadata;
  PendingSecurityGroups?: readonly string[];
  PendingStorageSize?: number;
  PubliclyAccessible?: boolean;
  StorageSize?: number;
  Tags?: Readonly<Record<string, string>>;
  BrokerInstances?: readonly Readonly<{
    Endpoints?: readonly string[];
    IpAddress?: string;
  }>[];
}>;

export type MqListBrokersResponse = Readonly<{
  NextToken?: string;
  BrokerSummaries?: readonly Readonly<{ BrokerId?: string }>[];
}>;
export type MqSdk = Readonly<{
  MqClient: new (options: AwsSdkClientOptions) => AwsSdkClient;
  ListBrokersCommand: AwsSdkCommandConstructor;
  DescribeBrokerCommand: AwsSdkCommandConstructor;
}>;
