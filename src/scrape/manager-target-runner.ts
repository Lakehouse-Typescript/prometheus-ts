import {
  createSample,
  getLabel,
  labelsFingerprint,
  NativeHistogramBucketLimitError,
  type Exemplar,
  type FloatSample,
  type MetricMetadata,
  type Sample,
} from '../model/index.js';
import type { StartTimestampSynthesisState } from './start-timestamp-synthesis.js';
import { targetUrl as scrapeUrl, type Target } from './targets.js';
import {
  delay,
  labelsFromStorageError,
  metricSample,
  scrapeStartupDelay,
  scrapeProcessingCheckpoint,
  ScrapeBodySizeLimitError,
} from './manager-utils.js';
import { ScrapeManagerTargetTransform } from './manager-target-transform.js';

type TargetScrapeCycle = {
  samples: Sample[];
  synthesisStateAfterScrape:
    Map<string, StartTimestampSynthesisState> | undefined;
  exemplars: Exemplar[];
  metricMetadata: readonly MetricMetadata[];
  explicitTimestampSeries: Set<string>;
  samplesScraped: number;
  samplesPostMetricRelabeling: number;
  scrapeBodySizeBytes: number;
  errorText: string | undefined;
};

export class ScrapeManagerTargetRunner extends ScrapeManagerTargetTransform {
  protected override async runTarget(
    target: Target,
    signal: AbortSignal,
  ): Promise<void> {
    await delay(scrapeStartupDelay(target), signal);
    while (!signal.aborted) {
      const start = Date.now();
      const cycle = await this.scrapeTarget(target, signal);
      if (signal.aborted) {
        if (cycle.errorText !== undefined) {
          this.updateTargetStatus(
            target,
            cycle,
            start,
            Date.now(),
            false,
            cycle.errorText,
          );
        }
        return;
      }
      const end = Date.now();
      const succeeded = cycle.errorText === undefined;
      const errorText = await this.recordScrapeCycle(
        target,
        cycle,
        start,
        end,
        succeeded,
        signal,
      );
      if (signal.aborted) {
        return;
      }
      if (errorText !== undefined) {
        this.scrapeFailureLog.log(this.scrapeFailureLogPath(target.job), {
          time: new Date(end).toISOString(),
          level: 'ERROR',
          msg: 'Scrape failed',
          job_name: target.job.jobName,
          target: target.address,
          err: errorText,
        });
      }
      this.updateTargetStatus(target, cycle, start, end, succeeded, errorText);
      const remaining = target.job.scrapeIntervalMs - (Date.now() - start);
      await delay(Math.max(0, remaining), signal);
    }
  }

  private async scrapeTarget(
    target: Target,
    signal: AbortSignal,
  ): Promise<TargetScrapeCycle> {
    const cycle: TargetScrapeCycle = {
      samples: [],
      synthesisStateAfterScrape: undefined,
      exemplars: [],
      metricMetadata: [],
      explicitTimestampSeries: new Set(),
      samplesScraped: 0,
      samplesPostMetricRelabeling: 0,
      scrapeBodySizeBytes: 0,
      errorText: undefined,
    };
    try {
      const targetLimitError = this.targetLimitErrors.get(target.job.jobName);
      if (targetLimitError !== undefined) {
        throw new Error(targetLimitError);
      }
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(new Error('Scrape timed out')),
        target.job.scrapeTimeoutMs,
      );
      const onStop = (): void => controller.abort(signal.reason);
      signal.addEventListener('abort', onStop, { once: true });
      try {
        const response = await this.readTargetResponse(target, controller);
        const transformed = await this.transformParsedScrape(
          target,
          response.parsed,
          response.scrapeResult,
          controller.signal,
        );
        cycle.samples = transformed.samples;
        cycle.synthesisStateAfterScrape = transformed.synthesisStateAfterScrape;
        cycle.exemplars = transformed.exemplars;
        cycle.metricMetadata = transformed.metricMetadata;
        cycle.explicitTimestampSeries = transformed.explicitTimestampSeries;
        cycle.samplesScraped = response.scrapeResult.samples.length;
        cycle.samplesPostMetricRelabeling = transformed.sampleCount;
        cycle.scrapeBodySizeBytes = response.bodySizeBytes;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', onStop);
      }
    } catch (error) {
      if (error instanceof ScrapeBodySizeLimitError) {
        cycle.scrapeBodySizeBytes = -1;
      }
      if (error instanceof NativeHistogramBucketLimitError) {
        this.exceededNativeHistogramBucketLimitTotal += 1;
      }
      cycle.errorText = error instanceof Error ? error.message : String(error);
    }
    return cycle;
  }

  private async recordScrapeCycle(
    target: Target,
    cycle: TargetScrapeCycle,
    start: number,
    end: number,
    succeeded: boolean,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const previous =
      this.previousSamples.get(target.id) ?? new Map<string, Sample>();
    const seriesAdded = await this.countSeriesAdded(
      cycle.samples,
      previous,
      succeeded,
    );
    if (signal.aborted) {
      return undefined;
    }
    const generated = this.generatedScrapeSamples(
      target,
      cycle,
      start,
      end,
      seriesAdded,
    );
    const current = await this.currentScrapeSamples(cycle.samples, generated);
    if (signal.aborted) {
      return undefined;
    }
    const stale = await this.staleScrapeSamples(target, current, previous, end);
    if (signal.aborted) {
      return undefined;
    }
    try {
      await this.appendScrapeSamples(cycle, stale, generated);
      this.previousSamples.set(target.id, current);
      if (
        succeeded &&
        this.synthesizeStartTimestamps &&
        cycle.synthesisStateAfterScrape
      ) {
        this.startTimestampSynthesisByTarget.set(
          target.id,
          cycle.synthesisStateAfterScrape,
        );
      }
      this.explicitTimestampSeriesByTarget.set(
        target.id,
        cycle.explicitTimestampSeries,
      );
      this.metadataByTarget.set(target.id, cycle.metricMetadata);
      return cycle.errorText;
    } catch (error) {
      this.clearFailedSynthesisState(target.id, error);
      return (
        'Storage append failed: ' +
        `${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async countSeriesAdded(
    samples: readonly Sample[],
    previous: ReadonlyMap<string, Sample>,
    succeeded: boolean,
  ): Promise<number> {
    if (!succeeded) {
      return 0;
    }
    const series = new Set<string>();
    for (let index = 0; index < samples.length; index += 1) {
      if ((index + 1) % 1_024 === 0) {
        await scrapeProcessingCheckpoint();
      }
      series.add(labelsFingerprint(samples[index]!.labels));
    }
    let added = 0;
    for (const fingerprint of series) {
      if (!previous.has(fingerprint)) {
        added += 1;
      }
    }
    return added;
  }

  private generatedScrapeSamples(
    target: Target,
    cycle: TargetScrapeCycle,
    start: number,
    end: number,
    seriesAdded: number,
  ): FloatSample[] {
    const labels = target.labels;
    return [
      metricSample('up', labels, end, cycle.errorText === undefined ? 1 : 0),
      metricSample(
        'scrape_duration_seconds',
        labels,
        end,
        (end - start) / 1_000,
      ),
      metricSample('scrape_samples_scraped', labels, end, cycle.samplesScraped),
      metricSample(
        'scrape_samples_post_metric_relabeling',
        labels,
        end,
        cycle.samplesPostMetricRelabeling,
      ),
      metricSample('scrape_series_added', labels, end, seriesAdded),
      ...(target.job.extraScrapeMetrics
        ? [
            metricSample(
              'scrape_timeout_seconds',
              labels,
              end,
              target.job.scrapeTimeoutMs / 1_000,
            ),
            metricSample(
              'scrape_sample_limit',
              labels,
              end,
              target.job.sampleLimit,
            ),
            metricSample(
              'scrape_body_size_bytes',
              labels,
              end,
              cycle.scrapeBodySizeBytes,
            ),
          ]
        : []),
    ];
  }

  private async currentScrapeSamples(
    samples: readonly Sample[],
    generated: readonly Sample[],
  ): Promise<Map<string, Sample>> {
    const current = new Map<string, Sample>();
    for (let index = 0; index < samples.length; index += 1) {
      if ((index + 1) % 1_024 === 0) {
        await scrapeProcessingCheckpoint();
      }
      const sample = samples[index]!;
      current.set(labelsFingerprint(sample.labels), sample);
    }
    for (const sample of generated) {
      current.set(labelsFingerprint(sample.labels), sample);
    }
    return current;
  }

  private async staleScrapeSamples(
    target: Target,
    current: ReadonlyMap<string, Sample>,
    previous: ReadonlyMap<string, Sample>,
    end: number,
  ): Promise<Sample[]> {
    const explicitTimestampSeries =
      this.explicitTimestampSeriesByTarget.get(target.id) ?? new Set<string>();
    const stale: Sample[] = [];
    let index = 0;
    for (const [key, sample] of previous) {
      index += 1;
      if (index % 1_024 === 0) {
        await scrapeProcessingCheckpoint();
      }
      if (
        current.has(key) ||
        (target.job.honorTimestamps &&
          !target.job.trackTimestampsStaleness &&
          explicitTimestampSeries.has(key))
      ) {
        continue;
      }
      stale.push(
        createSample({
          labels: sample.labels,
          timestamp: end,
          value: Number.NaN,
          stale: true,
        }),
      );
    }
    return stale;
  }

  private async appendScrapeSamples(
    cycle: TargetScrapeCycle,
    stale: readonly Sample[],
    generated: readonly Sample[],
  ): Promise<void> {
    const batch: Sample[] = [];
    for (let index = 0; index < cycle.samples.length; index += 1) {
      if ((index + 1) % 1_024 === 0) {
        await scrapeProcessingCheckpoint();
      }
      batch.push(cycle.samples[index]!);
    }
    for (let index = 0; index < stale.length; index += 1) {
      if ((index + 1) % 1_024 === 0) {
        await scrapeProcessingCheckpoint();
      }
      batch.push(stale[index]!);
    }
    batch.push(...generated);
    if (this.storage.appendWithData) {
      await this.storage.appendWithData(
        batch,
        cycle.exemplars,
        cycle.metricMetadata,
        'scrape',
      );
    } else if (cycle.exemplars.length > 0) {
      if (!this.storage.appendWithExemplars) {
        throw new TypeError('Storage cannot persist scraped exemplars');
      }
      await this.storage.appendWithExemplars(batch, cycle.exemplars);
      if (this.storage.appendWithMetadata) {
        await this.storage.appendWithMetadata([], cycle.metricMetadata);
      }
    } else if (this.storage.appendWithMetadata) {
      await this.storage.appendWithMetadata(batch, cycle.metricMetadata);
    } else {
      await this.storage.append(batch);
    }
  }

  private clearFailedSynthesisState(targetId: string, error: unknown): void {
    const failedLabels = labelsFromStorageError(error);
    if (!this.synthesizeStartTimestamps || !failedLabels) {
      return;
    }
    const synthesisState = new Map(
      this.startTimestampSynthesisByTarget.get(targetId) ?? [],
    );
    synthesisState.delete(labelsFingerprint(failedLabels));
    this.startTimestampSynthesisByTarget.set(targetId, synthesisState);
  }

  private updateTargetStatus(
    target: Target,
    cycle: TargetScrapeCycle,
    start: number,
    end: number,
    succeeded: boolean,
    errorText: string | undefined,
  ): void {
    this.status.set(target.id, {
      job: target.job.jobName,
      instance: getLabel(target.labels, 'instance') ?? target.address,
      discoveredLabels: target.discoveredLabels,
      labels: target.labels,
      scrapeUrl: scrapeUrl(target).toString(),
      scrapeTimeoutMs: target.job.scrapeTimeoutMs,
      health: succeeded && errorText === undefined ? 'up' : 'down',
      lastScrape: end,
      lastScrapeDurationSeconds: (end - start) / 1_000,
      lastError: errorText,
      scrapeIntervalMs: target.job.scrapeIntervalMs,
    });
  }
}
