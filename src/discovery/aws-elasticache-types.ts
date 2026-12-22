import type { AwsSdkClient, AwsSdkClientOptions, AwsSdkCommandConstructor } from './aws-sdk-types.js';

export type ElastiCacheTag = Readonly<{ Key?: string; Value?: string }>;
export type ElastiCacheEndpoint = Readonly<{ Address?: string; Port?: number }>;
export type CacheUsageLimits = Readonly<{
  DataStorage?: Readonly<{ Maximum?: number; Minimum?: number; Unit?: string }>;
  ECPUPerSecond?: Readonly<{ Maximum?: number; Minimum?: number }>;
}>;

export type ServerlessCache = Readonly<{
  ARN?: string;
  ServerlessCacheName?: string;
  Status?: string;
  Engine?: string;
  FullEngineVersion?: string;
  MajorEngineVersion?: string;
  Description?: string;
  CreateTime?: Date;
  KmsKeyId?: string;
  UserGroupId?: string;
  DailySnapshotTime?: string;
  SnapshotRetentionLimit?: number;
  Endpoint?: ElastiCacheEndpoint;
  ReaderEndpoint?: ElastiCacheEndpoint;
  SecurityGroupIds?: readonly string[];
  SubnetIds?: readonly string[];
  CacheUsageLimits?: CacheUsageLimits;
}>;

export type CacheCluster = Readonly<{
  ARN?: string;
  AtRestEncryptionEnabled?: boolean;
  AuthTokenEnabled?: boolean;
  AuthTokenLastModifiedDate?: Date;
  AutoMinorVersionUpgrade?: boolean;
  CacheClusterCreateTime?: Date;
  CacheClusterId?: string;
  CacheClusterStatus?: string;
  CacheNodeType?: string;
  CacheParameterGroup?: Readonly<{ CacheParameterGroupName?: string }>;
  CacheSubnetGroupName?: string;
  ClientDownloadLandingPage?: string;
  ConfigurationEndpoint?: ElastiCacheEndpoint;
  Engine?: string;
  EngineVersion?: string;
  IpDiscovery?: string;
  NetworkType?: string;
  NotificationConfiguration?: Readonly<{ TopicArn?: string; TopicStatus?: string }>;
  NumCacheNodes?: number;
  PreferredAvailabilityZone?: string;
  PreferredMaintenanceWindow?: string;
  PreferredOutpostArn?: string;
  ReplicationGroupId?: string;
  ReplicationGroupLogDeliveryEnabled?: boolean;
  SnapshotRetentionLimit?: number;
  SnapshotWindow?: string;
  TransitEncryptionEnabled?: boolean;
  TransitEncryptionMode?: string;
  LogDeliveryConfigurations?: readonly Readonly<{
    DestinationType?: string;
    LogFormat?: string;
    LogType?: string;
    Status?: string;
    Message?: string;
    DestinationDetails?: Readonly<{
      CloudWatchLogsDetails?: Readonly<{ LogGroup?: string }>;
      KinesisFirehoseDetails?: Readonly<{ DeliveryStream?: string }>;
    }>;
  }>[];
  PendingModifiedValues?: Readonly<{
    AuthTokenStatus?: string;
    CacheNodeType?: string;
    EngineVersion?: string;
    NumCacheNodes?: number;
    TransitEncryptionEnabled?: boolean;
    TransitEncryptionMode?: string;
    CacheNodeIdsToRemove?: readonly string[];
  }>;
  SecurityGroups?: readonly Readonly<{
    SecurityGroupId?: string; Status?: string;
  }>[];
  CacheNodes?: readonly Readonly<{
    CacheNodeId?: string;
    CacheNodeStatus?: string;
    CacheNodeCreateTime?: Date;
    CustomerAvailabilityZone?: string;
    CustomerOutpostArn?: string;
    SourceCacheNodeId?: string;
    ParameterGroupStatus?: string;
    Endpoint?: ElastiCacheEndpoint;
  }>[];
}>;

export type ElastiCacheServerlessResponse = Readonly<{ ServerlessCaches?: readonly ServerlessCache[]; NextToken?: string }>;
export type ElastiCacheClustersResponse = Readonly<{ CacheClusters?: readonly CacheCluster[]; Marker?: string }>;
export type ElastiCacheTagsResponse = Readonly<{ TagList?: readonly ElastiCacheTag[] }>;
export type ElastiCacheSdk = Readonly<{
  ElastiCacheClient: new (options: AwsSdkClientOptions) => AwsSdkClient;
  DescribeServerlessCachesCommand: AwsSdkCommandConstructor;
  DescribeCacheClustersCommand: AwsSdkCommandConstructor;
  ListTagsForResourceCommand: AwsSdkCommandConstructor;
}>;
