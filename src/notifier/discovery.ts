import { parsePrometheusConfig, type AlertmanagerConfig, type PrometheusConfig, type ScrapeConfig, type ServiceDiscoveryConfigs } from '../config/index.js';
import type { DiscoveredGroup } from '../scrape/targets.js';
import { ScrapeManager } from '../scrape/manager.js';
import type { Appendable } from '../storage/interfaces.js';

const discoveryFields = [
  'fileSdConfigs',
  'dnsSdConfigs',
  'httpSdConfigs',
  'consulSdConfigs',
  'kubernetesSdConfigs',
  'ec2SdConfigs',
  'ecsSdConfigs',
  'lightsailSdConfigs',
  'elasticacheSdConfigs',
  'mskSdConfigs',
  'mqSdConfigs',
  'rdsSdConfigs',
  'digitalOceanSdConfigs',
  'gceSdConfigs',
  'azureSdConfigs',
  'hetznerSdConfigs',
  'ionosSdConfigs',
  'vultrSdConfigs',
  'linodeSdConfigs',
  'scalewaySdConfigs',
  'nomadSdConfigs',
  'eurekaSdConfigs',
  'marathonSdConfigs',
  'openstackSdConfigs',
  'puppetDbSdConfigs',
  'uyuniSdConfigs',
  'ovhCloudSdConfigs',
  'outscaleSdConfigs',
  'tritonSdConfigs',
  'stackitSdConfigs',
  'kumaSdConfigs',
  'ociSdConfigs',
  'nerveSdConfigs',
  'serversetSdConfigs',
  'dockerSdConfigs',
  'dockerSwarmSdConfigs',
] as const satisfies readonly (keyof ServiceDiscoveryConfigs)[];

const emptyStorage: Appendable = Object.freeze({
  async append(): Promise<void> {},
});

function createDiscoveryConfig(configs: readonly AlertmanagerConfig[]): Readonly<{
  config: PrometheusConfig;
  jobNames: readonly string[];
}> {
  const parsed = parsePrometheusConfig({
    scrape_configs: [{ job_name: 'alertmanager-discovery-template' }],
  });
  const template = parsed.scrapeConfigs[0]!;

  const jobNames = configs.map((_, index) => `alertmanager-discovery-${index}`);
  const scrapeConfigs: ScrapeConfig[] = configs.map((alertmanager, index) => {
    const serviceDiscovery = Object.fromEntries(
      discoveryFields.map((field) => [field, alertmanager[field] ?? []]),
    ) as ServiceDiscoveryConfigs;
    return Object.freeze({
      ...template,
      jobName: `alertmanager-discovery-${index}`,
      staticConfigs: Object.freeze([]),
      relabelConfigs: Object.freeze([]),
      ...serviceDiscovery,
    });
  });
  return Object.freeze({
    config: Object.freeze({ ...parsed, scrapeConfigs: Object.freeze(scrapeConfigs) }),
    jobNames: Object.freeze(jobNames),
  });
}

export class AlertmanagerDiscoveryManager {
  private configs: readonly AlertmanagerConfig[];
  private jobNames: readonly string[];
  private readonly manager: ScrapeManager;

  constructor(
    configs: readonly AlertmanagerConfig[],
    baseDirectory: string,
    private readonly onUpdate: (groups: readonly (readonly DiscoveredGroup[])[]) => void | Promise<void>,
  ) {
    const discovery = createDiscoveryConfig(configs);
    this.configs = configs;
    this.jobNames = discovery.jobNames;
    this.manager = new ScrapeManager(discovery.config, emptyStorage, baseDirectory, {
      discoveryOnly: true,
      onDiscoveredGroups: (groups) => this.publish(groups),
    });
  }

  async validate(): Promise<void> {
    await this.manager.validate();
  }

  async start(): Promise<void> {
    await this.manager.start();
  }

  async stop(): Promise<void> {
    await this.manager.stop();
  }

  async reload(configs: readonly AlertmanagerConfig[]): Promise<void> {
    const previousConfigs = this.configs;
    const previousJobNames = this.jobNames;
    const next = createDiscoveryConfig(configs);
    this.configs = configs;
    this.jobNames = next.jobNames;
    try {
      await this.manager.reload(next.config);
    } catch (error) {
      this.configs = previousConfigs;
      this.jobNames = previousJobNames;
      throw error;
    }
  }

  private async publish(groups: readonly DiscoveredGroup[]): Promise<void> {
    const groupsByConfig = this.jobNames.map((): DiscoveredGroup[] => []);
    for (const group of groups) {
      const index = this.jobNames.indexOf(group.jobName);
      if (index >= 0) {groupsByConfig[index]?.push(group);}
    }
    await this.onUpdate(Object.freeze(groupsByConfig.map((configGroups) => Object.freeze(configGroups))));
  }
}
