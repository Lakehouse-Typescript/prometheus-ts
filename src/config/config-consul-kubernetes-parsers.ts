import { parseDuration } from "../util/duration.js";
import { type HttpSdConfig, type ConsulSdConfig, type KubernetesSdRole, type KubernetesSdConfig } from './config-discovery-types.js';
import { type ServiceDiscoveryConfigs } from './config-runtime-types.js';
import { asRecord, asString, asBoolean, parseLabelMap, rejectUnsupportedKeys, optionalString, optionalNonEmptyString, optionalProperty } from './config-basic-parsers.js';
import {
  httpClientConfigKeys,
  inlineHttpClientConfigFields,
  parseHttpClientConfigFromRecord,
} from './config-http-parsers.js';
import { parseFileSdConfigs, parseDnsSdConfigs } from './config-static-discovery-parsers.js';
import { parseGceSdConfigs, parseAzureSdConfigs, parseEc2SdConfigs, parseEcsSdConfigs, parseLightsailSdConfigs, parseElasticacheSdConfigs, parseMskSdConfigs, parseMqSdConfigs, parseRdsSdConfigs, parseDigitalOceanSdConfigs, parseHetznerSdConfigs, parseIonosSdConfigs, parseVultrSdConfigs, parseLinodeSdConfigs, parseScalewaySdConfigs, parseNomadSdConfigs, parseEurekaSdConfigs, parseMarathonSdConfigs, parseOpenStackSdConfigs, parsePuppetDbSdConfigs, parseUyuniSdConfigs, parseOvhCloudSdConfigs, parseOutscaleSdConfigs, parseTritonSdConfigs, parseStackitSdConfigs, parseKumaSdConfigs, parseOciSdConfigs, parseNerveSdConfigs, parseServersetSdConfigs, parseDockerSdConfigs, parseDockerSwarmSdConfigs, parseAwsSdConfigs } from './config-provider-list-parsers.js';

export const serviceDiscoveryConfigKeys = Object.freeze([
  'aws_sd_configs', 'azure_sd_configs', 'consul_sd_configs', 'digitalocean_sd_configs',
  'docker_sd_configs', 'dockerswarm_sd_configs', 'dns_sd_configs', 'ec2_sd_configs', 'ecs_sd_configs',
  'eureka_sd_configs', 'file_sd_configs', 'gce_sd_configs', 'hetzner_sd_configs', 'http_sd_configs',
  'ionos_sd_configs', 'kubernetes_sd_configs', 'linode_sd_configs', 'lightsail_sd_configs',
  'marathon_sd_configs', 'msk_sd_configs', 'mq_sd_configs', 'nomad_sd_configs', 'oci_sd_configs',
  'openstack_sd_configs', 'ovhcloud_sd_configs', 'outscale_sd_configs', 'puppetdb_sd_configs',
  'rds_sd_configs', 'scaleway_sd_configs', 'serverset_sd_configs', 'stackit_sd_configs', 'triton_sd_configs',
  'uyuni_sd_configs', 'vultr_sd_configs', 'nerve_sd_configs', 'kuma_sd_configs',
]);

export function parseHttpSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly HttpSdConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError(`${contextPrefix}.${jobName}.http_sd_configs must be a sequence`);}
  return Object.freeze(value.map((input, index): HttpSdConfig => {
    const context = `${contextPrefix}.${jobName}.http_sd_configs[${index}]`;
    const record = asRecord(input, context);
    const directHttpConfig = inlineHttpClientConfigFields(record);
    rejectUnsupportedKeys(record, [
      'url', 'refresh_interval', 'http_config', ...Object.keys(directHttpConfig),
    ], context);
    if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
      throw new TypeError(`${context} mixes nested and inline HTTP settings`);
    }
    const urlText = asString(record.url, `${context}.url`);
    let url: URL;
    try {
      url = new URL(urlText);
    } catch {
      throw new TypeError(`${context}.url must be an absolute HTTP or HTTPS URL`);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
      throw new TypeError(`${context}.url must be an absolute HTTP or HTTPS URL`);
    }
    if (url.username || url.password || url.hash) {
      throw new TypeError(`${context}.url must not include credentials or a fragment`);
    }
    const refreshIntervalMs = record.refresh_interval === undefined
      ? 60_000
      : parseDuration(asString(record.refresh_interval, `${context}.refresh_interval`));
    if (refreshIntervalMs <= 0) {throw new RangeError(`${context}.refresh_interval must be positive`);}
    const httpConfig = parseHttpClientConfigFromRecord(
      record,
      directHttpConfig,
      `${context}.http_config`,
      context,
    );
    if (httpConfig?.tlsConfig && url.protocol !== 'https:') {
      const tlsContext = record.http_config === undefined
        ? `${context}.tls_config`
        : `${context}.http_config.tls_config`;
      throw new TypeError(`${tlsContext} requires an https URL`);
    }
    return Object.freeze({
      url: url.toString(),
      refreshIntervalMs,
      ...(httpConfig === undefined ? {} : { httpConfig }),
    });
  }));
}

function parseConsulServer(record: Record<string, unknown>, context: string) {
    const schemeText = record.scheme === undefined ? 'http' : asString(record.scheme, context + '.scheme');
    if (schemeText !== 'http' && schemeText !== 'https') {
      throw new TypeError(context + '.scheme must be http or https');
    }
    const schemeValue = schemeText as ConsulSdConfig['scheme'];
    const server = record.server === undefined ? 'localhost:8500' : asString(record.server, context + '.server');
    let parsedServer: URL;
    try {
      parsedServer = new URL(server.includes('://') ? server : schemeValue + '://' + server);
    } catch {
      throw new TypeError(context + '.server must be a host with an optional port');
    }
    if ((parsedServer.protocol !== 'http:' && parsedServer.protocol !== 'https:')
      || parsedServer.username !== '' || parsedServer.password !== ''
      || parsedServer.pathname !== '/' || parsedServer.search !== '' || parsedServer.hash !== '') {
      throw new TypeError(context + '.server must be an HTTP or HTTPS host with an optional port');
    }
    const effectiveScheme = parsedServer.protocol.slice(0, -1);
    if (effectiveScheme !== schemeValue && server.includes('://')) {
      throw new TypeError(context + '.server URL scheme must match ' + context + '.scheme');
    }
    return { schemeValue, parsedServer };
}

function parseConsulList(value: unknown, key: 'services' | 'tags', context: string): readonly string[] {
  if (value === undefined) {return Object.freeze([]);}
  if (!Array.isArray(value)) {throw new TypeError(context + '.' + key + ' must be a sequence');}
  return Object.freeze(value.map((entry, index) => asString(entry, context + '.' + key + '[' + index + ']')));
}

function parseConsulFields(record: Record<string, unknown>, context: string) {
    const pathPrefix = record.path_prefix === undefined ? '' : optionalString(record.path_prefix, context + '.path_prefix')!;
    if (/[?#]/u.test(pathPrefix)) {throw new TypeError(context + '.path_prefix must not include a query or fragment');}
    const services = parseConsulList(record.services, 'services', context);
    const tags = parseConsulList(record.tags, 'tags', context);
    const nodeMeta = parseLabelMap(record.node_meta, context + '.node_meta');
    const filter = optionalString(record.filter, context + '.filter');
    const healthFilter = optionalString(record.health_filter, context + '.health_filter');
    const tagSeparator = record.tag_separator === undefined
      ? ','
      : optionalString(record.tag_separator, context + '.tag_separator')!;
    const allowStale = asBoolean(record.allow_stale, true, context + '.allow_stale');
    const refreshIntervalMs = record.refresh_interval === undefined
      ? 30_000
      : parseDuration(asString(record.refresh_interval, context + '.refresh_interval'));
    if (refreshIntervalMs <= 0) {throw new RangeError(context + '.refresh_interval must be positive');}
    return {
      pathPrefix,
      ...optionalProperty('token', optionalNonEmptyString(record, 'token', context)),
      ...optionalProperty('datacenter', optionalNonEmptyString(record, 'datacenter', context)),
      ...optionalProperty('namespace', optionalNonEmptyString(record, 'namespace', context)),
      ...optionalProperty('partition', optionalNonEmptyString(record, 'partition', context)),
      services,
      ...optionalProperty('filter', filter),
      ...optionalProperty('healthFilter', healthFilter),
      tags,
      nodeMeta,
      tagSeparator,
      allowStale,
      refreshIntervalMs,
    };
}

function parseConsulHttpConfig(
  record: Record<string, unknown>,
  context: string,
  scheme: string,
  username: string | undefined,
  password: string | undefined,
) {
    const directHttpConfig = inlineHttpClientConfigFields(record);
    const hasDirectHttpConfig = Object.keys(directHttpConfig).length > 0;
    if (record.http_config !== undefined && hasDirectHttpConfig) {
      throw new TypeError(`${context} mixes nested and inline HTTP settings`);
    }
    let httpConfig = parseHttpClientConfigFromRecord(
      record,
      directHttpConfig,
      context + '.http_config',
      context,
    );
    if ((record.http_config !== undefined || hasDirectHttpConfig)
      && (username !== undefined || password !== undefined)
      && (httpConfig?.basicAuth !== undefined || httpConfig?.authorization !== undefined
        || httpConfig?.bearerToken !== undefined || httpConfig?.bearerTokenFile !== undefined
        || httpConfig?.oauth2 !== undefined)) {
      throw new TypeError(
        `${context} username/password conflicts with HTTP authentication`,
      );
    }
    if (username !== undefined || password !== undefined) {
      httpConfig = Object.freeze({
        ...(httpConfig ?? {
          followRedirects: true,
          proxyFromEnvironment: false,
          proxyConnectHeader: Object.freeze({}),
          httpHeaders: Object.freeze({}),
        }),
        basicAuth: Object.freeze({
          ...(username === undefined ? {} : { username }),
          ...(password === undefined ? {} : { password }),
        }),
      });
    }
    if (httpConfig?.tlsConfig && scheme !== 'https') {
      const tlsContext = record.http_config === undefined
        ? context + '.tls_config'
        : context + '.http_config.tls_config';
      throw new TypeError(tlsContext + ' requires scheme https');
    }
    return httpConfig;
}

function parseConsulSdConfig(input: unknown, index: number, jobName: string, contextPrefix: string): ConsulSdConfig {
    const context = contextPrefix + '.' + jobName + '.consul_sd_configs[' + index + ']';
    const record = asRecord(input, context);
    rejectUnsupportedKeys(record, [
      'server', 'path_prefix', 'token', 'datacenter', 'namespace', 'partition', 'scheme',
      'username', 'password', 'services', 'filter', 'health_filter', 'tags', 'node_meta',
      'tag_separator', 'allow_stale', 'refresh_interval', 'http_config',
      ...httpClientConfigKeys,
    ], context);
    const { schemeValue, parsedServer } = parseConsulServer(record, context);
    const fields = parseConsulFields(record, context);
    const username = optionalString(record.username, context + '.username');
    const password = optionalString(record.password, context + '.password');
    const httpConfig = parseConsulHttpConfig(record, context, schemeValue, username, password);
    if (fields.token !== undefined && (
      httpConfig?.authorization !== undefined
      || httpConfig?.bearerToken !== undefined
      || httpConfig?.bearerTokenFile !== undefined
      || httpConfig?.oauth2 !== undefined
    )) {
      throw new TypeError(
        context + '.token cannot be combined with authorization, '
        + 'bearer_token, or oauth2 in HTTP client settings',
      );
    }

    return Object.freeze({
      server: parsedServer.host,
      ...fields,
      scheme: schemeValue,
      ...optionalProperty('httpConfig', httpConfig),
    });
}

export function parseConsulSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly ConsulSdConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError(contextPrefix + '.' + jobName + '.consul_sd_configs must be a sequence');}
  return Object.freeze(value.map((input, index) => parseConsulSdConfig(input, index, jobName, contextPrefix)));
}

const kubernetesRoles: readonly KubernetesSdRole[] = ['node', 'pod', 'service', 'endpoints', 'endpointslice', 'ingress'];
const allowedSelectorRoles: Readonly<Record<KubernetesSdRole, readonly KubernetesSdRole[]>> = {
  node: ['node'],
  pod: ['pod', 'node'],
  service: ['service'],
  endpoints: ['endpoints', 'pod', 'service'],
  endpointslice: ['endpointslice', 'pod', 'service'],
  ingress: ['ingress'],
};

function parseKubernetesRole(value: unknown, context: string): KubernetesSdRole {
  const role = asString(value, `${context}.role`);
  if (!kubernetesRoles.includes(role as KubernetesSdRole)) {
    throw new TypeError(`${context}.role must be node, pod, service, endpoints, endpointslice, or ingress`);
  }
  return role as KubernetesSdRole;
}

function parseKubernetesApiSettings(
  record: Record<string, unknown>,
  role: KubernetesSdRole,
  context: string,
) {
  const apiServer = record.api_server === undefined ? undefined : asString(record.api_server, `${context}.api_server`);
  if (apiServer !== undefined) {
    const parsedApiServer = new URL(apiServer);
    if (parsedApiServer.protocol !== 'http:' && parsedApiServer.protocol !== 'https:') {
      throw new TypeError(`${context}.api_server must use http or https`);
    }
    if (parsedApiServer.username || parsedApiServer.password || parsedApiServer.search || parsedApiServer.hash) {
      throw new TypeError(`${context}.api_server must not include credentials, a query, or a fragment`);
    }
  }
  const kubeconfigFile = record.kubeconfig_file === undefined
    ? undefined
    : asString(record.kubeconfig_file, `${context}.kubeconfig_file`);
  if (apiServer !== undefined && kubeconfigFile !== undefined) {
    throw new TypeError(`${context}.api_server and ${context}.kubeconfig_file are mutually exclusive`);
  }
  const httpKeys = ['basic_auth', 'authorization', 'bearer_token', 'bearer_token_file', 'tls_config'];
  const directHttpConfig = Object.fromEntries(httpKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => [key, record[key]]));
  if (record.http_config !== undefined && Object.keys(directHttpConfig).length > 0) {
    throw new TypeError(`${context}.http_config cannot be combined with top-level HTTP client settings`);
  }
  const httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    `${context}.http_config`,
    context,
  );
  if (httpConfig?.tlsConfig && apiServer && new URL(apiServer).protocol !== 'https:') {
    throw new TypeError(`${context}.tls_config requires an https api_server`);
  }
  if (httpConfig?.followRedirects === false) {
    throw new TypeError(`${context}.http_config.follow_redirects must be true for Kubernetes API discovery`);
  }
  return {
    ...optionalProperty('apiServer', apiServer),
    ...optionalProperty('kubeconfigFile', kubeconfigFile),
    ...optionalProperty('httpConfig', httpConfig),
  };
}

function parseKubernetesNamespaces(
  value: unknown,
  apiServer: string | undefined,
  kubeconfigFile: string | undefined,
  context: string,
) {
  const namespacesRecord = value === undefined ? {} : asRecord(value, `${context}.namespaces`);
  rejectUnsupportedKeys(namespacesRecord, ['own_namespace', 'names'], `${context}.namespaces`);
  const ownNamespace = asBoolean(namespacesRecord.own_namespace, false, `${context}.namespaces.own_namespace`);
  const namesValue = namespacesRecord.names ?? [];
  if (!Array.isArray(namesValue)) {throw new TypeError(`${context}.namespaces.names must be a sequence`);}
  const namespaceNames = namesValue.map((name, index) => asString(name, `${context}.namespaces.names[${index}]`));
  if (new Set(namespaceNames).size !== namespaceNames.length) {
    throw new TypeError(`${context}.namespaces.names must not contain duplicates`);
  }
  if (ownNamespace && (apiServer !== undefined || kubeconfigFile !== undefined)) {
    throw new TypeError(`${context}.namespaces.own_namespace requires in-cluster configuration`);
  }
  return Object.freeze({ ownNamespace, names: Object.freeze(namespaceNames) });
}

function parseKubernetesSelectors(value: unknown, role: KubernetesSdRole, context: string) {
  const rawSelectors = value ?? [];
  if (!Array.isArray(rawSelectors)) {throw new TypeError(`${context}.selectors must be a sequence`);}
  const selectorRoles = new Set<KubernetesSdRole>();
  const selectors = rawSelectors.map((rawSelector, selectorIndex) => {
    const selectorContext = `${context}.selectors[${selectorIndex}]`;
    const selectorRecord = asRecord(rawSelector, selectorContext);
    rejectUnsupportedKeys(selectorRecord, ['role', 'label', 'field'], selectorContext);
    const selectorRoleText = asString(selectorRecord.role, `${selectorContext}.role`);
    const selectorRole = selectorRoleText as KubernetesSdRole;
    if (!kubernetesRoles.includes(selectorRole) || !allowedSelectorRoles[role].includes(selectorRole)) {
      throw new TypeError(`${selectorContext}.role is not supported for Kubernetes ${role} discovery`);
    }
    if (selectorRoles.has(selectorRole)) {throw new TypeError(`${context}.selectors contains duplicate role ${selectorRole}`);}
    selectorRoles.add(selectorRole);
    const label = optionalString(selectorRecord.label, `${selectorContext}.label`);
    const field = optionalString(selectorRecord.field, `${selectorContext}.field`);
    return Object.freeze({ role: selectorRole, ...optionalProperty('label', label), ...optionalProperty('field', field) });
  });
  return { selectors: Object.freeze(selectors), selectorRoles };
}

function parseKubernetesAttachMetadata(
  value: unknown,
  role: KubernetesSdRole,
  selectorRoles: ReadonlySet<KubernetesSdRole>,
  context: string,
): KubernetesSdConfig['attachMetadata'] {
  const attachRecord = value === undefined ? {} : asRecord(value, `${context}.attach_metadata`);
  rejectUnsupportedKeys(attachRecord, ['node', 'namespace', 'deployment', 'job', 'cronjob'], `${context}.attach_metadata`);
  const attachMetadata = Object.freeze({
    node: asBoolean(attachRecord.node, false, `${context}.attach_metadata.node`),
    namespace: asBoolean(attachRecord.namespace, false, `${context}.attach_metadata.namespace`),
    deployment: asBoolean(attachRecord.deployment, false, `${context}.attach_metadata.deployment`),
    job: asBoolean(attachRecord.job, false, `${context}.attach_metadata.job`),
    cronjob: asBoolean(attachRecord.cronjob, false, `${context}.attach_metadata.cronjob`),
  });
  const nodeMetadataRoles: readonly KubernetesSdRole[] = ['pod', 'endpoints', 'endpointslice'];
  const namespaceMetadataRoles: readonly KubernetesSdRole[] = ['pod', 'endpoints', 'endpointslice', 'service', 'ingress'];
  if (attachMetadata.node && !nodeMetadataRoles.includes(role)) {
    throw new TypeError(`${context}.attach_metadata.node is supported for pod, endpoints, and endpointslice roles`);
  }
  if (attachMetadata.namespace && !namespaceMetadataRoles.includes(role)) {
    throw new TypeError(`${context}.attach_metadata.namespace is not supported for ${role} discovery`);
  }
  if ((attachMetadata.deployment || attachMetadata.job || attachMetadata.cronjob) && role !== 'pod') {
    throw new TypeError(`${context}.attach_metadata.deployment, job, and cronjob require the pod role`);
  }
  if (role === 'pod' && selectorRoles.has('node') && !attachMetadata.node) {
    throw new TypeError(`${context}.selectors with role node require attach_metadata.node: true`);
  }
  return attachMetadata;
}

function parseKubernetesSdConfig(input: unknown, index: number, jobName: string, contextPrefix: string): KubernetesSdConfig {
  const context = `${contextPrefix}.${jobName}.kubernetes_sd_configs[${index}]`;
  const record = asRecord(input, context);
  const httpKeys = ['basic_auth', 'authorization', 'bearer_token', 'bearer_token_file', 'tls_config'];
  rejectUnsupportedKeys(record, [
    'api_server', 'role', 'kubeconfig_file', 'namespaces', 'selectors', 'attach_metadata',
    'http_config', ...httpKeys,
  ], context);
  const role = parseKubernetesRole(record.role, context);
  const apiSettings = parseKubernetesApiSettings(record, role, context);
  const namespaces = parseKubernetesNamespaces(record.namespaces, apiSettings.apiServer, apiSettings.kubeconfigFile, context);
  const selectorData = parseKubernetesSelectors(record.selectors, role, context);
  const attachMetadata = parseKubernetesAttachMetadata(record.attach_metadata, role, selectorData.selectorRoles, context);
  return Object.freeze({ ...apiSettings, role, namespaces, selectors: selectorData.selectors, attachMetadata });
}

export function parseKubernetesSdConfigs(value: unknown, jobName: string, contextPrefix = 'scrape_configs'): readonly KubernetesSdConfig[] {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new TypeError(`${contextPrefix}.${jobName}.kubernetes_sd_configs must be a sequence`);}
  return Object.freeze(value.map((input, index) => parseKubernetesSdConfig(input, index, jobName, contextPrefix)));
}

export function parseServiceDiscoveryConfigs(
  record: Record<string, unknown>,
  jobName: string,
  contextPrefix = 'scrape_configs',
): ServiceDiscoveryConfigs {
  const awsSdConfigs = parseAwsSdConfigs(record.aws_sd_configs, jobName, contextPrefix);
  return Object.freeze({
    fileSdConfigs: parseFileSdConfigs(record.file_sd_configs, jobName, contextPrefix),
    dnsSdConfigs: parseDnsSdConfigs(record.dns_sd_configs, jobName, contextPrefix),
    httpSdConfigs: parseHttpSdConfigs(record.http_sd_configs, jobName, contextPrefix),
    consulSdConfigs: parseConsulSdConfigs(record.consul_sd_configs, jobName, contextPrefix),
    kubernetesSdConfigs: parseKubernetesSdConfigs(record.kubernetes_sd_configs, jobName, contextPrefix),
    ec2SdConfigs: Object.freeze([
      ...parseEc2SdConfigs(record.ec2_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.ec2,
    ]),
    ecsSdConfigs: Object.freeze([
      ...parseEcsSdConfigs(record.ecs_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.ecs,
    ]),
    lightsailSdConfigs: Object.freeze([
      ...parseLightsailSdConfigs(record.lightsail_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.lightsail,
    ]),
    elasticacheSdConfigs: Object.freeze([
      ...parseElasticacheSdConfigs(record.elasticache_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.elasticache,
    ]),
    mskSdConfigs: Object.freeze([
      ...parseMskSdConfigs(record.msk_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.msk,
    ]),
    mqSdConfigs: Object.freeze([
      ...parseMqSdConfigs(record.mq_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.mq,
    ]),
    rdsSdConfigs: Object.freeze([
      ...parseRdsSdConfigs(record.rds_sd_configs, jobName, contextPrefix),
      ...awsSdConfigs.rds,
    ]),
    digitalOceanSdConfigs: parseDigitalOceanSdConfigs(record.digitalocean_sd_configs, jobName, contextPrefix),
    gceSdConfigs: parseGceSdConfigs(record.gce_sd_configs, jobName, contextPrefix),
    azureSdConfigs: parseAzureSdConfigs(record.azure_sd_configs, jobName, contextPrefix),
    hetznerSdConfigs: parseHetznerSdConfigs(record.hetzner_sd_configs, jobName, contextPrefix),
    ionosSdConfigs: parseIonosSdConfigs(record.ionos_sd_configs, jobName, contextPrefix),
    vultrSdConfigs: parseVultrSdConfigs(record.vultr_sd_configs, jobName, contextPrefix),
    linodeSdConfigs: parseLinodeSdConfigs(record.linode_sd_configs, jobName, contextPrefix),
    scalewaySdConfigs: parseScalewaySdConfigs(record.scaleway_sd_configs, jobName, contextPrefix),
    nomadSdConfigs: parseNomadSdConfigs(record.nomad_sd_configs, jobName, contextPrefix),
    eurekaSdConfigs: parseEurekaSdConfigs(record.eureka_sd_configs, jobName, contextPrefix),
    marathonSdConfigs: parseMarathonSdConfigs(record.marathon_sd_configs, jobName, contextPrefix),
    openstackSdConfigs: parseOpenStackSdConfigs(record.openstack_sd_configs, jobName, contextPrefix),
    puppetDbSdConfigs: parsePuppetDbSdConfigs(record.puppetdb_sd_configs, jobName, contextPrefix),
    uyuniSdConfigs: parseUyuniSdConfigs(record.uyuni_sd_configs, jobName, contextPrefix),
    ovhCloudSdConfigs: parseOvhCloudSdConfigs(record.ovhcloud_sd_configs, jobName, contextPrefix),
    outscaleSdConfigs: parseOutscaleSdConfigs(record.outscale_sd_configs, jobName, contextPrefix),
    tritonSdConfigs: parseTritonSdConfigs(record.triton_sd_configs, jobName, contextPrefix),
    stackitSdConfigs: parseStackitSdConfigs(record.stackit_sd_configs, jobName, contextPrefix),
    kumaSdConfigs: parseKumaSdConfigs(record.kuma_sd_configs, jobName, contextPrefix),
    ociSdConfigs: parseOciSdConfigs(record.oci_sd_configs, jobName, contextPrefix),
    nerveSdConfigs: parseNerveSdConfigs(record.nerve_sd_configs, jobName, contextPrefix),
    serversetSdConfigs: parseServersetSdConfigs(record.serverset_sd_configs, jobName, contextPrefix),
    dockerSdConfigs: parseDockerSdConfigs(record.docker_sd_configs, jobName, contextPrefix),
    dockerSwarmSdConfigs: parseDockerSwarmSdConfigs(record.dockerswarm_sd_configs, jobName, contextPrefix),
  });
}
