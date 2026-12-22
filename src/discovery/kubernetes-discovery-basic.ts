import type { FileTargetGroup } from './file.js';
import { KubernetesDiscoveryBase } from './kubernetes-discovery-base.js';
import {
  addNamespacedObjectLabels,
  addObjectMetadata,
  addressWithPort,
  asArray,
  asRecord,
  asText,
  getObject,
  getSelector,
  metaLabelName,
  nonEmptySelector,
  setLabel,
  targetGroup,
  type KubernetesRecord,
} from './kubernetes-utils.js';

export abstract class KubernetesDiscoveryBasicTargets extends KubernetesDiscoveryBase {
  protected addNodeMetadata(
    labels: Record<string, string>,
    node: KubernetesRecord | undefined,
  ): void {
    if (!node) {
      return;
    }
    const metadata = asRecord(node.metadata);
    const spec = asRecord(node.spec);
    const status = asRecord(node.status);
    setLabel(labels, '__meta_kubernetes_node_name', metadata.name);
    setLabel(labels, '__meta_kubernetes_node_provider_id', spec.providerID);
    addObjectMetadata(labels, 'node', node);
    const addresses = asArray(status.addresses).map(asRecord);
    for (const address of addresses) {
      const type = asText(address.type);
      if (type) {
        const label = `__meta_kubernetes_node_address_${metaLabelName(type)}`;
        if (labels[label] === undefined) {
          setLabel(labels, label, address.address);
        }
      }
    }
    for (const condition of asArray(status.conditions).map(asRecord)) {
      const type = asText(condition.type);
      const value = asText(condition.status);
      if (type && value) {
        setLabel(
          labels,
          '__meta_kubernetes_node_condition_' +
            `${metaLabelName(type.toLowerCase())}`,
          value.toLowerCase(),
        );
      }
    }
  }

  protected addAttachedNodeMetadata(
    labels: Record<string, string>,
    node: KubernetesRecord | undefined,
  ): void {
    if (node) {
      addObjectMetadata(labels, 'node', node);
    }
  }

  protected addPodMetadata(
    labels: Record<string, string>,
    pod: KubernetesRecord | undefined,
  ): void {
    if (!pod) {
      return;
    }
    const metadata = asRecord(pod.metadata);
    const spec = asRecord(pod.spec);
    const status = asRecord(pod.status);
    const namespace = asText(metadata.namespace);
    setLabel(labels, '__meta_kubernetes_pod_name', metadata.name);
    setLabel(labels, '__meta_kubernetes_pod_ip', status.podIP);
    setLabel(labels, '__meta_kubernetes_pod_host_ip', status.hostIP);
    setLabel(labels, '__meta_kubernetes_pod_node_name', spec.nodeName);
    setLabel(labels, '__meta_kubernetes_pod_uid', metadata.uid);
    setLabel(labels, '__meta_kubernetes_pod_phase', status.phase);
    const ready = asArray(status.conditions)
      .map(asRecord)
      .find((condition) => condition.type === 'Ready')?.status;
    if (ready !== undefined) {
      setLabel(labels, '__meta_kubernetes_pod_ready', ready === 'True');
    }
    const controller = asArray(metadata.ownerReferences)
      .map(asRecord)
      .find((owner) => owner.controller === true);
    if (controller) {
      setLabel(
        labels,
        '__meta_kubernetes_pod_controller_kind',
        controller.kind,
      );
      setLabel(
        labels,
        '__meta_kubernetes_pod_controller_name',
        controller.name,
      );
      if (
        controller.kind === 'ReplicaSet' &&
        this.config.attachMetadata.deployment
      ) {
        const replicaSet = getObject(
          this.table('replicaset'),
          namespace,
          asText(controller.name),
        );
        const deployment = asArray(
          asRecord(replicaSet?.metadata).ownerReferences,
        )
          .map(asRecord)
          .find(
            (owner) => owner.controller === true && owner.kind === 'Deployment',
          );
        if (deployment) {
          setLabel(
            labels,
            '__meta_kubernetes_pod_deployment_name',
            deployment.name,
          );
        }
      }
      if (
        controller.kind === 'Job' &&
        (this.config.attachMetadata.job || this.config.attachMetadata.cronjob)
      ) {
        const job = getObject(
          this.table('job'),
          namespace,
          asText(controller.name),
        );
        if (this.config.attachMetadata.job) {
          setLabel(
            labels,
            '__meta_kubernetes_pod_job_name',
            asRecord(job?.metadata).name ?? controller.name,
          );
        }
        if (this.config.attachMetadata.cronjob) {
          const cronJob = asArray(asRecord(job?.metadata).ownerReferences)
            .map(asRecord)
            .find(
              (owner) => owner.controller === true && owner.kind === 'CronJob',
            );
          if (cronJob) {
            setLabel(
              labels,
              '__meta_kubernetes_pod_cronjob_name',
              cronJob.name,
            );
          }
        }
      }
    }
    addObjectMetadata(labels, 'pod', pod);
    addNamespacedObjectLabels(
      labels,
      namespace,
      this.table('namespace'),
      this.config.attachMetadata.namespace,
    );
  }

  protected addPodContainerMetadata(
    labels: Record<string, string>,
    pod: KubernetesRecord,
    container: Record<string, unknown>,
    init: boolean,
    port?: Record<string, unknown>,
  ): void {
    const status = asRecord(pod.status);
    const statuses = asArray(
      init ? status.initContainerStatuses : status.containerStatuses,
    ).map(asRecord);
    const containerName = asText(container.name);
    const containerStatus = statuses.find(
      (candidate) => candidate.name === containerName,
    );
    setLabel(labels, '__meta_kubernetes_pod_container_name', container.name);
    setLabel(
      labels,
      '__meta_kubernetes_pod_container_id',
      containerStatus?.containerID,
    );
    setLabel(labels, '__meta_kubernetes_pod_container_image', container.image);
    setLabel(labels, '__meta_kubernetes_pod_container_init', init);
    if (port) {
      setLabel(labels, '__meta_kubernetes_pod_container_port_name', port.name);
      setLabel(
        labels,
        '__meta_kubernetes_pod_container_port_number',
        port.containerPort,
      );
      setLabel(
        labels,
        '__meta_kubernetes_pod_container_port_protocol',
        port.protocol ?? 'TCP',
      );
    }
  }

  protected addMatchingPodContainerMetadata(
    labels: Record<string, string>,
    pod: KubernetesRecord,
    portNumber: number | undefined,
  ): void {
    if (portNumber === undefined) {
      return;
    }
    for (const { value: container, init } of this.podContainers(pod)) {
      const port = asArray(container.ports)
        .map(asRecord)
        .find((candidate) => candidate.containerPort === portNumber);
      if (port) {
        this.addPodContainerMetadata(labels, pod, container, init, port);
        return;
      }
    }
  }

  protected addServiceObjectMetadata(
    labels: Record<string, string>,
    service: KubernetesRecord | undefined,
  ): void {
    if (service) {
      addObjectMetadata(labels, 'service', service);
    }
  }

  protected addServiceMetadata(
    labels: Record<string, string>,
    service: KubernetesRecord | undefined,
    servicePort?: Record<string, unknown>,
  ): void {
    if (!service) {
      return;
    }
    const metadata = asRecord(service.metadata);
    const spec = asRecord(service.spec);
    const status = asRecord(service.status);
    const namespace = asText(metadata.namespace);
    const name = asText(metadata.name);
    setLabel(labels, '__meta_kubernetes_service_name', name);
    setLabel(labels, '__meta_kubernetes_service_cluster_ip', spec.clusterIP);
    setLabel(
      labels,
      '__meta_kubernetes_service_external_name',
      spec.externalName,
    );
    setLabel(labels, '__meta_kubernetes_service_type', spec.type);
    setLabel(
      labels,
      '__meta_kubernetes_service_loadbalancer_ip',
      spec.loadBalancerIP,
    );
    const loadBalancerIps = asArray(asRecord(status.loadBalancer).ingress)
      .map((item) => asText(asRecord(item).ip))
      .filter((value): value is string => value !== undefined);
    if (loadBalancerIps.length > 0) {
      labels.__meta_kubernetes_service_loadbalancer_ips =
        ',' + `${loadBalancerIps.join(',')}` + ',';
    }
    if (servicePort) {
      setLabel(labels, '__meta_kubernetes_service_port_name', servicePort.name);
      setLabel(
        labels,
        '__meta_kubernetes_service_port_number',
        servicePort.port,
      );
      setLabel(
        labels,
        '__meta_kubernetes_service_port_protocol',
        servicePort.protocol ?? 'TCP',
      );
    }
    this.addServiceObjectMetadata(labels, service);
    addNamespacedObjectLabels(
      labels,
      namespace,
      this.table('namespace'),
      this.config.attachMetadata.namespace,
    );
  }

  protected podContainers(
    pod: KubernetesRecord,
  ): readonly Readonly<{ value: Record<string, unknown>; init: boolean }>[] {
    const spec = asRecord(pod.spec);
    return Object.freeze([
      ...asArray(spec.initContainers).map((value) =>
        Object.freeze({ value: asRecord(value), init: true }),
      ),
      ...asArray(spec.containers).map((value) =>
        Object.freeze({ value: asRecord(value), init: false }),
      ),
    ]);
  }

  protected nodeTargets(): readonly FileTargetGroup[] {
    const targets: FileTargetGroup[] = [];
    const addressOrder = [
      'InternalIP',
      'InternalDNS',
      'ExternalIP',
      'ExternalDNS',
      'LegacyHostIP',
      'HostName',
    ];
    for (const node of this.entries('node')) {
      const metadata = asRecord(node.metadata);
      const status = asRecord(node.status);
      const addresses = asArray(status.addresses).map(asRecord);
      const address = addressOrder
        .map((type) =>
          asText(addresses.find((item) => item.type === type)?.address),
        )
        .find((value) => value !== undefined);
      if (!address) {
        continue;
      }
      const endpoint = asRecord(
        asRecord(status.daemonEndpoints).kubeletEndpoint,
      );
      const port = endpoint.Port ?? endpoint.port;
      const numericPort =
        typeof port === 'number' && Number.isSafeInteger(port) ? port : 10250;
      const labels: Record<string, string> = {};
      this.addNodeMetadata(labels, node);
      setLabel(labels, 'instance', metadata.name);
      targets.push(targetGroup(addressWithPort(address, numericPort), labels));
    }
    return Object.freeze(targets);
  }

  protected podTargets(): readonly FileTargetGroup[] {
    const targets: FileTargetGroup[] = [];
    const nodeSelector = getSelector(this.config, 'node');
    const filterByNode =
      this.config.attachMetadata.node || nonEmptySelector(nodeSelector);
    for (const pod of this.entries('pod')) {
      const spec = asRecord(pod.spec);
      const status = asRecord(pod.status);
      const nodeName = asText(spec.nodeName);
      if (filterByNode && !getObject(this.table('node'), undefined, nodeName)) {
        continue;
      }
      const containers: { value: Record<string, unknown>; init: boolean }[] = [
        ...asArray(spec.initContainers).map((value) => ({
          value: asRecord(value),
          init: true,
        })),
        ...asArray(spec.containers).map((value) => ({
          value: asRecord(value),
          init: false,
        })),
      ];
      const podIp = asText(status.podIP) ?? '';
      for (const { value: container, init } of containers) {
        const ports = asArray(container.ports).map(asRecord);
        if (ports.length === 0) {
          if (!podIp) {
            continue;
          }
          const labels: Record<string, string> = {};
          this.addPodMetadata(labels, pod);
          this.addPodContainerMetadata(labels, pod, container, init);
          if (this.config.attachMetadata.node) {
            this.addAttachedNodeMetadata(
              labels,
              getObject(this.table('node'), undefined, nodeName),
            );
          }
          targets.push(targetGroup(podIp, labels));
          continue;
        }
        for (const port of ports) {
          const portNumber =
            typeof port.containerPort === 'number'
              ? port.containerPort
              : undefined;
          if (portNumber === undefined || !podIp) {
            continue;
          }
          const labels: Record<string, string> = {};
          this.addPodMetadata(labels, pod);
          this.addPodContainerMetadata(labels, pod, container, init, port);
          if (this.config.attachMetadata.node) {
            this.addAttachedNodeMetadata(
              labels,
              getObject(this.table('node'), undefined, nodeName),
            );
          }
          targets.push(targetGroup(addressWithPort(podIp, portNumber), labels));
        }
      }
    }
    return Object.freeze(targets);
  }

  protected serviceTargets(): readonly FileTargetGroup[] {
    const targets: FileTargetGroup[] = [];
    for (const service of this.entries('service')) {
      const metadata = asRecord(service.metadata);
      const spec = asRecord(service.spec);
      const namespace = asText(metadata.namespace) ?? '';
      const name = asText(metadata.name) ?? '';
      const host = `${name}.${namespace}.svc`;
      const ports = asArray(spec.ports).map(asRecord);
      for (const port of ports) {
        const portNumber =
          typeof port.port === 'number' ? port.port : undefined;
        const address = addressWithPort(host, portNumber);
        const labels: Record<string, string> = {};
        this.addServiceMetadata(labels, service, port);
        targets.push(targetGroup(address, labels));
      }
    }
    return Object.freeze(targets);
  }
}
