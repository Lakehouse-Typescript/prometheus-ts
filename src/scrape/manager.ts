import { ScrapeManagerTargetRunner } from './manager-target-runner.js';

export class ScrapeManager extends ScrapeManagerTargetRunner {}

export type {
  ScrapeManagerMetrics,
  ScrapeManagerOptions,
  TargetMetricMetadataSet,
  TargetStatus,
} from './manager-types.js';
