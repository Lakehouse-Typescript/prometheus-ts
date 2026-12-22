import type { KubernetesSdConfig } from '../config/index.js';
import { log } from '../util/logger.js';
import { closeKubernetesTransport, type KubernetesHttpTransport } from './kubernetes-config.js';
import type { FileTargetGroup } from './file.js';
import {
  abortPromise,
  delay,
  makeResourceDescriptor,
  objectKey,
  resourceKinds,
  type KubeConfig,
  type KubernetesObject,
  type KubernetesRecord,
  type KubernetesSdk,
  type ResourceDescriptor,
  type ResourceKind,
  type ResourceTable,
} from './kubernetes-utils.js';

export abstract class KubernetesDiscoveryBase {
  protected readonly objects = new Map<ResourceKind, ResourceTable>(resourceKinds.map((kind) => [kind, new Map()]));
  private readonly namespaces: readonly string[] | undefined;
  private readonly descriptors: readonly ResourceDescriptor[];
  protected readonly sdk: KubernetesSdk;

  protected constructor(
    protected readonly config: KubernetesSdConfig,
    protected readonly kubeConfig: KubeConfig,
    protected readonly transport: KubernetesHttpTransport,
    sdk: KubernetesSdk,
  ) {
    this.sdk = sdk;
    const configuredNamespaces = [...config.namespaces.names];
    if (config.namespaces.ownNamespace) {
      const context = kubeConfig.getContextObject(kubeConfig.getCurrentContext());
      const ownNamespace = context?.namespace;
      if (ownNamespace) {configuredNamespaces.push(ownNamespace);}
    }
    this.namespaces = configuredNamespaces.length > 0 ? Object.freeze([...new Set(configuredNamespaces)]) : undefined;
    this.descriptors = this.createDescriptors();
  }

  async close(): Promise<void> {
    await closeKubernetesTransport(this.transport);
  }

  private createDescriptors(): readonly ResourceDescriptor[] {
    const kinds = new Set<ResourceKind>([this.config.role]);
    if (this.config.role === 'endpoints' || this.config.role === 'endpointslice') {
      kinds.add('pod');
      kinds.add('service');
    }
    const role = this.config.role;
    const hasPods = role === 'pod' || role === 'endpoints'
      || role === 'endpointslice';
    if (hasPods && this.config.attachMetadata.node) {kinds.add('node');}
    if (role !== 'node' && this.config.attachMetadata.namespace) {
      kinds.add('namespace');
    }
    if (hasPods && this.config.attachMetadata.deployment) {
      kinds.add('replicaset');
    }
    if (hasPods && (this.config.attachMetadata.job
      || this.config.attachMetadata.cronjob)) {kinds.add('job');}

    const descriptors: ResourceDescriptor[] = [];
    for (const kind of kinds) {
      if (kind === 'node' || kind === 'namespace') {
        descriptors.push(makeResourceDescriptor(this.config, this.kubeConfig, this.sdk, kind));
        continue;
      }
      const namespaces = this.namespaces ?? [undefined];
      for (const namespace of namespaces) {
        descriptors.push(makeResourceDescriptor(this.config, this.kubeConfig, this.sdk, kind, namespace));
      }
    }
    return Object.freeze(descriptors);
  }

  async run(signal: AbortSignal, onTargets: (groups: readonly FileTargetGroup[]) => void): Promise<void> {
    await Promise.all(this.descriptors.map((descriptor) => this.runInformer(descriptor, signal, onTargets)));
  }

  private async runInformer(
    descriptor: ResourceDescriptor,
    signal: AbortSignal,
    onTargets: (groups: readonly FileTargetGroup[]) => void,
  ): Promise<void> {
    const informer = new this.sdk.ListWatch<KubernetesObject>(
      descriptor.path,
      new this.sdk.Watch(this.kubeConfig),
      descriptor.list,
      false,
      descriptor.selector.label,
      descriptor.selector.field,
    );
    let initialSyncComplete = false;
    let backoffMs = 1_000;
    const update = (object: KubernetesObject): void => {
      backoffMs = 1_000;
      const table = this.objects.get(descriptor.kind) as ResourceTable;
      table.set(objectKey(object), object as KubernetesRecord);
      this.scheduleTargetUpdate(onTargets);
    };
    const remove = (object: KubernetesObject): void => {
      backoffMs = 1_000;
      const table = this.objects.get(descriptor.kind) as ResourceTable;
      table.delete(objectKey(object));
      this.scheduleTargetUpdate(onTargets);
    };
    informer.on(this.sdk.ADD, update);
    informer.on(this.sdk.UPDATE, update);
    informer.on(this.sdk.DELETE, remove);

    let failure: unknown;
    let signalFailure!: () => void;
    let failurePromise!: Promise<void>;
    const onError = (error?: unknown): void => {
      failure = error ?? new Error('Kubernetes API watch ended');
      signalFailure();
    };
    informer.on(this.sdk.ERROR, onError);
    const stopped = abortPromise(signal);
    try {
      while (!signal.aborted) {
        const watchStartedAt = Date.now();
        failure = undefined;
        failurePromise = new Promise<void>((resolvePromise) => {
          signalFailure = resolvePromise;
        });
        try {
          await Promise.race([informer.start(), failurePromise, stopped]);
        } catch (error) {
          failure = error;
        }
        if (signal.aborted) {break;}
        if (failure === undefined && !initialSyncComplete) {
          initialSyncComplete = true;
          this.scheduleTargetUpdate(onTargets);
        }
        if (failure === undefined) {
          const result = await Promise.race([failurePromise.then(() => 'failure' as const), stopped.then(() => 'stop' as const)]);
          if (result === 'stop') {break;}
        }
        if (signal.aborted) {break;}
        if (Date.now() - watchStartedAt >= 30_000) {backoffMs = 1_000;}
        await informer.stop();
        const detail = failure instanceof Error ? `: ${failure.message}` : '';
        log('warn', `Kubernetes SD ${this.config.role} ${descriptor.kind} watch will retry${detail}`);
        await delay(Math.ceil(backoffMs * (0.8 + Math.random() * 0.4)), signal);
        backoffMs = Math.min(30_000, backoffMs * 2);
      }
    } finally {
      await informer.stop();
      informer.off(this.sdk.ADD, update);
      informer.off(this.sdk.UPDATE, update);
      informer.off(this.sdk.DELETE, remove);
      informer.off(this.sdk.ERROR, onError);
    }
  }

  private targetUpdateScheduled = false;

  private scheduleTargetUpdate(onTargets: (groups: readonly FileTargetGroup[]) => void): void {
    if (this.targetUpdateScheduled) {return;}
    this.targetUpdateScheduled = true;
    queueMicrotask(() => {
      this.targetUpdateScheduled = false;
      onTargets(this.targetGroups());
    });
  }


  protected table(kind: ResourceKind): ResourceTable {
    return this.objects.get(kind) as ResourceTable;
  }

  protected entries(kind: ResourceKind): readonly KubernetesRecord[] {
    return [...this.table(kind).values()];
  }

  protected abstract targetGroups(): readonly FileTargetGroup[];
}
