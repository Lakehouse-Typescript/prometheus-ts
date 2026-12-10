import type { ScrapeConfig } from '../config/index.js';
import { readFileTargetGroups } from '../discovery/file.js';
import { loadDiscoveryProvider } from '../discovery/lazy.js';
import { validateConsulSdConfig } from '../discovery/consul.js';
import { validateHttpSdConfig } from '../discovery/http.js';
import { resolveFilePatterns } from '../util/glob.js';
import { HttpClient } from '../util/http-client.js';
import { ScrapeManagerState } from './manager-state.js';

async function validateConfigs<Config>(
  configs: readonly Config[],
  validate: (config: Config) => Promise<void>,
): Promise<void> {
  for (const config of configs) {await validate(config);}
}

export abstract class ScrapeManagerValidation extends ScrapeManagerState {
  async validate(): Promise<void> {
    await this.scrapeFailureLog.validate(this.scrapeFailureLogPaths(this.config));
    for (const job of this.config.scrapeConfigs) {
      await this.validateScrapeJob(job);
      await this.validateCloudDiscoveryConfigs(job);
      await this.validatePlatformDiscoveryConfigs(job);
      await this.validateExtendedDiscoveryConfigs(job);
    }
  }

  private async validateScrapeJob(job: ScrapeConfig): Promise<void> {
    const baseDirectory = this.baseDirectoryForJob(job);
    if (job.httpConfig) {
      const client = new HttpClient(job.httpConfig, baseDirectory);
      try {
        await client.validate();
      } finally {
        await client.close();
      }
    }
    for (const fileConfig of job.fileSdConfigs) {
      const files = await resolveFilePatterns(baseDirectory, fileConfig.files);
      for (const file of files) {await readFileTargetGroups(file);}
    }
    await validateConfigs(job.kubernetesSdConfigs, async (config) => {
      const { KubernetesDiscovery } = await loadDiscoveryProvider('kubernetes');
      const discovery = await KubernetesDiscovery.create(config, baseDirectory);
      await discovery.close();
    });
    for (const config of job.httpSdConfigs) {await validateHttpSdConfig(config, baseDirectory);}
    for (const config of job.consulSdConfigs) {await validateConsulSdConfig(config, baseDirectory);}

  }

  private async validateCloudDiscoveryConfigs(job: ScrapeConfig): Promise<void> {
    const baseDirectory = this.baseDirectoryForJob(job);
    await validateConfigs(job.ec2SdConfigs, async (config) => {
      const { validateEc2SdConfig } = await loadDiscoveryProvider('ec2');
      await validateEc2SdConfig(config, baseDirectory);
    });
    await validateConfigs(job.ecsSdConfigs, async (config) => {
      const { validateEcsSdConfig } = await loadDiscoveryProvider('ecs');
      await validateEcsSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.lightsailSdConfigs, async (config) => {
      const { validateLightsailSdConfig } = await loadDiscoveryProvider('lightsail');
      await validateLightsailSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.elasticacheSdConfigs, async (config) => {
      const { validateElasticacheSdConfig } = await loadDiscoveryProvider('elasticache');
      await validateElasticacheSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.mskSdConfigs, async (config) => {
      const { validateMskSdConfig } = await loadDiscoveryProvider('msk');
      await validateMskSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.mqSdConfigs, async (config) => {
      const { validateMqSdConfig } = await loadDiscoveryProvider('mq');
      await validateMqSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.rdsSdConfigs, async (config) => {
      const { validateRdsSdConfig } = await loadDiscoveryProvider('rds');
      await validateRdsSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.digitalOceanSdConfigs, async (config) => {
      const { validateDigitalOceanSdConfig } = await loadDiscoveryProvider('digitalocean');
      await validateDigitalOceanSdConfig(config, baseDirectory);
    });
  }

  private async validatePlatformDiscoveryConfigs(job: ScrapeConfig): Promise<void> {
    const baseDirectory = this.baseDirectoryForJob(job);
    await validateConfigs(job.gceSdConfigs, async (config) => {
      const { validateGceSdConfig } = await loadDiscoveryProvider('gce');
      await validateGceSdConfig(config);
    });
    await validateConfigs(job.azureSdConfigs, async (config) => {
      const { validateAzureSdConfig } = await loadDiscoveryProvider('azure');
      await validateAzureSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.hetznerSdConfigs, async (config) => {
      const { validateHetznerSdConfig } = await loadDiscoveryProvider('hetzner');
      await validateHetznerSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.ionosSdConfigs, async (config) => {
      const { validateIonosSdConfig } = await loadDiscoveryProvider('ionos');
      await validateIonosSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.vultrSdConfigs, async (config) => {
      const { validateVultrSdConfig } = await loadDiscoveryProvider('vultr');
      await validateVultrSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.linodeSdConfigs, async (config) => {
      const { validateLinodeSdConfig } = await loadDiscoveryProvider('linode');
      await validateLinodeSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.scalewaySdConfigs, async (config) => {
      const { validateScalewaySdConfig } = await loadDiscoveryProvider('scaleway');
      await validateScalewaySdConfig(config, baseDirectory);
    });
    await validateConfigs(job.nomadSdConfigs, async (config) => {
      const { validateNomadSdConfig } = await loadDiscoveryProvider('nomad');
      await validateNomadSdConfig(config, baseDirectory);
    });
  }

  private async validateExtendedDiscoveryConfigs(job: ScrapeConfig): Promise<void> {
    const baseDirectory = this.baseDirectoryForJob(job);
    await validateConfigs(job.eurekaSdConfigs, async (config) => {
      const { validateEurekaSdConfig } = await loadDiscoveryProvider('eureka');
      await validateEurekaSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.marathonSdConfigs, async (config) => {
      const { validateMarathonSdConfig } = await loadDiscoveryProvider('marathon');
      await validateMarathonSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.openstackSdConfigs, async (config) => {
      const { validateOpenStackSdConfig } = await loadDiscoveryProvider('openstack');
      await validateOpenStackSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.puppetDbSdConfigs, async (config) => {
      const { validatePuppetDbSdConfig } = await loadDiscoveryProvider('puppetdb');
      await validatePuppetDbSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.uyuniSdConfigs, async (config) => {
      const { validateUyuniSdConfig } = await loadDiscoveryProvider('uyuni');
      await validateUyuniSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.ovhCloudSdConfigs, async (config) => {
      const { validateOvhCloudSdConfig } = await loadDiscoveryProvider('ovhcloud');
      await validateOvhCloudSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.outscaleSdConfigs, async (config) => {
      const { validateOutscaleSdConfig } = await loadDiscoveryProvider('outscale');
      await validateOutscaleSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.tritonSdConfigs, async (config) => {
      const { validateTritonSdConfig } = await loadDiscoveryProvider('triton');
      await validateTritonSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.stackitSdConfigs, async (config) => {
      const { validateStackitSdConfig } = await loadDiscoveryProvider('stackit');
      await validateStackitSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.kumaSdConfigs, async (config) => {
      const { validateKumaSdConfig } = await loadDiscoveryProvider('kuma');
      await validateKumaSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.ociSdConfigs, async (config) => {
      const { validateOciSdConfig } = await loadDiscoveryProvider('oci');
      await validateOciSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.dockerSdConfigs, async (config) => {
      const { validateDockerSdConfig } = await loadDiscoveryProvider('moby');
      await validateDockerSdConfig(config, baseDirectory);
    });
    await validateConfigs(job.dockerSwarmSdConfigs, async (config) => {
      const { validateDockerSwarmSdConfig } = await loadDiscoveryProvider('moby');
      await validateDockerSwarmSdConfig(config, baseDirectory);
    });
  }
}
