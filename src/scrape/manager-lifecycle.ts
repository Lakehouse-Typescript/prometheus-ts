import { getScrapeConfigSource, type PrometheusConfig, type ScrapeConfig } from '../config/index.js';
import { createTargetLists, type DroppedTarget } from './targets.js';
import type { ScrapeManagerMetrics, TargetMetricMetadataSet, TargetStatus } from './manager-types.js';
import { sortCooperatively } from '../util/sort.js';
import { ScrapeManagerReconcileTargets } from './manager-reconcile.js';

export abstract class ScrapeManagerLifecycle extends ScrapeManagerReconcileTargets {
  async reload(config: PrometheusConfig): Promise<void> {
    const previous = this.config;
    const wasRunning = this.controller !== undefined;
    await this.stop();
    try {
      await this.replaceConfig(config);
      if (wasRunning) {await this.start();}
    } catch (error) {
      await this.stop();
      await this.replaceConfig(previous);
      if (wasRunning) {await this.start();}
      throw error;
    }
  }

  async start(): Promise<void> {
    if (this.controller) {return;}
    await this.scrapeFailureLog.configure(this.scrapeFailureLogPaths(this.config));
    this.controller = new AbortController();
    try {
      await this.enqueueRefresh(async () => {
        await this.refreshAllFileConfigs();
        await this.reconcileTargets();
      });
    } catch (error) {
      await this.stop();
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

  async stop(): Promise<void> {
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

  protected async replaceConfig(config: PrometheusConfig): Promise<void> {
    for (const id of Array.from(this.targets.keys())) {await this.removeTarget(id);}
    this.fileGroups.clear();
    this.dnsGroups.clear();
    this.httpGroups.clear();
    this.consulGroups.clear();
    this.kubernetesGroups.clear();
    this.ec2Groups.clear();
    this.ecsGroups.clear();
    this.lightsailGroups.clear();
    this.elasticacheGroups.clear();
    this.mskGroups.clear();
    this.mqGroups.clear();
    this.rdsGroups.clear();
    this.digitalOceanGroups.clear();
    this.gceGroups.clear();
    this.azureGroups.clear();
    this.hetznerGroups.clear();
    this.ionosGroups.clear();
    this.vultrGroups.clear();
    this.linodeGroups.clear();
    this.scalewayGroups.clear();
    this.nomadGroups.clear();
    this.eurekaGroups.clear();
    this.marathonGroups.clear();
    this.openstackGroups.clear();
    this.puppetDbGroups.clear();
    this.uyuniGroups.clear();
    this.ovhCloudGroups.clear();
    this.outscaleGroups.clear();
    this.tritonGroups.clear();
    this.stackitGroups.clear();
    this.kumaGroups.clear();
    this.ociGroups.clear();
    this.nerveGroups.clear();
    this.serversetGroups.clear();
    this.dockerGroups.clear();
    this.dockerSwarmGroups.clear();
    this.config = config;
    const targetLists = createTargetLists(config);
    for (const target of targetLists.activeTargets) {this.addTarget(target);}
    this.retainDroppedTargets(targetLists.droppedTargets);
  }

}
