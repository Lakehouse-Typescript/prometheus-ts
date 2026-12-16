import {
  type KubernetesSdRole,
  type KubernetesSdConfig,
} from './config-discovery-types.js';
import {
  asRecord,
  asString,
  asBoolean,
  rejectUnsupportedKeys,
  optionalString,
  optionalProperty,
} from './config-basic-parsers.js';
import {
  parseHttpClientConfigFromRecord,
} from './config-http-parsers.js';

const kubernetesRoles: readonly KubernetesSdRole[] = [
  'node',
  'pod',
  'service',
  'endpoints',
  'endpointslice',
  'ingress',
];
const allowedSelectorRoles: Readonly<
  Record<KubernetesSdRole, readonly KubernetesSdRole[]>
> = {
  node: ['node'],
  pod: ['pod', 'node'],
  service: ['service'],
  endpoints: ['endpoints', 'pod', 'service'],
  endpointslice: ['endpointslice', 'pod', 'service'],
  ingress: ['ingress'],
};

function parseKubernetesRole(
  value: unknown,
  context: string,
): KubernetesSdRole {
  const role = asString(value, `${context}.role`);
  if (!kubernetesRoles.includes(role as KubernetesSdRole)) {
    throw new TypeError(
      `${context}` +
        '.role must be node, pod, service, ' +
        'endpoints, endpointslice, or ingress',
    );
  }
  return role as KubernetesSdRole;
}

function parseKubernetesApiSettings(
  record: Record<string, unknown>,
  role: KubernetesSdRole,
  context: string,
) {
  const apiServer =
    record.api_server === undefined
      ? undefined
      : asString(record.api_server, `${context}.api_server`);
  if (apiServer !== undefined) {
    const parsedApiServer = new URL(apiServer);
    if (
      parsedApiServer.protocol !== 'http:' &&
      parsedApiServer.protocol !== 'https:'
    ) {
      throw new TypeError(`${context}.api_server must use http or https`);
    }
    if (
      parsedApiServer.username ||
      parsedApiServer.password ||
      parsedApiServer.search ||
      parsedApiServer.hash
    ) {
      throw new TypeError(
        `${context}` +
          '.api_server must not include ' +
          'credentials, a query, or a fragment',
      );
    }
  }
  const kubeconfigFile =
    record.kubeconfig_file === undefined
      ? undefined
      : asString(record.kubeconfig_file, `${context}.kubeconfig_file`);
  if (apiServer !== undefined && kubeconfigFile !== undefined) {
    throw new TypeError(
      `${context}` +
        '.api_server and ' +
        `${context}` +
        '.kubeconfig_file are mutually ' +
        'exclusive',
    );
  }
  const httpKeys = [
    'basic_auth',
    'authorization',
    'bearer_token',
    'bearer_token_file',
    'tls_config',
  ];
  const directHttpConfig = Object.fromEntries(
    httpKeys
      .filter((key) => record[key] !== undefined)
      .map((key) => [key, record[key]]),
  );
  if (
    record.http_config !== undefined &&
    Object.keys(directHttpConfig).length > 0
  ) {
    throw new TypeError(
      `${context}` +
        '.http_config cannot be combined with ' +
        'top-level HTTP client settings',
    );
  }
  const httpConfig = parseHttpClientConfigFromRecord(
    record,
    directHttpConfig,
    `${context}.http_config`,
    context,
  );
  if (
    httpConfig?.tlsConfig &&
    apiServer &&
    new URL(apiServer).protocol !== 'https:'
  ) {
    throw new TypeError(`${context}.tls_config requires an https api_server`);
  }
  if (httpConfig?.followRedirects === false) {
    throw new TypeError(
      `${context}` +
        '.http_config.follow_redirects must be ' +
        'true for Kubernetes API discovery',
    );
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
  const namespacesRecord =
    value === undefined ? {} : asRecord(value, `${context}.namespaces`);
  rejectUnsupportedKeys(
    namespacesRecord,
    ['own_namespace', 'names'],
    `${context}.namespaces`,
  );
  const ownNamespace = asBoolean(
    namespacesRecord.own_namespace,
    false,
    `${context}.namespaces.own_namespace`,
  );
  const namesValue = namespacesRecord.names ?? [];
  if (!Array.isArray(namesValue)) {
    throw new TypeError(`${context}.namespaces.names must be a sequence`);
  }
  const namespaceNames = namesValue.map((name, index) =>
    asString(name, `${context}.namespaces.names[${index}]`),
  );
  if (new Set(namespaceNames).size !== namespaceNames.length) {
    throw new TypeError(
      `${context}.namespaces.names must not contain duplicates`,
    );
  }
  if (
    ownNamespace &&
    (apiServer !== undefined || kubeconfigFile !== undefined)
  ) {
    throw new TypeError(
      `${context}.namespaces.own_namespace requires in-cluster configuration`,
    );
  }
  return Object.freeze({ ownNamespace, names: Object.freeze(namespaceNames) });
}

function parseKubernetesSelectors(
  value: unknown,
  role: KubernetesSdRole,
  context: string,
) {
  const rawSelectors = value ?? [];
  if (!Array.isArray(rawSelectors)) {
    throw new TypeError(`${context}.selectors must be a sequence`);
  }
  const selectorRoles = new Set<KubernetesSdRole>();
  const selectors = rawSelectors.map((rawSelector, selectorIndex) => {
    const selectorContext = `${context}.selectors[${selectorIndex}]`;
    const selectorRecord = asRecord(rawSelector, selectorContext);
    rejectUnsupportedKeys(
      selectorRecord,
      ['role', 'label', 'field'],
      selectorContext,
    );
    const selectorRoleText = asString(
      selectorRecord.role,
      `${selectorContext}.role`,
    );
    const selectorRole = selectorRoleText as KubernetesSdRole;
    if (
      !kubernetesRoles.includes(selectorRole) ||
      !allowedSelectorRoles[role].includes(selectorRole)
    ) {
      throw new TypeError(
        `${selectorContext}` +
          '.role is not supported for Kubernetes ' +
          `${role}` +
          ' discovery',
      );
    }
    if (selectorRoles.has(selectorRole)) {
      throw new TypeError(
        `${context}.selectors contains duplicate role ${selectorRole}`,
      );
    }
    selectorRoles.add(selectorRole);
    const label = optionalString(
      selectorRecord.label,
      `${selectorContext}.label`,
    );
    const field = optionalString(
      selectorRecord.field,
      `${selectorContext}.field`,
    );
    return Object.freeze({
      role: selectorRole,
      ...optionalProperty('label', label),
      ...optionalProperty('field', field),
    });
  });
  return { selectors: Object.freeze(selectors), selectorRoles };
}

function parseKubernetesAttachMetadata(
  value: unknown,
  role: KubernetesSdRole,
  selectorRoles: ReadonlySet<KubernetesSdRole>,
  context: string,
): KubernetesSdConfig['attachMetadata'] {
  const attachRecord =
    value === undefined ? {} : asRecord(value, `${context}.attach_metadata`);
  rejectUnsupportedKeys(
    attachRecord,
    ['node', 'namespace', 'deployment', 'job', 'cronjob'],
    `${context}.attach_metadata`,
  );
  const attachMetadata = Object.freeze({
    node: asBoolean(
      attachRecord.node,
      false,
      `${context}.attach_metadata.node`,
    ),
    namespace: asBoolean(
      attachRecord.namespace,
      false,
      `${context}.attach_metadata.namespace`,
    ),
    deployment: asBoolean(
      attachRecord.deployment,
      false,
      `${context}.attach_metadata.deployment`,
    ),
    job: asBoolean(attachRecord.job, false, `${context}.attach_metadata.job`),
    cronjob: asBoolean(
      attachRecord.cronjob,
      false,
      `${context}.attach_metadata.cronjob`,
    ),
  });
  const nodeMetadataRoles: readonly KubernetesSdRole[] = [
    'pod',
    'endpoints',
    'endpointslice',
  ];
  const namespaceMetadataRoles: readonly KubernetesSdRole[] = [
    'pod',
    'endpoints',
    'endpointslice',
    'service',
    'ingress',
  ];
  if (attachMetadata.node && !nodeMetadataRoles.includes(role)) {
    throw new TypeError(
      `${context}` +
        '.attach_metadata.node is supported for ' +
        'pod, endpoints, and endpointslice ' +
        'roles',
    );
  }
  if (attachMetadata.namespace && !namespaceMetadataRoles.includes(role)) {
    throw new TypeError(
      `${context}` +
        '.attach_metadata.namespace is not ' +
        'supported for ' +
        `${role}` +
        ' discovery',
    );
  }
  if (
    (attachMetadata.deployment ||
      attachMetadata.job ||
      attachMetadata.cronjob) &&
    role !== 'pod'
  ) {
    throw new TypeError(
      `${context}` +
        '.attach_metadata.deployment, job, and ' +
        'cronjob require the pod role',
    );
  }
  if (role === 'pod' && selectorRoles.has('node') && !attachMetadata.node) {
    throw new TypeError(
      `${context}.selectors with role node require attach_metadata.node: true`,
    );
  }
  return attachMetadata;
}

function parseKubernetesSdConfig(
  input: unknown,
  index: number,
  jobName: string,
  contextPrefix: string,
): KubernetesSdConfig {
  const context = `${contextPrefix}.${jobName}.kubernetes_sd_configs[${index}]`;
  const record = asRecord(input, context);
  const httpKeys = [
    'basic_auth',
    'authorization',
    'bearer_token',
    'bearer_token_file',
    'tls_config',
  ];
  rejectUnsupportedKeys(
    record,
    [
      'api_server',
      'role',
      'kubeconfig_file',
      'namespaces',
      'selectors',
      'attach_metadata',
      'http_config',
      ...httpKeys,
    ],
    context,
  );
  const role = parseKubernetesRole(record.role, context);
  const apiSettings = parseKubernetesApiSettings(record, role, context);
  const namespaces = parseKubernetesNamespaces(
    record.namespaces,
    apiSettings.apiServer,
    apiSettings.kubeconfigFile,
    context,
  );
  const selectorData = parseKubernetesSelectors(
    record.selectors,
    role,
    context,
  );
  const attachMetadata = parseKubernetesAttachMetadata(
    record.attach_metadata,
    role,
    selectorData.selectorRoles,
    context,
  );
  return Object.freeze({
    ...apiSettings,
    role,
    namespaces,
    selectors: selectorData.selectors,
    attachMetadata,
  });
}

export function parseKubernetesSdConfigs(
  value: unknown,
  jobName: string,
  contextPrefix = 'scrape_configs',
): readonly KubernetesSdConfig[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(
      `${contextPrefix}.${jobName}.kubernetes_sd_configs must be a sequence`,
    );
  }
  return Object.freeze(
    value.map((input, index) =>
      parseKubernetesSdConfig(input, index, jobName, contextPrefix),
    ),
  );
}
