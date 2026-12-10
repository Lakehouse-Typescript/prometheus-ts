import type { DiscoveredGroup } from '../scrape/targets.js';
import type { FileTargetGroup } from './file.js';

export function discoveredGroups(jobName: string, groups: readonly FileTargetGroup[], filePath?: string): readonly DiscoveredGroup[] {
  return Object.freeze(groups.map((group) => Object.freeze({
    jobName,
    ...(filePath === undefined ? {} : { filePath }),
    group,
  })));
}
