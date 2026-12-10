import type { PrometheusConfig } from '../config/index.js';
import type { TargetRelabelInspection } from '../scrape/targets.js';
import { inspectTargetRelabeling } from '../scrape/targets.js';
import { DiscoveryGroupCollector, orderedDiscoveredGroups } from './check-source-groups.js';
import { registerDiscoverySources } from './check-source-registration.js';

const maximumTimerDelayMs = 2_147_483_647;

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function findScrapeJob(config: PrometheusConfig, jobName: string): PrometheusConfig['scrapeConfigs'][number] {
  const job = config.scrapeConfigs.find((candidate) => candidate.jobName === jobName);
  if (job) {return job;}
  const jobs = config.scrapeConfigs.map(({ jobName: name }) => name);
  throw new TypeError(`Scrape job ${JSON.stringify(jobName)} does not exist. Available jobs: ${jobs.join(', ') || '(none)'}`);
}

function validateTimeout(timeoutMs: number): void {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('Discovery timeout must be a non-negative safe integer in milliseconds');
  }
}

function createDeadline(timeoutMs: number): number {
  const deadline = Date.now() + timeoutMs;
  if (!Number.isSafeInteger(deadline)) {throw new RangeError('Discovery timeout exceeds the safe timer range');}
  return deadline;
}

function discoveryError(jobName: string, errors: readonly Error[]): Error {
  return new Error(
    `Service discovery failed for job ${JSON.stringify(jobName)}: ${errors.map(({ message }) => message).join('; ')}`,
    { cause: errors[0] },
  );
}

export async function checkServiceDiscovery(
  config: PrometheusConfig,
  jobName: string,
  baseDirectory: string,
  timeoutMs: number,
): Promise<readonly TargetRelabelInspection[]> {
  validateTimeout(timeoutMs);
  const job = findScrapeJob(config, jobName);
  const deadline = createDeadline(timeoutMs);
  const controller = new AbortController();
  const { signal } = controller;
  const collector = new DiscoveryGroupCollector();
  const errors: Error[] = [];
  const tasks: Promise<void>[] = [];
  const register = (context: string, task: Promise<void>): void => {
    tasks.push(task.catch((error: unknown) => {
      if (!signal.aborted) {errors.push(new Error(`${context}: ${asError(error).message}`, { cause: error }));}
    }));
  };
  registerDiscoverySources(job, jobName, baseDirectory, signal, (key, groups) => collector.append(key, groups), register);

  let timer: NodeJS.Timeout | undefined;
  const timeoutReached = new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const armTimer = (): void => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      controller.abort(new Error('Service discovery observation window ended'));
      return;
    }
    timer = setTimeout(armTimer, Math.min(remaining, maximumTimerDelayMs));
  };
  armTimer();
  try {
    await timeoutReached;
    await Promise.all(tasks);
  } finally {
    if (timer) {clearTimeout(timer);}
    await Promise.all(tasks);
  }

  if (errors.length > 0) {throw discoveryError(jobName, errors);}
  return inspectTargetRelabeling(config, jobName, orderedDiscoveredGroups(job, collector));
}
