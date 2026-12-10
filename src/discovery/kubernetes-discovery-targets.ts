import type { FileTargetGroup } from './file.js';
import { KubernetesDiscoveryEndpointTargets } from './kubernetes-discovery-endpoints.js';
import {
  addNamespacedObjectLabels,
  addObjectMetadata,
  asArray,
  asRecord,
  asText,
  matchesHostnamePattern,
  setLabel,
  targetGroup,
} from './kubernetes-utils.js';

export class KubernetesDiscoveryTargets extends KubernetesDiscoveryEndpointTargets {
  protected override targetGroups(): readonly FileTargetGroup[] {
    switch (this.config.role) {
      case 'node': return this.nodeTargets();
      case 'pod': return this.podTargets();
      case 'service': return this.serviceTargets();
      case 'endpoints': return this.endpointTargets();
      case 'endpointslice': return this.endpointSliceTargets();
      case 'ingress': return this.ingressTargets();
    }
  }

  protected ingressTargets(): readonly FileTargetGroup[] {
    const targets: FileTargetGroup[] = [];
    for (const ingress of this.entries('ingress')) {
      const metadata = asRecord(ingress.metadata);
      const spec = asRecord(ingress.spec);
      const namespace = asText(metadata.namespace);
      const tlsHosts = asArray(spec.tls).flatMap((value) => asArray(asRecord(value).hosts)
      .filter((host): host is string => typeof host === 'string'));
      const tlsConfigured = asArray(spec.tls).length > 0;
      const className = asText(spec.ingressClassName);
      for (const ruleValue of asArray(spec.rules)) {
        const rule = asRecord(ruleValue);
        const host = asText(rule.host);
        if (!host) {continue;}
        const http = asRecord(rule.http);
        const paths = asArray(http.paths).map(asRecord);
        const selectedPaths: readonly (Record<string, unknown> | undefined)[] = paths.length > 0 ? paths : [undefined];
        for (const path of selectedPaths) {
          const pathValue = asText(path?.path) ?? '/';
          const scheme = tlsHosts.some((pattern) => matchesHostnamePattern(pattern, host))
            || (tlsConfigured && tlsHosts.length === 0)
            ? 'https'
            : 'http';
          const labels: Record<string, string> = {};
          addObjectMetadata(labels, 'ingress', ingress);
          addNamespacedObjectLabels(labels, namespace, this.table('namespace'), this.config.attachMetadata.namespace);
          setLabel(labels, '__meta_kubernetes_ingress_class_name', className);
          setLabel(labels, '__meta_kubernetes_ingress_scheme', scheme);
          setLabel(labels, '__meta_kubernetes_ingress_host', host);
          setLabel(labels, '__meta_kubernetes_ingress_path', pathValue);
          targets.push(targetGroup(host, labels));
        }
      }
    }
    return Object.freeze(targets);
  }}
