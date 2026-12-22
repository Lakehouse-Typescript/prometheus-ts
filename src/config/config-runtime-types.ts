import { type RelabelConfig } from "../relabeling/index.js";
import { type MetricNameValidationScheme } from "../model/labels.js";
import { type StaticConfig, type FileSdConfig, type ScrapeProtocol, type MetricNameEscapingScheme, type DnsSdConfig, type HttpSdConfig, type Ec2SdConfig, type EcsSdConfig, type LightsailSdConfig, type ElasticacheSdConfig, type MskSdConfig, type MqSdConfig, type RdsSdConfig, type DigitalOceanSdConfig, type GceSdConfig, type AzureSdConfig, type HetznerSdConfig, type IonosSdConfig, type VultrSdConfig, type LinodeSdConfig, type ScalewaySdConfig, type NomadSdConfig, type EurekaSdConfig, type MarathonSdConfig, type OpenStackSdConfig, type PuppetDbSdConfig, type UyuniSdConfig, type OvhCloudSdConfig, type OutscaleSdConfig, type TritonSdConfig, type StackitSdConfig, type KumaSdConfig, type OciSdConfig, type NerveSdConfig, type ServersetSdConfig, type DockerSdConfig, type DockerSwarmSdConfig, type ConsulSdConfig, type KubernetesSdConfig } from './config-discovery-types.js';

export type HttpTlsConfig = Readonly<{
  ca?: string;
  caFile?: string;
  cert?: string;
  certFile?: string;
  key?: string;
  keyFile?: string;
  serverName?: string;
  insecureSkipVerify: boolean;
  minVersion?: 'TLS10' | 'TLS11' | 'TLS12' | 'TLS13';
  maxVersion?: 'TLS10' | 'TLS11' | 'TLS12' | 'TLS13';
}>;

export type TracingConfig = Readonly<{
  clientType: 'grpc' | 'http';
  endpoint: string;
  samplingFraction: number;
  insecure: boolean;
  headers: Readonly<Record<string, string>>;
  compression?: 'gzip';
  timeoutMs: number;
  tlsConfig?: HttpTlsConfig;
}>;

export type HttpHeaderConfig = Readonly<{
  values: readonly string[];
  secrets: readonly string[];
  files: readonly string[];
}>;

export type HttpOAuth2Config = Readonly<{
  clientId: string;
  grantType: 'client_credentials' | 'urn:ietf:params:oauth:grant-type:jwt-bearer';
  clientSecret?: string;
  clientSecretFile?: string;
  clientCertificateKey?: string;
  clientCertificateKeyFile?: string;
  clientCertificateKeyId?: string;
  signatureAlgorithm: 'RS256' | 'RS384' | 'RS512';
  issuer?: string;
  audience?: string;
  claims: Readonly<Record<string, string>>;
  scopes: readonly string[];
  tokenUrl: string;
  endpointParams: Readonly<Record<string, string>>;
  tlsConfig?: HttpTlsConfig;
  proxyUrl?: string;
  noProxy?: string;
  proxyFromEnvironment?: boolean;
  proxyConnectHeader?: Readonly<Record<string, readonly string[]>>;
}>;

export type AlertmanagerTlsConfig = HttpTlsConfig;

export type HttpClientConfig = Readonly<{
  basicAuth?: Readonly<{
    username?: string;
    usernameFile?: string;
    password?: string;
    passwordFile?: string;
  }>;
  authorization?: Readonly<{
    type: string;
    credentials?: string;
    credentialsFile?: string;
  }>;
  bearerToken?: string;
  bearerTokenFile?: string;
  oauth2?: HttpOAuth2Config;
  tlsConfig?: HttpTlsConfig;
  followRedirects: boolean;
  enableHttp2?: boolean;
  proxyUrl?: string;
  noProxy?: string;
  proxyFromEnvironment: boolean;
  proxyConnectHeader: Readonly<Record<string, readonly string[]>>;
  httpHeaders: Readonly<Record<string, HttpHeaderConfig>>;
}>;

export type AlertmanagerHttpConfig = HttpClientConfig;

export type AlertmanagerConfig = Readonly<{
  apiVersion: 'v2';
  pathPrefix: string;
  scheme: 'http' | 'https';
  timeoutMs: number;
  httpConfig?: AlertmanagerHttpConfig;
  staticConfigs: readonly StaticConfig[];
  relabelConfigs: readonly RelabelConfig[];
  alertRelabelConfigs?: readonly RelabelConfig[];
}> & Partial<ServiceDiscoveryConfigs>;

export type RemoteWriteQueueConfig = Readonly<{
  minShards?: number;
  maxShards?: number;
  retryOnHttp429?: boolean;
  capacity: number;
  maxMemoryBytes?: number;
  maxInFlightBytes?: number;
  maxDiskBytes: number;
  maxSamplesPerSend: number;
  batchSendDeadlineMs?: number;
  sampleAgeLimitMs?: number;
  shardByLabels?: readonly string[];
  minBackoffMs: number;
  maxBackoffMs: number;
}>;

export type RemoteWriteConfig = Readonly<{
  name?: string;
  url: string;
  timeoutMs: number;
  protobufMessage: 'prometheus.WriteRequest' | 'io.prometheus.write.v2.Request';
  mode: 'none' | 'stateless' | 'stateless-st';
  sendExemplars: boolean;
  sendNativeHistograms: boolean;
  convertNHCBToClassic?: boolean;
  sendMetadata: boolean;
  headers: Readonly<Record<string, string>>;
  httpConfig?: AlertmanagerHttpConfig;
  writeRelabelConfigs: readonly RelabelConfig[];
  queueConfig: RemoteWriteQueueConfig;
}>;

export type RemoteReadConfig = Readonly<{
  name?: string;
  url: string;
  timeoutMs: number;
  requiredMatchers: Readonly<Record<string, string>>;
  readRecent: boolean;
  filterExternalLabels: boolean;
  headers: Readonly<Record<string, string>>;
  httpConfig?: HttpClientConfig;
}>;

export type OtlpTranslationStrategy =
  | 'UnderscoreEscapingWithSuffixes'
  | 'UnderscoreEscapingWithoutSuffixes'
  | 'NoUTF8EscapingWithSuffixes'
  | 'NoTranslation';

export type OtlpConfig = Readonly<{
  translationStrategy: OtlpTranslationStrategy;
  promoteResourceAttributes: readonly string[];
  promoteAllResourceAttributes: boolean;
  ignoreResourceAttributes: readonly string[];
  keepIdentifyingResourceAttributes: boolean;
  convertHistogramsToNHCB: boolean;
  promoteScopeMetadata: boolean;
  labelNameUnderscoreSanitization: boolean;
  labelNamePreserveMultipleUnderscores: boolean;
}>;

export type ScrapeConfig = Readonly<{
  jobName: string;
  scrapeFailureLogFile?: string;
  extraScrapeMetrics: boolean;
  scheme: 'http' | 'https';
  metricsPath: string;
  params?: Readonly<Record<string, readonly string[]>>;
  scrapeIntervalMs: number;
  scrapeTimeoutMs: number;
  honorLabels: boolean;
  honorTimestamps: boolean;
  trackTimestampsStaleness: boolean;
  scrapeNativeHistograms: boolean;
  convertClassicHistogramsToNHCB: boolean;
  alwaysScrapeClassicHistograms: boolean;
  nativeHistogramBucketLimit: number;
  nativeHistogramMinBucketFactor: number;
  scrapeProtocols: readonly ScrapeProtocol[];
  scrapeProtocolsWithNativeHistograms: readonly ScrapeProtocol[];
  scrapeProtocolsWithoutNativeHistograms: readonly ScrapeProtocol[];
  fallbackScrapeProtocol?: ScrapeProtocol;
  metricNameValidationScheme: MetricNameValidationScheme;
  metricNameEscapingScheme: MetricNameEscapingScheme;
  enableCompression: boolean;
  bodySizeLimitBytes: number;
  sampleLimit: number;
  targetLimit: number;
  keepDroppedTargets: number;
  labelLimit: number;
  labelNameLengthLimit: number;
  labelValueLengthLimit: number;
  httpConfig?: HttpClientConfig;
  relabelConfigs: readonly RelabelConfig[];
  metricRelabelConfigs: readonly RelabelConfig[];
  staticConfigs: readonly StaticConfig[];
  fileSdConfigs: readonly FileSdConfig[];
  dnsSdConfigs: readonly DnsSdConfig[];
  httpSdConfigs: readonly HttpSdConfig[];
  consulSdConfigs: readonly ConsulSdConfig[];
  kubernetesSdConfigs: readonly KubernetesSdConfig[];
  ec2SdConfigs: readonly Ec2SdConfig[];
  ecsSdConfigs: readonly EcsSdConfig[];
  lightsailSdConfigs: readonly LightsailSdConfig[];
  elasticacheSdConfigs: readonly ElasticacheSdConfig[];
  mskSdConfigs: readonly MskSdConfig[];
  mqSdConfigs: readonly MqSdConfig[];
  rdsSdConfigs: readonly RdsSdConfig[];
  digitalOceanSdConfigs: readonly DigitalOceanSdConfig[];
  gceSdConfigs: readonly GceSdConfig[];
  azureSdConfigs: readonly AzureSdConfig[];
  hetznerSdConfigs: readonly HetznerSdConfig[];
  ionosSdConfigs: readonly IonosSdConfig[];
  vultrSdConfigs: readonly VultrSdConfig[];
  linodeSdConfigs: readonly LinodeSdConfig[];
  scalewaySdConfigs: readonly ScalewaySdConfig[];
  nomadSdConfigs: readonly NomadSdConfig[];
  eurekaSdConfigs: readonly EurekaSdConfig[];
  marathonSdConfigs: readonly MarathonSdConfig[];
  openstackSdConfigs: readonly OpenStackSdConfig[];
  puppetDbSdConfigs: readonly PuppetDbSdConfig[];
  uyuniSdConfigs: readonly UyuniSdConfig[];
  ovhCloudSdConfigs: readonly OvhCloudSdConfig[];
  outscaleSdConfigs: readonly OutscaleSdConfig[];
  tritonSdConfigs: readonly TritonSdConfig[];
  stackitSdConfigs: readonly StackitSdConfig[];
  kumaSdConfigs: readonly KumaSdConfig[];
  ociSdConfigs: readonly OciSdConfig[];
  nerveSdConfigs: readonly NerveSdConfig[];
  serversetSdConfigs: readonly ServersetSdConfig[];
  dockerSdConfigs: readonly DockerSdConfig[];
  dockerSwarmSdConfigs: readonly DockerSwarmSdConfig[];
}>;

export type ServiceDiscoveryConfigs = Pick<ScrapeConfig,
  | 'fileSdConfigs'
  | 'dnsSdConfigs'
  | 'httpSdConfigs'
  | 'consulSdConfigs'
  | 'kubernetesSdConfigs'
  | 'ec2SdConfigs'
  | 'ecsSdConfigs'
  | 'lightsailSdConfigs'
  | 'elasticacheSdConfigs'
  | 'mskSdConfigs'
  | 'mqSdConfigs'
  | 'rdsSdConfigs'
  | 'digitalOceanSdConfigs'
  | 'gceSdConfigs'
  | 'azureSdConfigs'
  | 'hetznerSdConfigs'
  | 'ionosSdConfigs'
  | 'vultrSdConfigs'
  | 'linodeSdConfigs'
  | 'scalewaySdConfigs'
  | 'nomadSdConfigs'
  | 'eurekaSdConfigs'
  | 'marathonSdConfigs'
  | 'openstackSdConfigs'
  | 'puppetDbSdConfigs'
  | 'uyuniSdConfigs'
  | 'ovhCloudSdConfigs'
  | 'outscaleSdConfigs'
  | 'tritonSdConfigs'
  | 'stackitSdConfigs'
  | 'kumaSdConfigs'
  | 'ociSdConfigs'
  | 'nerveSdConfigs'
  | 'serversetSdConfigs'
  | 'dockerSdConfigs'
  | 'dockerSwarmSdConfigs'
>;

export type PrometheusConfig = Readonly<{
  scrapeIntervalMs: number;
  scrapeTimeoutMs: number;
  evaluationIntervalMs: number;
  ruleQueryOffsetMs: number;
  retentionTimeMs: number;
  retentionSizeBytes?: number;
  queryMaxSeries: number;
  queryMaxSamplesRead: number;
  queryMaxDurationMs?: number;
  queryLogFile?: string;
  scrapeFailureLogFile?: string;
  extraScrapeMetrics: boolean;
  outOfOrderTimeWindowMs: number;
  maxExemplars: number;
  metricNameValidationScheme: MetricNameValidationScheme;
  externalLabels: Readonly<Record<string, string>>;
  alertmanagerConfigs: readonly AlertmanagerConfig[];
  remoteWriteConfigs: readonly RemoteWriteConfig[];
  remoteReadConfigs: readonly RemoteReadConfig[];
  tracing: TracingConfig;
  otlp: OtlpConfig;
  alertRelabelConfigs: readonly RelabelConfig[];
  ruleFiles: readonly string[];
  scrapeConfigFiles: readonly string[];
  scrapeConfigs: readonly ScrapeConfig[];
}>;
