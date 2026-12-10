import type { DiscoveredGroup } from '../scrape/targets.js';
import type { FileTargetGroup } from './file.js';
import { discoveredGroups } from './check-source-groups-utils.js';

export type DiscoveryTaskRegistrar = (context: string, task: Promise<void>) => void;
export type DiscoveryGroupAppender = (key: string, groups: readonly DiscoveredGroup[]) => void;

export type DiscoveryReader = Readonly<{
  read: (signal: AbortSignal) => Promise<readonly DiscoveredGroup[]>;
  close?: () => Promise<void> | void;
}>;

export type DiscoveryStream = Readonly<{
  run: (signal: AbortSignal, onGroups: (groups: readonly FileTargetGroup[]) => void) => Promise<void>;
  close: () => Promise<void> | void;
}>;

export function waitForRefresh(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, milliseconds);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function createDiscoveryReader(
  discovery: Readonly<{
    read: (signal: AbortSignal) => Promise<readonly FileTargetGroup[]>;
    close?: () => Promise<void> | void;
  }>,
  jobName: string,
): DiscoveryReader {
  return {
    read: async (signal) => discoveredGroups(jobName, await discovery.read(signal)),
    ...(discovery.close === undefined ? {} : { close: () => discovery.close?.() }),
  };
}

export function registerPollingSources<T extends Readonly<{ refreshIntervalMs: number }>>(
  configs: readonly T[],
  sourceName: string,
  keyPrefix: string,
  jobName: string,
  signal: AbortSignal,
  append: DiscoveryGroupAppender,
  register: DiscoveryTaskRegistrar,
  create: (config: T, signal: AbortSignal) => Promise<DiscoveryReader> | DiscoveryReader,
): void {
  for (const [index, config] of configs.entries()) {
    register(`${sourceName}[${index}]`, (async () => {
      const discovery = await create(config, signal);
      try {
        while (!signal.aborted) {
          const groups = await discovery.read(signal);
          if (signal.aborted) {return;}
          append(`${keyPrefix}:${index}`, groups);
          await waitForRefresh(config.refreshIntervalMs, signal);
        }
      } finally {
        await discovery.close?.();
      }
    })());
  }
}

export function registerSingleReadSources<T>(
  configs: readonly T[],
  sourceName: string,
  keyPrefix: string,
  signal: AbortSignal,
  append: DiscoveryGroupAppender,
  register: DiscoveryTaskRegistrar,
  create: (config: T, signal: AbortSignal) => Promise<DiscoveryReader> | DiscoveryReader,
): void {
  for (const [index, config] of configs.entries()) {
    register(`${sourceName}[${index}]`, (async () => {
      const discovery = await create(config, signal);
      try {
        const groups = await discovery.read(signal);
        if (signal.aborted) {return;}
        append(`${keyPrefix}:${index}`, groups);
      } finally {
        await discovery.close?.();
      }
    })());
  }
}

export function registerStreamingSources<T>(
  configs: readonly T[],
  sourceName: string,
  keyPrefix: string,
  jobName: string,
  signal: AbortSignal,
  append: DiscoveryGroupAppender,
  register: DiscoveryTaskRegistrar,
  create: (config: T) => Promise<DiscoveryStream> | DiscoveryStream,
): void {
  for (const [index, config] of configs.entries()) {
    register(`${sourceName}[${index}]`, (async () => {
      const discovery = await create(config);
      try {
        await discovery.run(signal, (groups) => append(`${keyPrefix}:${index}`, discoveredGroups(jobName, groups)));
      } finally {
        await discovery.close();
      }
    })());
  }
}
