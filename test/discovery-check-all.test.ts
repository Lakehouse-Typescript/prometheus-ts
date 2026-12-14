import { afterEach, describe, expect, test, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const groups = Object.freeze([Object.freeze({
    targets: Object.freeze(['mock:9100']),
    labels: Object.freeze({ source: 'mock' }),
  })]);
  const calls = {
    reads: 0, runs: 0, watches: 0, closes: 0, creates: 0,
    failReads: 0, failNonErrorReads: 0, failAfterAbortReads: 0,
    failRuns: 0, failWatches: 0, blockReads: 0, skipRunUpdate: 0,
  };
  async function read(signal?: AbortSignal): Promise<typeof groups> {
    calls.reads += 1;
    if (calls.failReads > 0) {
      calls.failReads -= 1;
      throw new Error('mock read failed');
    }
    if (calls.failNonErrorReads > 0) {
      calls.failNonErrorReads -= 1;
      throw 'mock non-Error failure';
    }
    if (calls.blockReads > 0 && signal) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      if (calls.failAfterAbortReads > 0) {
        calls.failAfterAbortReads -= 1;
        throw new Error('mock late read failed');
      }
    }
    return groups;
  }
  class FakeDiscovery {
    static async create(): Promise<FakeDiscovery> {
      calls.creates += 1;
      return new FakeDiscovery();
    }
    async read(signal?: AbortSignal): Promise<typeof groups> {
      return read(signal);
    }
    async run(_signal: AbortSignal, update: (value: typeof groups) => void): Promise<void> {
      calls.runs += 1;
      if (calls.failRuns > 0) {
        calls.failRuns -= 1;
        throw new Error('mock run failed');
      }
      if (calls.skipRunUpdate === 0) {update(groups);}
    }
    async watch(signal: AbortSignal, update: (value: typeof groups) => void | Promise<void>): Promise<void> {
      calls.watches += 1;
      if (calls.failWatches > 0) {
        calls.failWatches -= 1;
        throw new Error('mock watch failed');
      }
      await update(groups);
      if (signal.aborted) {return;}
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    }
    async close(): Promise<void> {
      calls.closes += 1;
    }
  }
  class FakeGceDiscovery {
    async read(signal?: AbortSignal): Promise<typeof groups> {
      return read(signal);
    }
  }
  async function readConsulTargetGroups(_config: unknown, _directory: string, signal: AbortSignal): Promise<typeof groups> {
    return read(signal);
  }
  async function delayedGroups(): Promise<typeof groups> {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    return groups;
  }
  return { calls, groups, FakeDiscovery, FakeGceDiscovery, readConsulTargetGroups, delayedGroups };
});

vi.mock('../src/discovery/kubernetes.js', () => ({ KubernetesDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/consul.js', () => ({ readConsulTargetGroups: harness.readConsulTargetGroups }));
vi.mock('../src/discovery/file.js', () => ({ readFileTargetGroups: harness.delayedGroups }));
vi.mock('../src/discovery/dns.js', () => ({ resolveDnsTargetGroups: harness.delayedGroups }));
vi.mock('../src/discovery/http.js', () => ({ readHttpTargetGroups: harness.delayedGroups }));
vi.mock('../src/util/glob.js', () => ({ resolveFilePatterns: harness.delayedGroups }));
vi.mock('../src/discovery/ec2.js', () => ({ Ec2Discovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/ecs.js', () => ({ EcsDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/lightsail.js', () => ({ LightsailDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/elasticache.js', () => ({ ElasticacheDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/msk.js', () => ({ MskDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/mq.js', () => ({ MqDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/rds.js', () => ({ RdsDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/digitalocean.js', () => ({ DigitalOceanDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/gce.js', () => ({ GceDiscovery: harness.FakeGceDiscovery }));
vi.mock('../src/discovery/azure.js', () => ({ AzureDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/hetzner.js', () => ({ HetznerDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/ionos.js', () => ({ IonosDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/vultr.js', () => ({ VultrDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/linode.js', () => ({ LinodeDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/scaleway.js', () => ({ ScalewayDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/nomad.js', () => ({ NomadDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/eureka.js', () => ({ EurekaDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/marathon.js', () => ({ MarathonDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/openstack.js', () => ({ OpenStackDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/puppetdb.js', () => ({ PuppetDbDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/uyuni.js', () => ({ UyuniDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/ovhcloud.js', () => ({ OvhCloudDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/outscale.js', () => ({ OutscaleDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/triton.js', () => ({ TritonDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/stackit.js', () => ({ StackitDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/kuma.js', () => ({ KumaDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/oci.js', () => ({ OciDiscovery: harness.FakeDiscovery }));
vi.mock('../src/discovery/zookeeper.js', () => ({
  NerveDiscovery: harness.FakeDiscovery,
  ServersetDiscovery: harness.FakeDiscovery,
}));
vi.mock('../src/discovery/moby.js', () => ({
  DockerDiscovery: harness.FakeDiscovery,
  DockerSwarmDiscovery: harness.FakeDiscovery,
}));

import { parsePrometheusConfig, type PrometheusConfig } from '../src/config/index.js';
import { checkServiceDiscovery } from '../src/discovery/check.js';
import { ScrapeManager } from '../src/scrape/manager.js';

afterEach(() => {
  for (const key of Object.keys(harness.calls) as (keyof typeof harness.calls)[]) {harness.calls[key] = 0;}
});

describe('service discovery checker provider dispatch', () => {
  test('reads and closes every configured provider and includes static targets', async () => {
    const base = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'all', static_configs: [{ targets: ['static:9090'] }],
    }] });
    const providerFields = [
      'kubernetesSdConfigs', 'consulSdConfigs', 'ec2SdConfigs', 'ecsSdConfigs', 'lightsailSdConfigs', 'elasticacheSdConfigs',
      'mskSdConfigs', 'mqSdConfigs', 'rdsSdConfigs', 'digitalOceanSdConfigs', 'gceSdConfigs', 'azureSdConfigs',
      'hetznerSdConfigs', 'ionosSdConfigs', 'vultrSdConfigs', 'linodeSdConfigs', 'scalewaySdConfigs', 'nomadSdConfigs',
      'eurekaSdConfigs', 'marathonSdConfigs', 'openstackSdConfigs', 'puppetDbSdConfigs', 'uyuniSdConfigs',
      'ovhCloudSdConfigs', 'outscaleSdConfigs', 'tritonSdConfigs', 'stackitSdConfigs', 'kumaSdConfigs', 'ociSdConfigs',
      'nerveSdConfigs', 'serversetSdConfigs', 'dockerSdConfigs', 'dockerSwarmSdConfigs',
    ] as const;
    const job = {
      ...base.scrapeConfigs[0]!,
      ...Object.fromEntries(providerFields.map((name) => [name, [{ refreshIntervalMs: 10_000 }]])),
    };
    const config = { ...base, scrapeConfigs: [job] } as unknown as PrometheusConfig;
    const targets = await checkServiceDiscovery(
      config,
      'all',
      process.cwd(),
      2_000,
    );
    expect(targets.map(({ discoveredLabels }) => discoveredLabels.find(({ name }) => name === '__address__')?.value))
      .toEqual(['static:9090', 'mock:9100']);
    expect(harness.calls.runs).toBe(1);
    expect(harness.calls.creates).toBe(8);
    expect(harness.calls.reads).toBe(providerFields.length - 1);
    expect(harness.calls.closes).toBe(providerFields.length - 2);
  });

  test('runs every provider refresh loop and closes its discovery on stop', async () => {
    const providerFields = [
      'kubernetesSdConfigs', 'consulSdConfigs', 'ec2SdConfigs', 'ecsSdConfigs', 'lightsailSdConfigs', 'elasticacheSdConfigs',
      'mskSdConfigs', 'mqSdConfigs', 'rdsSdConfigs', 'digitalOceanSdConfigs', 'gceSdConfigs', 'azureSdConfigs',
      'hetznerSdConfigs', 'ionosSdConfigs', 'vultrSdConfigs', 'linodeSdConfigs', 'scalewaySdConfigs', 'nomadSdConfigs',
      'eurekaSdConfigs', 'marathonSdConfigs', 'openstackSdConfigs', 'puppetDbSdConfigs', 'uyuniSdConfigs',
      'ovhCloudSdConfigs', 'outscaleSdConfigs', 'tritonSdConfigs', 'stackitSdConfigs', 'kumaSdConfigs', 'ociSdConfigs',
      'nerveSdConfigs', 'serversetSdConfigs', 'dockerSdConfigs', 'dockerSwarmSdConfigs',
    ] as const;
    const base = parsePrometheusConfig({ scrape_configs: [{ job_name: 'all-loop-providers' }] });
    const job = {
      ...base.scrapeConfigs[0]!,
      ...Object.fromEntries(providerFields.map((name) => [name, [{ refreshIntervalMs: 60_000 }]])),
    };
    const config = { ...base, scrapeConfigs: [job] } as unknown as PrometheusConfig;
    let discoveredGroupCount = 0;
    const manager = new ScrapeManager(config, { append: async () => undefined }, process.cwd(), {
      discoveryOnly: true,
      onDiscoveredGroups: (groups) => { discoveredGroupCount = groups.length; },
    });

    await manager.start();
    const deadline = Date.now() + 2_000;
    while ((harness.calls.reads < providerFields.length - 3 || harness.calls.runs === 0 || harness.calls.watches < 2
      || discoveredGroupCount < providerFields.length)
      && Date.now() < deadline) {await new Promise((resolve) => setTimeout(resolve, 5));}
    expect(harness.calls.reads).toBe(providerFields.length - 3);
    expect(harness.calls.runs).toBe(1);
    expect(harness.calls.watches).toBe(2);
    expect(discoveredGroupCount).toBe(providerFields.length);

    await manager.stop();
    expect(harness.calls.closes).toBe(providerFields.length - 2);
  });

  test('contains provider refresh failures and closes active discoveries', async () => {
    const providerFields = [
      'kubernetesSdConfigs', 'consulSdConfigs', 'ec2SdConfigs', 'ecsSdConfigs', 'lightsailSdConfigs', 'elasticacheSdConfigs',
      'mskSdConfigs', 'mqSdConfigs', 'rdsSdConfigs', 'digitalOceanSdConfigs', 'gceSdConfigs', 'azureSdConfigs',
      'hetznerSdConfigs', 'ionosSdConfigs', 'vultrSdConfigs', 'linodeSdConfigs', 'scalewaySdConfigs', 'nomadSdConfigs',
      'eurekaSdConfigs', 'marathonSdConfigs', 'openstackSdConfigs', 'puppetDbSdConfigs', 'uyuniSdConfigs',
      'ovhCloudSdConfigs', 'outscaleSdConfigs', 'tritonSdConfigs', 'stackitSdConfigs', 'kumaSdConfigs', 'ociSdConfigs',
      'nerveSdConfigs', 'serversetSdConfigs', 'dockerSdConfigs', 'dockerSwarmSdConfigs',
    ] as const;
    const base = parsePrometheusConfig({ scrape_configs: [{ job_name: 'failed-loop-providers' }] });
    const job = {
      ...base.scrapeConfigs[0]!,
      ...Object.fromEntries(providerFields.map((name) => [name, [{ refreshIntervalMs: 60_000 }]])),
    };
    const config = { ...base, scrapeConfigs: [job] } as unknown as PrometheusConfig;
    harness.calls.failReads = providerFields.length - 3;
    harness.calls.failRuns = 1;
    harness.calls.failWatches = 2;
    const manager = new ScrapeManager(config, { append: async () => undefined }, process.cwd(), { discoveryOnly: true });

    await manager.start();
    const deadline = Date.now() + 2_000;
    while ((harness.calls.reads < providerFields.length - 3 || harness.calls.runs === 0 || harness.calls.watches < 2)
      && Date.now() < deadline) {await new Promise((resolve) => setTimeout(resolve, 5));}
    expect(harness.calls.reads).toBe(providerFields.length - 3);
    expect(harness.calls.runs).toBe(1);
    expect(harness.calls.watches).toBe(2);

    await manager.stop();
    expect(harness.calls.closes).toBe(providerFields.length - 2);
  });

  test('stops pending provider reads at the observation deadline and normalizes thrown values', async () => {
    const base = parsePrometheusConfig({ scrape_configs: [{ job_name: 'aborted-provider-reads' }] });
    const providerFields = [
      'consulSdConfigs', 'ec2SdConfigs', 'ecsSdConfigs', 'lightsailSdConfigs', 'elasticacheSdConfigs',
      'mskSdConfigs', 'mqSdConfigs', 'rdsSdConfigs', 'digitalOceanSdConfigs', 'gceSdConfigs', 'azureSdConfigs',
      'hetznerSdConfigs', 'ionosSdConfigs', 'vultrSdConfigs', 'linodeSdConfigs', 'scalewaySdConfigs', 'nomadSdConfigs',
      'eurekaSdConfigs', 'marathonSdConfigs', 'openstackSdConfigs', 'puppetDbSdConfigs', 'uyuniSdConfigs',
      'ovhCloudSdConfigs', 'outscaleSdConfigs', 'tritonSdConfigs', 'stackitSdConfigs', 'kumaSdConfigs', 'ociSdConfigs',
      'nerveSdConfigs', 'serversetSdConfigs', 'dockerSdConfigs', 'dockerSwarmSdConfigs',
    ] as const;
    const job = {
      ...base.scrapeConfigs[0]!,
      ...Object.fromEntries(providerFields.map((name) => [name, [{ refreshIntervalMs: 10_000 }]])),
    };
    harness.calls.blockReads = 1;
    const config = { ...base, scrapeConfigs: [job] } as unknown as PrometheusConfig;

    await expect(checkServiceDiscovery(config, 'aborted-provider-reads', process.cwd(), 50)).resolves.toEqual([]);
    expect(harness.calls.reads).toBe(providerFields.length);

    harness.calls.blockReads = 0;
    harness.calls.failNonErrorReads = 1;
    const failingJob = { ...base.scrapeConfigs[0]!, ec2SdConfigs: [{ refreshIntervalMs: 10_000 }] };
    const failingConfig = { ...base, scrapeConfigs: [failingJob] } as unknown as PrometheusConfig;
    await expect(checkServiceDiscovery(failingConfig, 'aborted-provider-reads', process.cwd(), 1_000))
      .rejects.toThrow('ec2_sd_configs[0]: mock non-Error failure');

    harness.calls.blockReads = 1;
    harness.calls.failAfterAbortReads = 1;
    await expect(checkServiceDiscovery(failingConfig, 'aborted-provider-reads', process.cwd(), 1)).resolves.toEqual([]);
  });

  test('does not publish file, DNS, or HTTP groups returned after the observation deadline', async () => {
    const base = parsePrometheusConfig({ scrape_configs: [{ job_name: 'expired-groups' }] });
    const job = {
      ...base.scrapeConfigs[0]!,
      fileSdConfigs: [{ files: ['targets.json'], refreshIntervalMs: 10_000 }],
      dnsSdConfigs: [{ names: ['service.example'], type: 'A', port: 9100, refreshIntervalMs: 10_000 }],
      httpSdConfigs: [{ url: 'http://discovery.example/targets', refreshIntervalMs: 10_000 }],
      kubernetesSdConfigs: [{ refreshIntervalMs: 10_000 }],
    };
    const config = { ...base, scrapeConfigs: [job] } as unknown as PrometheusConfig;
    harness.calls.skipRunUpdate = 1;

    await expect(checkServiceDiscovery(config, 'expired-groups', process.cwd(), 1)).resolves.toEqual([]);
  });
});
