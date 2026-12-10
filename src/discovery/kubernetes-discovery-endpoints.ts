import type { FileTargetGroup } from './file.js';
import { KubernetesDiscoveryBasicTargets } from './kubernetes-discovery-basic.js';
import {
  addNamespacedObjectLabels,
  addObjectMetadata,
  addressWithPort,
  asArray,
  asRecord,
  asText,
  getObject,
  isNonPrimaryEndpointSlice,
  metaLabelName,
  objectKey,
  setLabel,
  targetGroup,
  textRecord,
  type KubernetesRecord,
} from './kubernetes-utils.js';

type SeenEndpointPods = Map<string, { pod: KubernetesRecord; servicePorts: Set<number> }>;

export abstract class KubernetesDiscoveryEndpointTargets extends KubernetesDiscoveryBasicTargets {
  protected addEndpointPodAndNodeMetadata(
    labels: Record<string, string>,
    targetRef: unknown,
    namespace: string | undefined,
    nodeName: string | undefined,
  ): KubernetesRecord | undefined {
    const reference = asRecord(targetRef);
    const pod = reference.kind === 'Pod'
      ? getObject(this.table('pod'), namespace, asText(reference.name))
      : undefined;
    if (pod) {this.addPodMetadata(labels, pod);}
    if (this.config.attachMetadata.node) {
      const podNodeName = asText(asRecord(pod?.spec).nodeName);
      const targetReference = asRecord(targetRef);
      const nodeReferenceName = targetReference.kind === 'Node' ? asText(targetReference.name) : undefined;
      const node = getObject(this.table('node'), undefined, podNodeName ?? nodeName ?? nodeReferenceName);
      this.addAttachedNodeMetadata(labels, node);
    }
    return pod;
  }

  protected endpointTargets(): readonly FileTargetGroup[] {
    const targets: FileTargetGroup[] = [];
    for (const endpoints of this.entries('endpoints')) {
      this.appendEndpointTargets(targets, endpoints);
    }
    return Object.freeze(targets);
  }

  private appendEndpointTargets(targets: FileTargetGroup[], endpoints: KubernetesRecord): void {
    const metadata = asRecord(endpoints.metadata);
    const namespace = asText(metadata.namespace);
    const service = getObject(this.table('service'), namespace, asText(metadata.name));
    const seenPods: SeenEndpointPods = new Map();
    for (const subsetValue of asArray(endpoints.subsets)) {
      this.appendEndpointSubsetTargets(targets, endpoints, asRecord(subsetValue), namespace, service, seenPods);
    }
    this.appendUnexposedEndpointPodPorts(targets, endpoints, namespace, service, seenPods);
  }

  private appendEndpointSubsetTargets(
    targets: FileTargetGroup[],
    endpoints: KubernetesRecord,
    subset: Record<string, unknown>,
    namespace: string | undefined,
    service: KubernetesRecord | undefined,
    seenPods: SeenEndpointPods,
  ): void {
    const ports = asArray(subset.ports).map(asRecord);
    const readyAddresses = asArray(subset.addresses).map((address) => ({ address: asRecord(address), ready: true }));
    const notReadyAddresses = asArray(subset.notReadyAddresses).map((address) => ({ address: asRecord(address), ready: false }));
    for (const { address, ready } of [...readyAddresses, ...notReadyAddresses]) {
      for (const port of ports) {
        this.appendEndpointAddressTarget(targets, endpoints, address, ready, port, namespace, service, seenPods);
      }
    }
  }

  private appendEndpointAddressTarget(
    targets: FileTargetGroup[],
    endpoints: KubernetesRecord,
    address: Record<string, unknown>,
    ready: boolean,
    port: Record<string, unknown>,
    namespace: string | undefined,
    service: KubernetesRecord | undefined,
    seenPods: SeenEndpointPods,
  ): void {
    const ip = asText(address.ip);
    if (!ip) {return;}
    const number = typeof port.port === 'number' ? port.port : undefined;
    const labels: Record<string, string> = {};
    addObjectMetadata(labels, 'endpoints', endpoints);
    addNamespacedObjectLabels(labels, namespace, this.table('namespace'), this.config.attachMetadata.namespace);
    setLabel(labels, '__meta_kubernetes_endpoint_hostname', address.hostname);
    setLabel(labels, '__meta_kubernetes_endpoint_node_name', address.nodeName);
    setLabel(labels, '__meta_kubernetes_endpoint_ready', ready);
    setLabel(labels, '__meta_kubernetes_endpoint_port_name', port.name);
    setLabel(labels, '__meta_kubernetes_endpoint_port_protocol', port.protocol ?? 'TCP');
    const targetRef = asRecord(address.targetRef);
    setLabel(labels, '__meta_kubernetes_endpoint_address_target_kind', targetRef.kind);
    setLabel(labels, '__meta_kubernetes_endpoint_address_target_name', targetRef.name);
    this.addServiceObjectMetadata(labels, service);
    const pod = this.addEndpointPodAndNodeMetadata(labels, address.targetRef, namespace, asText(address.nodeName));
    this.rememberEndpointPod(seenPods, pod, number);
    if (pod) {this.addMatchingPodContainerMetadata(labels, pod, number);}
    targets.push(targetGroup(addressWithPort(ip, number), labels));
  }

  private appendUnexposedEndpointPodPorts(
    targets: FileTargetGroup[],
    endpoints: KubernetesRecord,
    namespace: string | undefined,
    service: KubernetesRecord | undefined,
    seenPods: SeenEndpointPods,
  ): void {
    for (const { pod, servicePorts } of seenPods.values()) {
      this.appendUnexposedEndpointPodPortsForPod(targets, endpoints, namespace, service, pod, servicePorts);
    }
  }

  private appendUnexposedEndpointPodPortsForPod(
    targets: FileTargetGroup[],
    endpoints: KubernetesRecord,
    namespace: string | undefined,
    service: KubernetesRecord | undefined,
    pod: KubernetesRecord,
    servicePorts: Set<number>,
  ): void {
    const podIp = asText(asRecord(pod.status).podIP);
    if (!podIp) {return;}
    for (const { value: container, init } of this.podContainers(pod)) {
      for (const podPort of asArray(container.ports).map(asRecord)) {
        const number = typeof podPort.containerPort === 'number' ? podPort.containerPort : undefined;
        if (number === undefined || servicePorts.has(number)) {continue;}
        const labels: Record<string, string> = {};
        addObjectMetadata(labels, 'endpoints', endpoints);
        addNamespacedObjectLabels(labels, namespace, this.table('namespace'), this.config.attachMetadata.namespace);
        this.addServiceObjectMetadata(labels, service);
        this.addPodMetadata(labels, pod);
        this.addPodContainerMetadata(labels, pod, container, init, podPort);
        if (this.config.attachMetadata.node) {
          this.addAttachedNodeMetadata(labels, getObject(this.table('node'), undefined, asText(asRecord(pod.spec).nodeName)));
        }
        targets.push(targetGroup(addressWithPort(podIp, number), labels));
      }
    }
  }

  protected endpointSliceTargets(): readonly FileTargetGroup[] {
    const targets: FileTargetGroup[] = [];
    for (const endpointSlice of this.entries('endpointslice')) {
      if (this.shouldSkipEndpointSlice(endpointSlice)) {continue;}
      this.appendEndpointSliceTargets(targets, endpointSlice);
    }
    return Object.freeze(targets);
  }

  private shouldSkipEndpointSlice(endpointSlice: KubernetesRecord): boolean {
    const metadata = asRecord(endpointSlice.metadata);
    const namespace = asText(metadata.namespace);
    const serviceName = textRecord(metadata.labels)['kubernetes.io/service-name'];
    const service = getObject(this.table('service'), namespace, serviceName);
    return isNonPrimaryEndpointSlice(service, endpointSlice);
  }

  private appendEndpointSliceTargets(targets: FileTargetGroup[], endpointSlice: KubernetesRecord): void {
    const metadata = asRecord(endpointSlice.metadata);
    const namespace = asText(metadata.namespace);
    const serviceName = textRecord(metadata.labels)['kubernetes.io/service-name'];
    const service = getObject(this.table('service'), namespace, serviceName);
    const baseLabels = this.endpointSliceBaseLabels(endpointSlice, namespace, service);
    const ports = asArray(endpointSlice.ports).map(asRecord);
    const seenPods: SeenEndpointPods = new Map();
    for (const endpointValue of asArray(endpointSlice.endpoints)) {
      const endpoint = asRecord(endpointValue);
      this.appendEndpointSliceEndpointTargets(targets, endpointSlice, endpoint, ports, baseLabels, namespace, seenPods);
    }
    this.appendUnexposedEndpointSlicePodPorts(targets, baseLabels, seenPods);
  }

  private endpointSliceBaseLabels(
    endpointSlice: KubernetesRecord,
    namespace: string | undefined,
    service: KubernetesRecord | undefined,
  ): Record<string, string> {
    const labels: Record<string, string> = {};
    const addressType = asText(asRecord(endpointSlice.addressType).value) ?? asText(endpointSlice.addressType);
    addObjectMetadata(labels, 'endpointslice', endpointSlice);
    addNamespacedObjectLabels(labels, namespace, this.table('namespace'), this.config.attachMetadata.namespace);
    setLabel(labels, '__meta_kubernetes_endpointslice_address_type', addressType);
    this.addServiceObjectMetadata(labels, service);
    return labels;
  }

  private appendEndpointSliceEndpointTargets(
    targets: FileTargetGroup[],
    endpointSlice: KubernetesRecord,
    endpoint: Record<string, unknown>,
    ports: readonly Record<string, unknown>[],
    baseLabels: Record<string, string>,
    namespace: string | undefined,
    seenPods: SeenEndpointPods,
  ): void {
    const addresses = asArray(endpoint.addresses).filter((address): address is string => typeof address === 'string');
    for (const address of addresses) {
      for (const port of ports) {
        this.appendEndpointSliceAddressTarget(targets, endpointSlice, endpoint, address, port, baseLabels, namespace, seenPods);
      }
    }
  }

  private appendEndpointSliceAddressTarget(
    targets: FileTargetGroup[],
    endpointSlice: KubernetesRecord,
    endpoint: Record<string, unknown>,
    address: string,
    port: Record<string, unknown>,
    baseLabels: Record<string, string>,
    namespace: string | undefined,
    seenPods: SeenEndpointPods,
  ): void {
    const number = typeof port.port === 'number' ? port.port : undefined;
    const labels: Record<string, string> = { ...baseLabels };
    const targetRef = asRecord(endpoint.targetRef);
    const conditions = asRecord(endpoint.conditions);
    this.addEndpointSliceTargetRefLabels(labels, targetRef, conditions);
    this.addEndpointSliceTopologyLabels(labels, endpoint);
    setLabel(labels, '__meta_kubernetes_endpointslice_endpoint_node_name', endpoint.nodeName);
    setLabel(labels, '__meta_kubernetes_endpointslice_endpoint_hostname', endpoint.hostname);
    setLabel(labels, '__meta_kubernetes_endpointslice_endpoint_zone', endpoint.zone);
    setLabel(labels, '__meta_kubernetes_endpointslice_port', port.port);
    setLabel(labels, '__meta_kubernetes_endpointslice_port_name', port.name);
    setLabel(labels, '__meta_kubernetes_endpointslice_port_protocol', port.protocol);
    setLabel(labels, '__meta_kubernetes_endpointslice_port_app_protocol', port.appProtocol);
    const pod = this.addEndpointPodAndNodeMetadata(labels, endpoint.targetRef, namespace, asText(endpoint.nodeName));
    this.rememberEndpointPod(seenPods, pod, number);
    if (pod) {this.addMatchingPodContainerMetadata(labels, pod, number);}
    targets.push(targetGroup(addressWithPort(address, number), labels));
  }

  private addEndpointSliceTargetRefLabels(
    labels: Record<string, string>,
    targetRef: Record<string, unknown>,
    conditions: Record<string, unknown>,
  ): void {
    setLabel(labels, '__meta_kubernetes_endpointslice_address_target_kind', targetRef.kind);
    setLabel(labels, '__meta_kubernetes_endpointslice_address_target_name', targetRef.name);
    setLabel(labels, '__meta_kubernetes_endpointslice_endpoint_conditions_ready', conditions.ready);
    setLabel(labels, '__meta_kubernetes_endpointslice_endpoint_conditions_serving', conditions.serving);
    setLabel(labels, '__meta_kubernetes_endpointslice_endpoint_conditions_terminating', conditions.terminating);
  }

  private addEndpointSliceTopologyLabels(labels: Record<string, string>, endpoint: Record<string, unknown>): void {
    const topology = asRecord(endpoint.deprecatedTopology ?? endpoint.topology);
    for (const [name, value] of Object.entries(textRecord(topology))) {
      const suffix = metaLabelName(name);
      labels[`__meta_kubernetes_endpointslice_endpoint_topology_${suffix}`] = value;
      labels[`__meta_kubernetes_endpointslice_endpoint_topology_present_${suffix}`] = 'true';
    }
  }

  private appendUnexposedEndpointSlicePodPorts(
    targets: FileTargetGroup[],
    baseLabels: Record<string, string>,
    seenPods: SeenEndpointPods,
  ): void {
    for (const { pod, servicePorts } of seenPods.values()) {
      this.appendUnexposedEndpointSlicePodPortsForPod(targets, baseLabels, pod, servicePorts);
    }
  }

  private appendUnexposedEndpointSlicePodPortsForPod(
    targets: FileTargetGroup[],
    baseLabels: Record<string, string>,
    pod: KubernetesRecord,
    servicePorts: Set<number>,
  ): void {
    const podIp = asText(asRecord(pod.status).podIP);
    if (!podIp) {return;}
    for (const { value: container, init } of this.podContainers(pod)) {
      for (const podPort of asArray(container.ports).map(asRecord)) {
        const number = typeof podPort.containerPort === 'number' ? podPort.containerPort : undefined;
        if (number === undefined || servicePorts.has(number)) {continue;}
        const labels: Record<string, string> = { ...baseLabels };
        this.addPodMetadata(labels, pod);
        this.addPodContainerMetadata(labels, pod, container, init, podPort);
        if (this.config.attachMetadata.node) {
          this.addAttachedNodeMetadata(labels, getObject(this.table('node'), undefined, asText(asRecord(pod.spec).nodeName)));
        }
        targets.push(targetGroup(addressWithPort(podIp, number), labels));
      }
    }
  }

  private rememberEndpointPod(seenPods: SeenEndpointPods, pod: KubernetesRecord | undefined, port: number | undefined): void {
    if (!pod) {return;}
    const key = objectKey(pod);
    let entry = seenPods.get(key);
    if (!entry) {
      entry = { pod, servicePorts: new Set() };
      seenPods.set(key, entry);
    }
    if (port !== undefined) {entry.servicePorts.add(port);}
  }
}
