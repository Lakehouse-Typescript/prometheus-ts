import { isIP } from 'node:net';
import type { KubernetesSdConfig, KubernetesSdRole } from '../config/index.js';
import type { FileTargetGroup } from './file.js';
import type {
  KubernetesListObject,
  KubernetesObject,
  KubernetesSdk,
  Cluster,
  KubeConfig,
  User,
} from './kubernetes-sdk-types.js';

export type {
  KubernetesListObject,
  KubernetesObject,
  KubernetesSdk,
  Cluster,
  KubeConfig,
  User,
};

export type ResourceKind =
  KubernetesSdRole | 'namespace' | 'replicaset' | 'job';
export type KubernetesRecord = KubernetesObject & Record<string, unknown>;
export type ResourceTable = Map<string, KubernetesRecord>;
export type ResourceSelector = Readonly<{ label?: string; field?: string }>;

export type ResourceDescriptor = Readonly<{
  kind: ResourceKind;
  path: string;
  list: () => Promise<KubernetesListObject<KubernetesObject>>;
  selector: ResourceSelector;
}>;

export const resourceKinds: readonly ResourceKind[] = [
  'node',
  'pod',
  'service',
  'endpoints',
  'endpointslice',
  'ingress',
  'namespace',
  'replicaset',
  'job',
];

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function textRecord(value: unknown): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(asRecord(value))) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return result;
}

export function objectKey(object: KubernetesObject): string {
  const metadata = asRecord(object.metadata);
  return `${asText(metadata.namespace) ?? ''}/${asText(metadata.name) ?? ''}`;
}

export function metaLabelName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_]/gu, '_');
}

export function setLabel(
  labels: Record<string, string>,
  name: string,
  value: unknown,
): void {
  if (typeof value === 'string') {
    labels[name] = value;
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    labels[name] = String(value);
  }
}

export function addObjectMetadata(
  labels: Record<string, string>,
  kind: string,
  object: KubernetesObject,
): void {
  const metadata = asRecord(object.metadata);
  const prefix = `__meta_kubernetes_${kind}_`;
  setLabel(labels, `${prefix}name`, metadata.name);
  const labelValues = textRecord(metadata.labels);
  for (const [name, value] of Object.entries(labelValues)) {
    const suffix = metaLabelName(name);
    labels[`${prefix}label_${suffix}`] = value;
    labels[`${prefix}labelpresent_${suffix}`] = 'true';
  }
  const annotationValues = textRecord(metadata.annotations);
  for (const [name, value] of Object.entries(annotationValues)) {
    const suffix = metaLabelName(name);
    labels[`${prefix}annotation_${suffix}`] = value;
    labels[`${prefix}annotationpresent_${suffix}`] = 'true';
  }
}

export function addNamespaceMetadata(
  labels: Record<string, string>,
  namespace: string | undefined,
  namespaces: ResourceTable,
): void {
  if (!namespace) {
    return;
  }
  const object =
    namespaces.get(`${namespace}/${namespace}`) ??
    namespaces.get(`/${namespace}`);
  if (object) {
    addObjectMetadata(labels, 'namespace', object);
  }
}

export function addNamespacedObjectLabels(
  labels: Record<string, string>,
  namespace: string | undefined,
  namespaces: ResourceTable,
  attachNamespace: boolean,
): void {
  setLabel(labels, '__meta_kubernetes_namespace', namespace);
  if (attachNamespace) {
    addNamespaceMetadata(labels, namespace, namespaces);
  }
}

export function getObject(
  table: ResourceTable,
  namespace: string | undefined,
  name: string | undefined,
): KubernetesRecord | undefined {
  if (!name) {
    return undefined;
  }
  return table.get(`${namespace ?? ''}/${name}`);
}

export function getSelector(
  config: KubernetesSdConfig,
  role: KubernetesSdRole,
): ResourceSelector {
  const selector = config.selectors.find((item) => item.role === role);
  return Object.freeze({
    ...(selector?.label === undefined ? {} : { label: selector.label }),
    ...(selector?.field === undefined ? {} : { field: selector.field }),
  });
}

export function nonEmptySelector(selector: ResourceSelector): boolean {
  return (selector.label?.length ?? 0) > 0 || (selector.field?.length ?? 0) > 0;
}

export function selectorParams(
  selector: ResourceSelector,
): Readonly<{ labelSelector?: string; fieldSelector?: string }> {
  return Object.freeze({
    ...(selector.label === undefined ? {} : { labelSelector: selector.label }),
    ...(selector.field === undefined ? {} : { fieldSelector: selector.field }),
  });
}

export function resourcePath(kind: ResourceKind, namespace?: string): string {
  const prefix =
    namespace === undefined
      ? ''
      : `/namespaces/${encodeURIComponent(namespace)}`;
  switch (kind) {
    case 'node':
      return '/api/v1/nodes';
    case 'namespace':
      return '/api/v1/namespaces';
    case 'pod':
      return `/api/v1${prefix}/pods`;
    case 'service':
      return `/api/v1${prefix}/services`;
    case 'endpoints':
      return `/api/v1${prefix}/endpoints`;
    case 'endpointslice':
      return `/apis/discovery.k8s.io/v1${prefix}/endpointslices`;
    case 'ingress':
      return `/apis/networking.k8s.io/v1${prefix}/ingresses`;
    case 'replicaset':
      return `/apis/apps/v1${prefix}/replicasets`;
    case 'job':
      return `/apis/batch/v1${prefix}/jobs`;
  }
}

export function asListPromise<T extends KubernetesObject>(
  value: Promise<unknown>,
): Promise<KubernetesListObject<T>> {
  return value as Promise<KubernetesListObject<T>>;
}

export function makeResourceDescriptor(
  config: KubernetesSdConfig,
  kubeConfig: KubeConfig,
  sdk: KubernetesSdk,
  kind: ResourceKind,
  namespace?: string,
): ResourceDescriptor {
  const selector =
    kind === 'namespace' || kind === 'replicaset' || kind === 'job'
      ? Object.freeze({})
      : getSelector(config, kind);
  const params = selectorParams(selector);
  const core = kubeConfig.makeApiClient(sdk.CoreV1Api);
  const apps = kubeConfig.makeApiClient(sdk.AppsV1Api);
  const batch = kubeConfig.makeApiClient(sdk.BatchV1Api);
  const discovery = kubeConfig.makeApiClient(sdk.DiscoveryV1Api);
  const networking = kubeConfig.makeApiClient(sdk.NetworkingV1Api);
  let list: () => Promise<KubernetesListObject<KubernetesObject>>;
  switch (kind) {
    case 'node':
      list = () => asListPromise(core.listNode(params));
      break;
    case 'namespace':
      list = () => asListPromise(core.listNamespace());
      break;
    case 'pod':
      list =
        namespace === undefined
          ? () => asListPromise(core.listPodForAllNamespaces(params))
          : () =>
              asListPromise(core.listNamespacedPod({ ...params, namespace }));
      break;
    case 'service':
      list =
        namespace === undefined
          ? () => asListPromise(core.listServiceForAllNamespaces(params))
          : () =>
              asListPromise(
                core.listNamespacedService({ ...params, namespace }),
              );
      break;
    case 'endpoints':
      list =
        namespace === undefined
          ? () => asListPromise(core.listEndpointsForAllNamespaces(params))
          : () =>
              asListPromise(
                core.listNamespacedEndpoints({ ...params, namespace }),
              );
      break;
    case 'endpointslice':
      list =
        namespace === undefined
          ? () =>
              asListPromise(discovery.listEndpointSliceForAllNamespaces(params))
          : () =>
              asListPromise(
                discovery.listNamespacedEndpointSlice({ ...params, namespace }),
              );
      break;
    case 'ingress':
      list =
        namespace === undefined
          ? () => asListPromise(networking.listIngressForAllNamespaces(params))
          : () =>
              asListPromise(
                networking.listNamespacedIngress({ ...params, namespace }),
              );
      break;
    case 'replicaset':
      list =
        namespace === undefined
          ? () => asListPromise(apps.listReplicaSetForAllNamespaces())
          : () => asListPromise(apps.listNamespacedReplicaSet({ namespace }));
      break;
    case 'job':
      list =
        namespace === undefined
          ? () => asListPromise(batch.listJobForAllNamespaces())
          : () => asListPromise(batch.listNamespacedJob({ namespace }));
      break;
  }
  return Object.freeze({
    kind,
    path: resourcePath(kind, namespace),
    list,
    selector,
  });
}

export function abortPromise(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise) =>
    signal.addEventListener('abort', () => resolvePromise(), { once: true }),
  );
}

export function delay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise) => {
    const timer = setTimeout(finish, milliseconds);
    timer.unref();
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolvePromise();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function targetGroup(
  address: string,
  labels: Readonly<Record<string, string>>,
): FileTargetGroup {
  return Object.freeze({
    targets: Object.freeze([address]),
    labels: Object.freeze({ ...labels, __address__: address }),
  });
}

export function matchesHostnamePattern(
  pattern: string,
  hostname: string,
): boolean {
  if (pattern === hostname) {
    return true;
  }
  const patternParts = pattern.split('.');
  const hostnameParts = hostname.split('.');
  if (patternParts.length !== hostnameParts.length || patternParts[0] !== '*') {
    return false;
  }
  return patternParts
    .slice(1)
    .every((part, index) => part === hostnameParts[index + 1]);
}

export function addressWithPort(
  address: string,
  port: number | undefined,
): string {
  if (port === undefined) {
    return isIP(address) === 6 && !address.startsWith('[')
      ? `[${address}]`
      : address;
  }
  const host =
    isIP(address) === 6 && !address.startsWith('[') ? `[${address}]` : address;
  return `${host}:${port}`;
}

export function isNonPrimaryEndpointSlice(
  service: KubernetesRecord | undefined,
  endpointSlice: KubernetesRecord,
): boolean {
  if (!service) {
    return false;
  }
  const spec = asRecord(service.spec);
  const policy = asText(spec.ipFamilyPolicy);
  if (policy !== 'PreferDualStack' && policy !== 'RequireDualStack') {
    return false;
  }
  const primaryFamily = asArray(spec.ipFamilies)
    .map(asText)
    .find((value) => value !== undefined);
  const addressType = asText(endpointSlice.addressType);
  return (
    primaryFamily !== undefined &&
    addressType !== undefined &&
    primaryFamily !== addressType
  );
}
