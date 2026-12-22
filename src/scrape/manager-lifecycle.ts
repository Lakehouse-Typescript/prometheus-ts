import {
  getScrapeConfigBaseDirectory,
  getScrapeConfigSource,
  type PrometheusConfig,
  type ScrapeConfig,
} from '../config/index.js';
import { isDeepStrictEqual } from 'node:util';
import type { FileTargetGroup } from '../discovery/file.js';
import { getLabel } from '../model/labels.js';
import {
  createTargetLists,
  targetUrl as scrapeUrl,
  type DroppedTarget,
} from './targets.js';
import type { ScrapeManagerMetrics, TargetMetricMetadataSet, TargetStatus } from './manager-types.js';
import {
  providerDiscoveryDefinitions,
  type ProviderDiscoveryKey,
} from './manager-provider-registry.js';
import { sortCooperatively } from '../util/sort.js';
import { ScrapeManagerReconcileTargets } from './manager-reconcile.js';

function retainUnchangedDiscoveryGroups<TGroup, TConfig>(
  groups: Map<string, TGroup>,
  previous: PrometheusConfig,
  next: PrometheusConfig,
  configsForJob: (job: ScrapeConfig) => readonly TConfig[],
): void {
  const previousJobs = new Map(
    previous.scrapeConfigs.map((job) => [job.jobName, job]),
  );
  const nextJobs = new Map(
    next.scrapeConfigs.map((job) => [job.jobName, job]),
  );
  for (const key of groups.keys()) {
    let entry: unknown;
    try {
      entry = JSON.parse(key);
    } catch {
      groups.delete(key);
      continue;
    }
    if (
      !Array.isArray(entry)
      || typeof entry[0] !== 'string'
      || !Number.isSafeInteger(entry[1])
    ) {
      groups.delete(key);
      continue;
    }
    const index = entry[1] as number;
    const jobName = entry[0];
    if (
      getScrapeConfigBaseDirectory(previous, jobName)
      !== getScrapeConfigBaseDirectory(next, jobName)
    ) {
      groups.delete(key);
      continue;
    }
    const previousJob = previousJobs.get(jobName);
    const nextJob = nextJobs.get(jobName);
    const previousSource = previousJob && configsForJob(previousJob)[index];
    const nextSource = nextJob && configsForJob(nextJob)[index];
    if (
      previousSource === undefined
      || nextSource === undefined
      || !isDeepStrictEqual(previousSource, nextSource)
    ) {
      groups.delete(key);
    }
  }
}

interface DiscoveryGroupsSnapshot {
  file: Map<string, Map<string, readonly FileTargetGroup[]>>;
  providers: Map<ProviderDiscoveryKey, Map<string, readonly FileTargetGroup[]>>;
}

export abstract class ScrapeManagerLifecycle extends ScrapeManagerReconcileTargets {
  private lifecycleQueue: Promise<void> = Promise.resolve();

  private serializeLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    if (this.discoveredGroupsCallbackContext.getStore()?.active) {
      return Promise.reject(new TypeError(
        'Cannot call scrape manager lifecycle methods from onDiscoveredGroups',
      ));
    }
    const result = this.lifecycleQueue.then(operation);
    this.lifecycleQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  reload(config: PrometheusConfig): Promise<void> {
    return this.serializeLifecycle(() => this.reloadInternal(config));
  }

  private async reloadInternal(config: PrometheusConfig): Promise<void> {
    const previous = this.config;
    if (isDeepStrictEqual(previous, config)
      && previous.scrapeConfigs.every((job) => getScrapeConfigBaseDirectory(previous, job.jobName)
        === getScrapeConfigBaseDirectory(config, job.jobName))) {
      if (this.controller && !this.controller.signal.aborted) {
        await this.enqueueRefresh(async () => {
          await this.refreshAllFileConfigs();
          await this.reconcileTargets();
        });
      }
      return;
    }
    const wasRunning = this.controller !== undefined;
    await this.stopInternal();
    const previousGroups = this.snapshotDiscoveryGroups();
    try {
      await this.replaceConfig(config);
      if (wasRunning) {
        await this.startInternal();
      } else {
        await this.reconcileTargets();
      }
    } catch (error) {
      await this.stopInternal();
      await this.replaceConfig(previous);
      this.restoreDiscoveryGroups(previousGroups);
      if (wasRunning) {
        await this.startInternal();
      } else {
        await this.reconcileTargets();
      }
      throw error;
    }
  }

  start(): Promise<void> {
    return this.serializeLifecycle(() => this.startInternal());
  }

  private async startInternal(): Promise<void> {
    if (this.controller) {return;}
    await this.scrapeFailureLog.configure(this.scrapeFailureLogPaths(this.config));
    this.controller = new AbortController();
    try {
      await this.enqueueRefresh(async () => {
        await this.refreshAllFileConfigs();
        await this.reconcileTargets();
      });
    } catch (error) {
      await this.stopInternal();
      throw error;
    }
    if (this.controller.signal.aborted) {return;}
    for (const target of this.targets.values()) {this.startTarget(target, this.controller.signal);}
    this.installFileWatchers();
    const signal = this.controller.signal;
    this.discoveryLoops = this.config.scrapeConfigs.flatMap((job) => [
      ...job.fileSdConfigs.map((fileConfig, index) => this.runDiscoveryLoop(job, fileConfig, index, signal)),
      ...job.dnsSdConfigs.map((dnsConfig, index) => this.runDnsDiscoveryLoop(job, dnsConfig, index, signal)),
      ...job.httpSdConfigs.map((httpConfig, index) => this.runHttpDiscoveryLoop(job, httpConfig, index, signal)),
      ...job.consulSdConfigs.map((consulConfig, index) => this.runConsulDiscoveryLoop(job, consulConfig, index, signal)),
      ...job.kubernetesSdConfigs.map((kubernetesConfig, index) =>
        this.runKubernetesDiscovery(job, kubernetesConfig, index, signal)),
      ...job.ec2SdConfigs.map((ec2Config, index) => this.runEc2DiscoveryLoop(job, ec2Config, index, signal)),
      ...job.ecsSdConfigs.map((ecsConfig, index) => this.runEcsDiscoveryLoop(job, ecsConfig, index, signal)),
      ...job.lightsailSdConfigs.map((lightsailConfig, index) =>
        this.runLightsailDiscoveryLoop(job, lightsailConfig, index, signal)),
      ...job.elasticacheSdConfigs.map((elasticacheConfig, index) =>
        this.runElasticacheDiscoveryLoop(job, elasticacheConfig, index, signal)),
      ...job.mskSdConfigs.map((mskConfig, index) => this.runMskDiscoveryLoop(job, mskConfig, index, signal)),
      ...job.mqSdConfigs.map((mqConfig, index) => this.runMqDiscoveryLoop(job, mqConfig, index, signal)),
      ...job.rdsSdConfigs.map((rdsConfig, index) => this.runRdsDiscoveryLoop(job, rdsConfig, index, signal)),
      ...job.digitalOceanSdConfigs.map((digitalOceanConfig, index) =>
        this.runDigitalOceanDiscoveryLoop(job, digitalOceanConfig, index, signal)),
      ...job.gceSdConfigs.map((gceConfig, index) => this.runGceDiscoveryLoop(job, gceConfig, index, signal)),
      ...job.azureSdConfigs.map((azureConfig, index) =>
        this.runAzureDiscoveryLoop(job, azureConfig, index, signal)),
      ...job.hetznerSdConfigs.map((hetznerConfig, index) =>
        this.runHetznerDiscoveryLoop(job, hetznerConfig, index, signal)),
      ...job.ionosSdConfigs.map((ionosConfig, index) =>
        this.runIonosDiscoveryLoop(job, ionosConfig, index, signal)),
      ...job.vultrSdConfigs.map((vultrConfig, index) =>
        this.runVultrDiscoveryLoop(job, vultrConfig, index, signal)),
      ...job.linodeSdConfigs.map((linodeConfig, index) =>
        this.runLinodeDiscoveryLoop(job, linodeConfig, index, signal)),
      ...job.scalewaySdConfigs.map((scalewayConfig, index) =>
        this.runScalewayDiscoveryLoop(job, scalewayConfig, index, signal)),
      ...job.nomadSdConfigs.map((nomadConfig, index) =>
        this.runNomadDiscoveryLoop(job, nomadConfig, index, signal)),
      ...job.eurekaSdConfigs.map((eurekaConfig, index) =>
        this.runEurekaDiscoveryLoop(job, eurekaConfig, index, signal)),
      ...job.marathonSdConfigs.map((marathonConfig, index) =>
        this.runMarathonDiscoveryLoop(job, marathonConfig, index, signal)),
      ...job.openstackSdConfigs.map((openstackConfig, index) =>
        this.runOpenStackDiscoveryLoop(job, openstackConfig, index, signal)),
      ...job.puppetDbSdConfigs.map((puppetDbConfig, index) =>
        this.runPuppetDbDiscoveryLoop(job, puppetDbConfig, index, signal)),
      ...job.uyuniSdConfigs.map((uyuniConfig, index) =>
        this.runUyuniDiscoveryLoop(job, uyuniConfig, index, signal)),
      ...job.ovhCloudSdConfigs.map((ovhCloudConfig, index) =>
        this.runOvhCloudDiscoveryLoop(job, ovhCloudConfig, index, signal)),
      ...job.outscaleSdConfigs.map((outscaleConfig, index) =>
        this.runOutscaleDiscoveryLoop(job, outscaleConfig, index, signal)),
      ...job.tritonSdConfigs.map((tritonConfig, index) =>
        this.runTritonDiscoveryLoop(job, tritonConfig, index, signal)),
      ...job.stackitSdConfigs.map((stackitConfig, index) =>
        this.runStackitDiscoveryLoop(job, stackitConfig, index, signal)),
      ...job.kumaSdConfigs.map((kumaConfig, index) =>
        this.runKumaDiscoveryLoop(job, kumaConfig, index, signal)),
      ...job.ociSdConfigs.map((ociConfig, index) =>
        this.runOciDiscoveryLoop(job, ociConfig, index, signal)),
      ...job.nerveSdConfigs.map((nerveConfig, index) =>
        this.runNerveDiscoveryLoop(job, nerveConfig, index, signal)),
      ...job.serversetSdConfigs.map((serversetConfig, index) =>
        this.runServersetDiscoveryLoop(job, serversetConfig, index, signal)),
      ...job.dockerSdConfigs.map((dockerConfig, index) =>
        this.runDockerDiscoveryLoop(job, dockerConfig, index, signal)),
      ...job.dockerSwarmSdConfigs.map((dockerSwarmConfig, index) =>
        this.runDockerSwarmDiscoveryLoop(job, dockerSwarmConfig, index, signal)),
    ]);
  }

  stop(): Promise<void> {
    return this.serializeLifecycle(() => this.stopInternal());
  }

  private async stopInternal(): Promise<void> {
    const controller = this.controller;
    if (!controller) {
      await this.scrapeFailureLog.close();
      return;
    }
    controller.abort();
    if (this.watchRefreshTimer) {clearTimeout(this.watchRefreshTimer);}
    this.watchRefreshTimer = undefined;
    if (this.kubernetesRefreshTimer) {clearTimeout(this.kubernetesRefreshTimer);}
    this.kubernetesRefreshTimer = undefined;
    for (const watcher of this.fileWatchers.values()) {watcher.close();}
    this.fileWatchers.clear();
    for (const worker of this.targetWorkers.values()) {worker.controller.abort();}
    await Promise.allSettled([
      ...this.discoveryLoops,
      ...[...this.targetWorkers.values()].map(({ promise }) => promise),
      this.refreshQueue,
    ]);
    const scrapeHttpClients = [...this.scrapeHttpClients.values()];
    this.scrapeHttpClients.clear();
    await Promise.allSettled(scrapeHttpClients.map((client) => client.close()));
    this.controller = undefined;
    this.discoveryLoops = [];
    await this.scrapeFailureLog.close();
  }

  getTargets(): readonly TargetStatus[] {
    return [...this.status.values()].sort((left, right) => left.job.localeCompare(right.job) || left.instance.localeCompare(right.instance));
  }

  async getTargetsAsync(signal?: AbortSignal): Promise<readonly TargetStatus[]> {
    const targets = [...this.status.values()];
    await sortCooperatively(targets, (left, right) =>
      left.job.localeCompare(right.job) || left.instance.localeCompare(right.instance),
    () => signal?.throwIfAborted());
    return Object.freeze(targets);
  }

  getDroppedTargets(): readonly DroppedTarget[] {
    return this.droppedTargets;
  }

  getTargetMetadata(): readonly TargetMetricMetadataSet[] {
    const result: TargetMetricMetadataSet[] = [];
    for (const [id, metadata] of this.metadataByTarget) {
      const target = this.status.get(id);
      if (target) {result.push(Object.freeze({ targetLabels: target.labels, metadata }));}
    }
    return Object.freeze(result);
  }

  getMetrics(): ScrapeManagerMetrics {
    const targetsByJob = new Map<string, number>();
    const scrapeFailureLogMetrics = this.scrapeFailureLog.getMetrics();
    for (const target of this.targets.values()) {
      targetsByJob.set(target.job.jobName, (targetsByJob.get(target.job.jobName) ?? 0) + 1);
    }
    return Object.freeze({
      pools: Object.freeze(this.config.scrapeConfigs.map((job) => Object.freeze({
        jobName: job.jobName,
        targetLimit: job.targetLimit,
        targets: targetsByJob.get(job.jobName) ?? 0,
      }))),
      exceededTargetLimitTotal: this.exceededTargetLimitTotal,
      exceededNativeHistogramBucketLimitTotal: this.exceededNativeHistogramBucketLimitTotal,
      scrapeIterationsMissedTotal: this.scrapeIterationsMissedTotal,
      startTimestampSynthesisOutOfOrderTotal: this.startTimestampSynthesisOutOfOrderTotal,
      scrapeFailureLogEnabled: scrapeFailureLogMetrics.enabled,
      scrapeFailureLogFailuresTotal: scrapeFailureLogMetrics.failures,
    });
  }

  getScrapeConfig(jobName: string): ScrapeConfig | undefined {
    return this.config.scrapeConfigs.find(({ jobName: name }) => name === jobName);
  }

  getScrapeConfigSource(jobName: string): Readonly<Record<string, unknown>> | undefined {
    return getScrapeConfigSource(this.config, jobName);
  }

  private unchangedDiscoveryGroups(): readonly (readonly [
    Map<string, readonly FileTargetGroup[]>,
    (job: ScrapeConfig) => readonly unknown[],
  ])[] {
    return providerDiscoveryDefinitions.map(({ key, configsForJob }) => [
      this.providerGroupsFor(key),
      configsForJob,
    ] as const);
  }

  private snapshotDiscoveryGroups(): DiscoveryGroupsSnapshot {
    return {
      file: new Map([...this.fileGroups].map(([key, groups]) => [
        key,
        new Map(groups),
      ])),
      providers: new Map(providerDiscoveryDefinitions.map(({ key }) => [
        key,
        new Map(this.providerGroupsFor(key)),
      ] as const)),
    };
  }

  private restoreDiscoveryGroups(snapshot: DiscoveryGroupsSnapshot): void {
    this.fileGroups.clear();
    for (const [key, groups] of snapshot.file) {
      this.fileGroups.set(key, new Map(groups));
    }
    for (const { key: provider } of providerDiscoveryDefinitions) {
      const groups = this.providerGroupsFor(provider);
      groups.clear();
      for (const [groupKey, value] of snapshot.providers.get(provider) ?? []) {
        groups.set(groupKey, value);
      }
    }
  }

  protected async replaceConfig(config: PrometheusConfig): Promise<void> {
    const previousConfig = this.config;
    const previousStaticTargetIds = new Set(
      createTargetLists(this.config).activeTargets.map(({ id }) => id),
    );
    const targetLists = createTargetLists(config);
    const staticTargetIds = new Set(
      targetLists.activeTargets.map(({ id }) => id),
    );
    const configuredJobs = new Set(
      config.scrapeConfigs.map(({ jobName }) => jobName),
    );
    for (const [id, target] of this.targets) {
      if (staticTargetIds.has(id)) {continue;}
      if (
        previousStaticTargetIds.has(id)
        || !configuredJobs.has(target.job.jobName)
      ) {
        await this.removeTarget(id);
      }
    }
    const unchangedGroups = this.unchangedDiscoveryGroups();
    retainUnchangedDiscoveryGroups(
      this.fileGroups,
      previousConfig,
      config,
      (job) => job.fileSdConfigs,
    );
    for (const [groups, configsForJob] of unchangedGroups) {
      retainUnchangedDiscoveryGroups(
        groups, previousConfig, config, configsForJob,
      );
    }
    this.config = config;
    for (const target of targetLists.activeTargets) {
      if (!this.targets.has(target.id)) {
        this.addTarget(target);
        continue;
      }
      this.targets.set(target.id, target);
      const currentStatus = this.status.get(target.id);
      if (currentStatus) {
        this.status.set(target.id, {
          ...currentStatus,
          job: target.job.jobName,
          instance: getLabel(target.labels, 'instance') ?? target.address,
          discoveredLabels: target.discoveredLabels,
          labels: target.labels,
          scrapeUrl: scrapeUrl(target).toString(),
          scrapeTimeoutMs: target.job.scrapeTimeoutMs,
          scrapeIntervalMs: target.job.scrapeIntervalMs,
        });
      }
    }
    this.retainDroppedTargets(targetLists.droppedTargets);
  }

}
