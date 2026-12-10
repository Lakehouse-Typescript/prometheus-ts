import type { PrometheusConfig } from '../config/index.js';
import { registerAwsDiscoverySources } from './check-aws-sources.js';
import { registerCloudDiscoverySourcesOne } from './check-cloud-sources-one.js';
import { registerCloudDiscoverySourcesTwo } from './check-cloud-sources-two.js';
import { registerStaticDiscoverySources } from './check-static-sources.js';
import type { DiscoveryGroupAppender, DiscoveryTaskRegistrar } from './check-source-helpers.js';

type DiscoveryJob = PrometheusConfig['scrapeConfigs'][number];

export function registerDiscoverySources(
  job: DiscoveryJob,
  jobName: string,
  baseDirectory: string,
  signal: AbortSignal,
  append: DiscoveryGroupAppender,
  register: DiscoveryTaskRegistrar,
): void {
  registerStaticDiscoverySources(job, jobName, baseDirectory, signal, append, register);
  registerAwsDiscoverySources(job, jobName, baseDirectory, signal, append, register);
  registerCloudDiscoverySourcesOne(job, jobName, baseDirectory, signal, append, register);
  registerCloudDiscoverySourcesTwo(job, jobName, baseDirectory, signal, append, register);
}
