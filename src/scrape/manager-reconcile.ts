import { AsyncLocalStorage } from 'node:async_hooks';
import { createTargetLists } from './targets.js';
import { sameLabels } from './manager-utils.js';
import { ScrapeManagerDiscoveryFile } from './manager-discovery-file.js';

export abstract class ScrapeManagerReconcileTargets extends ScrapeManagerDiscoveryFile {
  protected readonly discoveredGroupsCallbackContext = new AsyncLocalStorage<{
    active: boolean;
  }>();

  protected override async reconcileTargets(): Promise<void> {
    const discoveredGroups = [
      ...this.discoveredFileGroups(),
      ...this.discoveredProviderGroups(),
    ];
    if (this.onDiscoveredGroups) {
      const callbackContext = { active: true };
      const groups = Object.freeze(discoveredGroups);
      try {
        await this.discoveredGroupsCallbackContext.run(callbackContext, () =>
          this.onDiscoveredGroups?.(groups),
        );
      } finally {
        callbackContext.active = false;
      }
    }
    if (this.discoveryOnly) {return;}
    const targetLists = createTargetLists(this.config, discoveredGroups);
    this.retainDroppedTargets(targetLists.droppedTargets);
    const desired = new Map(targetLists.activeTargets.map((target) => [target.id, target]));
    const targetsByJob = new Map<string, number>();
    for (const target of desired.values()) {
      targetsByJob.set(target.job.jobName, (targetsByJob.get(target.job.jobName) ?? 0) + 1);
    }
    this.targetLimitErrors.clear();
    for (const job of this.config.scrapeConfigs) {
      const targets = targetsByJob.get(job.jobName) ?? 0;
      if (job.targetLimit > 0 && targets > job.targetLimit) {
        this.targetLimitErrors.set(
          job.jobName,
          'target_limit exceeded (number of targets: ' + targets + ', limit: ' + job.targetLimit + ')',
        );
        this.exceededTargetLimitTotal += 1;
      }
    }
    for (const id of this.targets.keys()) {
      if (!desired.has(id)) {await this.removeTarget(id);}
    }
    for (const [id, target] of desired) {
      if (!this.targets.has(id)) {this.addTarget(target);}
      else {
        this.targets.set(id, target);
        const currentStatus = this.status.get(id);
        if (currentStatus && !sameLabels(currentStatus.discoveredLabels, target.discoveredLabels)) {
          this.status.set(id, { ...currentStatus, discoveredLabels: target.discoveredLabels });
        }
        if (this.controller && !this.controller.signal.aborted && !this.targetWorkers.has(id)) {
          this.startTarget(target, this.controller.signal);
        }
      }
    }
    await this.retainScrapeHttpClients();
  }

}
