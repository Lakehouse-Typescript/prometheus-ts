import { createSample } from '../model/index.js';
import type { ScrapeConfig } from '../config/index.js';
import { log } from '../util/logger.js';
import { HttpClient } from '../util/http-client.js';
import type { Target } from './targets.js';
import { ScrapeManagerValidation } from './manager-validation.js';

export abstract class ScrapeManagerTargetOps extends ScrapeManagerValidation {
  protected async removeTarget(id: string): Promise<void> {
    const worker = this.targetWorkers.get(id);
    if (worker) {
      worker.controller.abort();
      await worker.promise;
    }
    const previous = this.previousSamples.get(id);
    const explicitTimestampSeries = this.explicitTimestampSeriesByTarget.get(id) ?? new Set<string>();
    const target = this.targets.get(id);
    if (previous && previous.size > 0) {
      let newest = Number.MIN_SAFE_INTEGER;
      for (const sample of previous.values()) {newest = Math.max(newest, sample.timestamp);}
      const timestamp = Math.max(Date.now(), newest + 1);
      const stale = [...previous].flatMap(([fingerprint, sample]) => {
        if (target?.job.honorTimestamps && !target.job.trackTimestampsStaleness
          && explicitTimestampSeries.has(fingerprint)) {return [];}
        return [createSample({
          labels: sample.labels,
          timestamp,
          value: Number.NaN,
          stale: true,
        })];
      });
      if (stale.length > 0) {await this.storage.append(stale);}
    }
    this.previousSamples.delete(id);
    this.startTimestampSynthesisByTarget.delete(id);
    this.explicitTimestampSeriesByTarget.delete(id);
    this.metadataByTarget.delete(id);
    this.targetWorkers.delete(id);
    this.targets.delete(id);
    this.status.delete(id);
  }

  protected startTarget(target: Target, parentSignal: AbortSignal): void {
    if (this.targetWorkers.has(target.id) || parentSignal.aborted) {return;}
    const controller = new AbortController();
    const abortFromParent = (): void => controller.abort(parentSignal.reason);
    parentSignal.addEventListener('abort', abortFromParent, { once: true });
    const promise = this.runTarget(target, controller.signal)
      .catch((error: unknown) => {
        log('warn', `scrape loop failed for ${target.address}: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        parentSignal.removeEventListener('abort', abortFromParent);
        if (this.targetWorkers.get(target.id)?.promise === promise) {this.targetWorkers.delete(target.id);}
      });
    this.targetWorkers.set(target.id, { controller, promise });
  }

  protected scrapeHttpClient(job: ScrapeConfig, socketPath?: string): HttpClient {
    const key = JSON.stringify([job.jobName, socketPath ?? null]);
    let client = this.scrapeHttpClients.get(key);
    if (!client) {
      client = new HttpClient(job.httpConfig, this.baseDirectoryForJob(job), socketPath === undefined ? {} : { socketPath });
      this.scrapeHttpClients.set(key, client);
    }
    return client;
  }

  protected async retainScrapeHttpClients(): Promise<void> {
    const used = new Set([...this.targets.values()].map(({ job, socketPath }) => (
      JSON.stringify([job.jobName, socketPath ?? null])
    )));
    const closing: HttpClient[] = [];
    for (const [key, client] of this.scrapeHttpClients) {
      if (used.has(key)) {continue;}
      this.scrapeHttpClients.delete(key);
      closing.push(client);
    }
    await Promise.allSettled(closing.map((client) => client.close()));
  }

}
