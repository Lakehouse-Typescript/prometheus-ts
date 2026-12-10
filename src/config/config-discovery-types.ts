import { type HttpTlsConfig, type HttpClientConfig } from './config-runtime-types.js';

export type StaticConfig = Readonly<{
  targets: readonly string[];
  labels: Readonly<Record<string, string>>;
}>;

export type FileSdConfig = Readonly<{
  files: readonly string[];
  refreshIntervalMs: number;
}>;

export type DnsSdType = 'A' | 'AAAA' | 'SRV' | 'MX' | 'NS';

export type ScrapeProtocol =
  | 'PrometheusProto'
  | 'PrometheusText0.0.4'
  | 'PrometheusText1.0.0'
  | 'OpenMetricsText0.0.1'
  | 'OpenMetricsText1.0.0'
  | 'OpenMetricsText2.0.0'
  | 'OpenMetricsText2.0.0-rc';

export type MetricNameEscapingScheme = 'allow-utf-8' | 'underscores' | 'dots' | 'values';

export const supportedScrapeProtocols = Object.freeze([
  'PrometheusProto',
  'OpenMetricsText1.0.0',
  'OpenMetricsText0.0.1',
  'PrometheusText1.0.0',
  'PrometheusText0.0.4',
] as const satisfies readonly ScrapeProtocol[]);

export const openMetrics2ScrapeProtocols = Object.freeze([
  'OpenMetricsText2.0.0',
  'OpenMetricsText2.0.0-rc',
] as const satisfies readonly ScrapeProtocol[]);

export const defaultScrapeProtocols = Object.freeze([
  'OpenMetricsText1.0.0',
  'OpenMetricsText0.0.1',
  'PrometheusText1.0.0',
  'PrometheusText0.0.4',
] as const satisfies readonly ScrapeProtocol[]);

export const startTimestampScrapeProtocols = Object.freeze([
  'PrometheusProto',
  'OpenMetricsText1.0.0',
  'OpenMetricsText0.0.1',
  'PrometheusText0.0.4',
] as const satisfies readonly ScrapeProtocol[]);

export type PrometheusConfigOptions = Readonly<{
  preferStartTimestampProtocols?: boolean;
  enableOpenMetrics2?: boolean;
}>;

export type DnsSdConfig = Readonly<{
  names: readonly string[];
  type: DnsSdType;
  port?: number;
  refreshIntervalMs: number;
}>;

export type HttpSdConfig = Readonly<{
  url: string;
  refreshIntervalMs: number;
  httpConfig?: HttpClientConfig;
}>;

export type Ec2SdFilter = Readonly<{
  name: string;
  values: readonly string[];
}>;

export type AwsSdCommonConfig = Readonly<{
  endpoint?: string;
  region?: string;
  accessKey?: string;
  secretKey?: string;
  profile?: string;
  roleArn?: string;
  externalId?: string;
  httpConfig?: HttpClientConfig;
}>;

export type Ec2SdConfig = AwsSdCommonConfig & Readonly<{
  refreshIntervalMs: number;
  port: number;
  filters: readonly Ec2SdFilter[];
}>;

export type EcsSdConfig = AwsSdCommonConfig & Readonly<{
  refreshIntervalMs: number;
  port: number;
  clusters: readonly string[];
  requestConcurrency: number;
}>;

export type LightsailSdConfig = AwsSdCommonConfig & Readonly<{
  refreshIntervalMs: number;
  port: number;
}>;

export type ElasticacheSdConfig = AwsSdCommonConfig & Readonly<{
  refreshIntervalMs: number;
  port: number;
  clusters: readonly string[];
  requestConcurrency: number;
}>;

export type MskSdConfig = AwsSdCommonConfig & Readonly<{
  refreshIntervalMs: number;
  port: number;
  clusters: readonly string[];
  requestConcurrency: number;
}>;

export type MqSdConfig = AwsSdCommonConfig & Readonly<{
  refreshIntervalMs: number;
  requestConcurrency: number;
}>;

export type RdsSdConfig = AwsSdCommonConfig & Readonly<{
  refreshIntervalMs: number;
  port: number;
  clusters: readonly string[];
  filters: readonly Ec2SdFilter[];
  requestConcurrency: number;
}>;

export type DigitalOceanSdRole = 'droplets' | 'databases';

export type DigitalOceanSdConfig = Readonly<{
  role: DigitalOceanSdRole;
  refreshIntervalMs: number;
  port: number;
  httpConfig?: HttpClientConfig;
}>;

export type GceSdConfig = Readonly<{
  project: string;
  zone: string;
  filter?: string;
  refreshIntervalMs: number;
  port: number;
  tagSeparator: string;
}>;

export type AzureSdAuthenticationMethod = 'OAuth' | 'ManagedIdentity' | 'SDK' | 'WorkloadIdentity';

export type AzureSdConfig = Readonly<{
  environment: string;
  port: number;
  subscriptionId: string;
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  refreshIntervalMs: number;
  authenticationMethod: AzureSdAuthenticationMethod;
  resourceGroup?: string;
  httpConfig?: HttpClientConfig;
}>;

export type HetznerSdRole = 'hcloud' | 'robot';

export type HetznerSdConfig = Readonly<{
  role: HetznerSdRole;
  refreshIntervalMs: number;
  port: number;
  labelSelector?: string;
  httpConfig?: HttpClientConfig;
}>;

export type IonosSdConfig = Readonly<{
  datacenterId: string;
  refreshIntervalMs: number;
  port: number;
  httpConfig?: HttpClientConfig;
}>;

export type VultrSdConfig = Readonly<{
  refreshIntervalMs: number;
  port: number;
  httpConfig?: HttpClientConfig;
}>;

export type LinodeSdConfig = Readonly<{
  region: string;
  tagSeparator: string;
  refreshIntervalMs: number;
  port: number;
  httpConfig?: HttpClientConfig;
}>;

export type ScalewaySdRole = 'instance' | 'baremetal';

export type ScalewaySdConfig = Readonly<{
  role: ScalewaySdRole;
  projectId: string;
  apiUrl: string;
  zone: string;
  accessKey: string;
  secretKey?: string;
  secretKeyFile?: string;
  nameFilter: string;
  tagsFilter: readonly string[];
  refreshIntervalMs: number;
  port: number;
  httpConfig?: HttpClientConfig;
}>;

export type NomadSdConfig = Readonly<{
  allowStale: boolean;
  namespace: string;
  refreshIntervalMs: number;
  region: string;
  server: string;
  tagSeparator: string;
  httpConfig?: HttpClientConfig;
}>;

export type EurekaSdConfig = Readonly<{
  server: string;
  refreshIntervalMs: number;
  httpConfig?: HttpClientConfig;
}>;

export type MarathonSdConfig = Readonly<{
  servers: readonly string[];
  refreshIntervalMs: number;
  authToken?: string;
  authTokenFile?: string;
  httpConfig?: HttpClientConfig;
}>;

export type OpenStackSdRole = 'instance' | 'hypervisor' | 'loadbalancer';

export type OpenStackSdConfig = Readonly<{
  identityEndpoint?: string;
  username?: string;
  userId?: string;
  password?: string;
  passwordFile?: string;
  projectName?: string;
  projectId?: string;
  domainName?: string;
  domainId?: string;
  applicationCredentialName?: string;
  applicationCredentialId?: string;
  applicationCredentialSecret?: string;
  applicationCredentialSecretFile?: string;
  role: OpenStackSdRole;
  region: string;
  refreshIntervalMs: number;
  port: number;
  allTenants: boolean;
  availability: 'public' | 'admin' | 'internal';
  tlsConfig?: HttpTlsConfig;
}>;

export type PuppetDbSdConfig = Readonly<{
  url: string;
  query: string;
  includeParameters: boolean;
  refreshIntervalMs: number;
  port: number;
  httpConfig?: HttpClientConfig;
}>;

export type UyuniSdConfig = Readonly<{
  server: string;
  username: string;
  password: string;
  entitlement: string;
  separator: string;
  refreshIntervalMs: number;
  httpConfig?: HttpClientConfig;
}>;

export type OvhCloudSdConfig = Readonly<{
  endpoint: string;
  applicationKey: string;
  applicationSecret: string;
  consumerKey: string;
  refreshIntervalMs: number;
  service: 'dedicated_server' | 'vps';
  httpConfig?: HttpClientConfig;
}>;

export type OutscaleSdConfig = Readonly<{
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey?: string;
  secretKeyFile?: string;
  refreshIntervalMs: number;
  port: number;
  httpConfig?: HttpClientConfig;
}>;

export type TritonSdConfig = Readonly<{
  account: string;
  role: 'container' | 'cn';
  dnsSuffix: string;
  endpoint: string;
  groups: readonly string[];
  port: number;
  refreshIntervalMs: number;
  version: number;
  httpConfig?: HttpClientConfig;
}>;

export type StackitSdConfig = Readonly<{
  project: string;
  region: string;
  endpoint: string;
  port: number;
  refreshIntervalMs: number;
  serviceAccountKey?: string;
  serviceAccountKeyFile?: string;
  privateKey?: string;
  privateKeyFile?: string;
  credentialsFilePath?: string;
  httpConfig?: HttpClientConfig;
}>;

export type KumaSdConfig = Readonly<{
  server: string;
  clientId: string;
  refreshIntervalMs: number;
  fetchTimeoutMs: number;
  httpConfig?: HttpClientConfig;
}>;

export type OciSdAuth = 'api_key' | 'instance_principal';

export type OciSdConfig = Readonly<{
  auth: OciSdAuth;
  tenancy?: string;
  user?: string;
  fingerprint?: string;
  keyFile?: string;
  keyPassphrase?: string;
  keyPassphraseFile?: string;
  region: string;
  compartments: readonly string[];
  port: number;
  refreshIntervalMs: number;
  httpConfig?: HttpClientConfig;
}>;

export type ZooKeeperSdConfig = Readonly<{
  servers: readonly string[];
  paths: readonly string[];
  timeoutMs: number;
}>;

export type NerveSdConfig = ZooKeeperSdConfig;

export type ServersetSdConfig = ZooKeeperSdConfig;

export type MobySdFilter = Readonly<{
  name: string;
  values: readonly string[];
}>;

export type DockerSdConfig = Readonly<{
  apiUrl: string;
  socketPath?: string;
  filters: readonly MobySdFilter[];
  hostNetworkingHost: string;
  matchFirstNetwork: boolean;
  port: number;
  refreshIntervalMs: number;
  httpConfig?: HttpClientConfig;
}>;

export type DockerSwarmSdRole = 'services' | 'tasks' | 'nodes';

export type DockerSwarmSdConfig = Readonly<{
  apiUrl: string;
  socketPath?: string;
  filters: readonly MobySdFilter[];
  role: DockerSwarmSdRole;
  port: number;
  refreshIntervalMs: number;
  httpConfig?: HttpClientConfig;
}>;

export type ConsulSdConfig = Readonly<{
  server: string;
  pathPrefix: string;
  token?: string;
  datacenter?: string;
  namespace?: string;
  partition?: string;
  scheme: 'http' | 'https';
  services: readonly string[];
  filter?: string;
  healthFilter?: string;
  tags: readonly string[];
  nodeMeta: Readonly<Record<string, string>>;
  tagSeparator: string;
  allowStale: boolean;
  refreshIntervalMs: number;
  httpConfig?: HttpClientConfig;
}>;

export type KubernetesSdRole = 'node' | 'pod' | 'service' | 'endpoints' | 'endpointslice' | 'ingress';

export type KubernetesSelectorRole = KubernetesSdRole;

export type KubernetesSdConfig = Readonly<{
  apiServer?: string;
  role: KubernetesSdRole;
  kubeconfigFile?: string;
  namespaces: Readonly<{ ownNamespace: boolean; names: readonly string[] }>;
  selectors: readonly Readonly<{ role: KubernetesSelectorRole; label?: string; field?: string }>[];
  attachMetadata: Readonly<{
    node: boolean;
    namespace: boolean;
    deployment: boolean;
    job: boolean;
    cronjob: boolean;
  }>;
  httpConfig?: HttpClientConfig;
}>;
