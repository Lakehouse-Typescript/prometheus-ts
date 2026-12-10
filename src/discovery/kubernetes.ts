import { readFile } from 'node:fs/promises';
import type { KubernetesSdConfig } from '../config/index.js';
import { closeKubernetesTransport, createKubeConfig } from './kubernetes-config.js';
import { KubernetesDiscoveryTargets } from './kubernetes-discovery-targets.js';

export class KubernetesDiscovery extends KubernetesDiscoveryTargets {
  private constructor(
    config: KubernetesSdConfig,
    kubeConfig: import('./kubernetes-utils.js').KubeConfig,
    transport: import('./kubernetes-config.js').KubernetesHttpTransport,
    sdk: import('./kubernetes-utils.js').KubernetesSdk,
  ) {
    super(config, kubeConfig, transport, sdk);
  }

  static async create(config: KubernetesSdConfig, baseDirectory: string): Promise<KubernetesDiscovery> {
    const { kubeConfig, transport, sdk } = await createKubeConfig(config, baseDirectory);
    try {
      if (config.namespaces.ownNamespace && kubeConfig.getContextObject(kubeConfig.getCurrentContext())?.namespace === undefined) {
        const namespacePath = '/var/run/secrets/kubernetes.io/serviceaccount/namespace';
        const namespace = (await readFile(namespacePath, 'utf8')).trim();
        if (namespace.length === 0) {throw new TypeError('Kubernetes service-account namespace file is empty');}
        const context = kubeConfig.getContextObject(kubeConfig.getCurrentContext());
        if (context) {Object.assign(context, { namespace });}
      }
      return new KubernetesDiscovery(config, kubeConfig, transport, sdk);
    } catch (error) {
      await closeKubernetesTransport(transport);
      throw error;
    }
  }
}
