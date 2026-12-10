import { isIP } from 'node:net';
import type { FileTargetGroup } from './file.js';

const swarmLabelPrefix = '__meta_dockerswarm_';
type JsonRecord = Record<string, unknown>;

function recordOrEmpty(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : {};
}

function field(record: JsonRecord, pascalName: string, camelName: string): unknown {
  return record[pascalName] ?? record[camelName];
}

function scalarLabel(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function labelName(value: string): string {return value.replace(/[^a-zA-Z0-9_]/g, '_');}

function hostPort(host: string, port: number | string): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return formattedHost + ':' + port;
}

function targetGroup(address: string, labels: Record<string, string>): FileTargetGroup {
  labels.__address__ = address;
  return Object.freeze({ targets: Object.freeze([address]), labels: Object.freeze(labels) });
}

function mergeLabels(...sources: readonly Readonly<Record<string, string>>[]): Record<string, string> {
  return Object.assign({}, ...sources);
}

function addSanitizedMapLabels(labels: Record<string, string>, prefix: string, value: unknown): void {
  for (const [key, item] of Object.entries(recordOrEmpty(value))) {labels[prefix + labelName(key)] = scalarLabel(item);}
}

export function swarmNetworkLabels(networks: readonly JsonRecord[]): Map<string, Record<string, string>> {
  const labels = new Map<string, Record<string, string>>();
  for (const network of networks) {
    const id = scalarLabel(field(network, 'Id', 'id'));
    const networkLabels: Record<string, string> = {
      [swarmLabelPrefix + 'network_id']: id,
      [swarmLabelPrefix + 'network_name']: scalarLabel(field(network, 'Name', 'name')),
      [swarmLabelPrefix + 'network_scope']: scalarLabel(field(network, 'Scope', 'scope')),
      [swarmLabelPrefix + 'network_internal']: String(Boolean(field(network, 'Internal', 'internal'))),
      [swarmLabelPrefix + 'network_ingress']: String(Boolean(field(network, 'Ingress', 'ingress'))),
    };
    addSanitizedMapLabels(networkLabels, swarmLabelPrefix + 'network_label_', field(network, 'Labels', 'labels'));
    labels.set(id, networkLabels);
  }
  return labels;
}

function swarmServiceMode(service: JsonRecord): string {
  const spec = recordOrEmpty(field(service, 'Spec', 'spec'));
  const mode = recordOrEmpty(field(spec, 'Mode', 'mode'));
  const global = field(mode, 'Global', 'global');
  if (typeof global === 'object' && global !== null && !Array.isArray(global)) {return 'global';}
  const replicated = field(mode, 'Replicated', 'replicated');
  if (typeof replicated === 'object' && replicated !== null && !Array.isArray(replicated)) {return 'replicated';}
  return '';
}

function swarmServiceCommonLabels(service: JsonRecord): Record<string, string> {
  const spec = recordOrEmpty(field(service, 'Spec', 'spec'));
  const labels: Record<string, string> = {
    [swarmLabelPrefix + 'service_id']: scalarLabel(field(service, 'ID', 'id')),
    [swarmLabelPrefix + 'service_name']: scalarLabel(field(spec, 'Name', 'name')),
    [swarmLabelPrefix + 'service_mode']: swarmServiceMode(service),
  };
  const taskTemplate = recordOrEmpty(field(spec, 'TaskTemplate', 'taskTemplate'));
  const containerSpec = recordOrEmpty(field(taskTemplate, 'ContainerSpec', 'containerSpec'));
  if (Object.keys(containerSpec).length > 0) {
    labels[swarmLabelPrefix + 'service_task_container_hostname'] = scalarLabel(field(containerSpec, 'Hostname', 'hostname'));
    labels[swarmLabelPrefix + 'service_task_container_image'] = scalarLabel(field(containerSpec, 'Image', 'image'));
  }
  const updateStatus = recordOrEmpty(field(service, 'UpdateStatus', 'updateStatus'));
  if (Object.keys(updateStatus).length > 0) {
    labels[swarmLabelPrefix + 'service_updating_status'] = scalarLabel(field(updateStatus, 'State', 'state'));
  }
  addSanitizedMapLabels(labels, swarmLabelPrefix + 'service_label_', field(spec, 'Labels', 'labels'));
  return labels;
}

function swarmPublishedPorts(service: JsonRecord): JsonRecord[] {
  const endpoint = recordOrEmpty(field(service, 'Endpoint', 'endpoint'));
  return list(field(endpoint, 'Ports', 'ports')).map((value) => recordOrEmpty(value));
}

function parseCidrAddress(value: unknown): string {
  const text = scalarLabel(value);
  const separator = text.indexOf('/');
  const address = separator < 0 ? text : text.slice(0, separator);
  if (isIP(address) === 0) {throw new TypeError('Moby API returned an invalid network address: ' + text);}
  return address;
}

export function swarmServiceTargetGroups(
  services: readonly JsonRecord[],
  networkLabels: ReadonlyMap<string, Record<string, string>>,
  port: number,
): FileTargetGroup[] {
  const groups: FileTargetGroup[] = [];
  for (const service of services) {
    const commonLabels = swarmServiceCommonLabels(service);
    const endpoint = recordOrEmpty(field(service, 'Endpoint', 'endpoint'));
    const virtualIps = list(field(endpoint, 'VirtualIPs', 'virtualIPs'));
    const ports = swarmPublishedPorts(service).filter((item) => scalarLabel(field(item, 'Protocol', 'protocol')).toLowerCase() === 'tcp');
    for (const virtualIpValue of virtualIps) {
      const virtualIp = recordOrEmpty(virtualIpValue);
      const address = parseCidrAddress(field(virtualIp, 'Addr', 'addr'));
      const networkId = scalarLabel(field(virtualIp, 'NetworkID', 'networkId'));
      const networkSpecificLabels = networkLabels.get(networkId) ?? {};
      if (ports.length > 0) {
        for (const publishedPort of ports) {
          const labels = mergeLabels(commonLabels, networkSpecificLabels);
          labels[swarmLabelPrefix + 'service_endpoint_port_name'] = scalarLabel(field(publishedPort, 'Name', 'name'));
          labels[swarmLabelPrefix + 'service_endpoint_port_publish_mode'] = scalarLabel(field(publishedPort, 'PublishMode', 'publishMode'));
          groups.push(targetGroup(
            hostPort(address, scalarLabel(field(publishedPort, 'PublishedPort', 'publishedPort'))),
            labels,
          ));
        }
      } else {
        groups.push(targetGroup(hostPort(address, port), mergeLabels(commonLabels, networkSpecificLabels)));
      }
    }
  }
  return groups;
}

function swarmNodeLabels(node: JsonRecord): Record<string, string> {
  const spec = recordOrEmpty(field(node, 'Spec', 'spec'));
  const description = recordOrEmpty(field(node, 'Description', 'description'));
  const platform = recordOrEmpty(field(description, 'Platform', 'platform'));
  const status = recordOrEmpty(field(node, 'Status', 'status'));
  const labels: Record<string, string> = {
    [swarmLabelPrefix + 'node_id']: scalarLabel(field(node, 'ID', 'id')),
    [swarmLabelPrefix + 'node_role']: scalarLabel(field(spec, 'Role', 'role')),
    [swarmLabelPrefix + 'node_address']: scalarLabel(field(status, 'Addr', 'addr')),
    [swarmLabelPrefix + 'node_availability']: scalarLabel(field(spec, 'Availability', 'availability')),
    [swarmLabelPrefix + 'node_hostname']: scalarLabel(field(description, 'Hostname', 'hostname')),
    [swarmLabelPrefix + 'node_platform_architecture']: scalarLabel(field(platform, 'Architecture', 'architecture')),
    [swarmLabelPrefix + 'node_platform_os']: scalarLabel(field(platform, 'OS', 'os')),
    [swarmLabelPrefix + 'node_status']: scalarLabel(field(status, 'State', 'state')),
  };
  addSanitizedMapLabels(labels, swarmLabelPrefix + 'node_label_', field(spec, 'Labels', 'labels'));
  return labels;
}

export function swarmNodeTarget(node: JsonRecord, port: number): FileTargetGroup {
  const description = recordOrEmpty(field(node, 'Description', 'description'));
  const engine = recordOrEmpty(field(description, 'Engine', 'engine'));
  const status = recordOrEmpty(field(node, 'Status', 'status'));
  const labels = swarmNodeLabels(node);
  labels[swarmLabelPrefix + 'node_engine_version'] = scalarLabel(field(engine, 'EngineVersion', 'engineVersion'));
  const managerStatus = recordOrEmpty(field(node, 'ManagerStatus', 'managerStatus'));
  if (Object.keys(managerStatus).length > 0) {
    labels[swarmLabelPrefix + 'node_manager_leader'] = String(Boolean(field(managerStatus, 'Leader', 'leader')));
    labels[swarmLabelPrefix + 'node_manager_reachability'] = scalarLabel(field(managerStatus, 'Reachability', 'reachability'));
    labels[swarmLabelPrefix + 'node_manager_address'] = scalarLabel(field(managerStatus, 'Addr', 'addr'));
  }
  return targetGroup(hostPort(scalarLabel(field(status, 'Addr', 'addr')), port), labels);
}

export function swarmNodeLabelIndex(nodes: readonly JsonRecord[]): Map<string, Record<string, string>> {
  return new Map(nodes.map((node) => [scalarLabel(field(node, 'ID', 'id')), swarmNodeLabels(node)]));
}

export function swarmServiceLabelIndex(services: readonly JsonRecord[]): Map<string, Record<string, string>> {
  return new Map(services.map((service) => [
    scalarLabel(field(service, 'ID', 'id')),
    Object.fromEntries(Object.entries(swarmServiceCommonLabels(service)).filter(([key]) =>
      !key.startsWith(swarmLabelPrefix + 'service_task_container_')
      && !key.startsWith(swarmLabelPrefix + 'service_updating_status'))),
  ]));
}

export function swarmServicePortIndex(services: readonly JsonRecord[]): Map<string, JsonRecord[]> {
  return new Map(services.map((service) => [
    scalarLabel(field(service, 'ID', 'id')),
    swarmPublishedPorts(service),
  ]));
}

export function swarmTaskTargetGroups(
  tasks: readonly JsonRecord[],
  serviceLabels: ReadonlyMap<string, Record<string, string>>,
  servicePorts: ReadonlyMap<string, readonly JsonRecord[]>,
  nodeLabels: ReadonlyMap<string, Record<string, string>>,
  networkLabels: ReadonlyMap<string, Record<string, string>>,
  fallbackPort: number,
): FileTargetGroup[] {
  const groups: FileTargetGroup[] = [];
  for (const task of tasks) {
    const status = recordOrEmpty(field(task, 'Status', 'status'));
    const commonLabels: Record<string, string> = {
      [swarmLabelPrefix + 'task_id']: scalarLabel(field(task, 'ID', 'id')),
      [swarmLabelPrefix + 'task_desired_state']: scalarLabel(field(task, 'DesiredState', 'desiredState')),
      [swarmLabelPrefix + 'task_state']: scalarLabel(field(status, 'State', 'state')),
      [swarmLabelPrefix + 'task_slot']: scalarLabel(field(task, 'Slot', 'slot')),
    };
    const containerStatus = recordOrEmpty(field(status, 'ContainerStatus', 'containerStatus'));
    const containerId = scalarLabel(field(containerStatus, 'ContainerID', 'containerID'));
    if (containerId.length > 0) {commonLabels[swarmLabelPrefix + 'task_container_id'] = containerId;}
    const spec = recordOrEmpty(field(task, 'Spec', 'spec'));
    const containerSpec = recordOrEmpty(field(spec, 'ContainerSpec', 'containerSpec'));
    addSanitizedMapLabels(commonLabels, swarmLabelPrefix + 'container_label_', field(containerSpec, 'Labels', 'labels'));

    const serviceId = scalarLabel(field(task, 'ServiceID', 'serviceID'));
    Object.assign(commonLabels, serviceLabels.get(serviceId) ?? {});
    const nodeId = scalarLabel(field(task, 'NodeID', 'nodeID'));
    Object.assign(commonLabels, nodeLabels.get(nodeId) ?? {});

    const portStatus = recordOrEmpty(field(status, 'PortStatus', 'portStatus'));
    for (const portValue of list(field(portStatus, 'Ports', 'ports'))) {
      const publishedPort = recordOrEmpty(portValue);
      if (scalarLabel(field(publishedPort, 'Protocol', 'protocol')).toLowerCase() !== 'tcp') {continue;}
      const labels = mergeLabels(commonLabels);
      labels[swarmLabelPrefix + 'task_port_publish_mode'] = scalarLabel(field(publishedPort, 'PublishMode', 'publishMode'));
      groups.push(targetGroup(
        hostPort(labels[swarmLabelPrefix + 'node_address'] ?? '', scalarLabel(field(publishedPort, 'PublishedPort', 'publishedPort'))),
        labels,
      ));
    }

    const ports = (servicePorts.get(serviceId) ?? [])
      .filter((item) => scalarLabel(field(item, 'Protocol', 'protocol')).toLowerCase() === 'tcp');
    for (const attachmentValue of list(field(task, 'NetworksAttachments', 'networksAttachments'))) {
      const attachment = recordOrEmpty(attachmentValue);
      const network = recordOrEmpty(field(attachment, 'Network', 'network'));
      const networkId = scalarLabel(field(network, 'ID', 'id'));
      const networkSpecificLabels = networkLabels.get(networkId) ?? {};
      for (const addressValue of list(field(attachment, 'Addresses', 'addresses'))) {
        const address = parseCidrAddress(addressValue);
        if (ports.length === 0) {
          groups.push(targetGroup(hostPort(address, fallbackPort), mergeLabels(commonLabels, networkSpecificLabels)));
          continue;
        }
        for (const publishedPort of ports) {
          const labels = mergeLabels(commonLabels, networkSpecificLabels);
          labels[swarmLabelPrefix + 'task_port_publish_mode'] = scalarLabel(field(publishedPort, 'PublishMode', 'publishMode'));
          groups.push(targetGroup(
            hostPort(address, scalarLabel(field(publishedPort, 'PublishedPort', 'publishedPort'))),
            labels,
          ));
        }
      }
    }
  }
  return groups;
}
