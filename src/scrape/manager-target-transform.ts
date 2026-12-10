import { convertClassicHistogramsToNHCBAsync } from '../exposition/classic-histograms-to-nhcb.js';
import { parsePrometheusProtoAsync } from '../exposition/prometheus-protobuf.js';
import { parsePrometheusTextWithMetadataAsync } from '../exposition/prometheus-text.js';
import { parseOpenMetrics2Async } from '../exposition/openmetrics2.js';
import { createScrapeAcceptHeader, resolveScrapeMetricNameEscapingScheme, resolveScrapeProtocol } from '../exposition/scrape-protocol.js';
import {
  createExemplar,
  createStoredSample,
  getLabel,
  labelsFingerprint,
  validateLabelNames,
  MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA,
  type Exemplar,
  type Label,
  type MetricMetadata,
  type Sample,
} from '../model/index.js';
import { addMetricTypeAndUnitLabels } from '../model/metadata.js';
import { applyMetricRelabelConfigs, applyRelabelConfigs, findMetricMetadataForSample } from '../relabeling/index.js';
import { enforceScrapeLimits, mergeLabels, readScrapeResponse, scrapeProcessingCheckpoint } from './manager-utils.js';
import { synthesizeStartTimestamp, type StartTimestampSynthesisState } from './start-timestamp-synthesis.js';
import { PROMETHEUS_TS_VERSION } from '../version.js';
import { targetUrl as scrapeUrl, type Target } from './targets.js';
import { ScrapeManagerLifecycle } from './manager-lifecycle.js';

type ParsedScrape = Awaited<ReturnType<typeof parsePrometheusProtoAsync>>
  | Awaited<ReturnType<typeof parseOpenMetrics2Async>>
  | Awaited<ReturnType<typeof parsePrometheusTextWithMetadataAsync>>;

type ConvertedScrape = Awaited<ReturnType<typeof convertClassicHistogramsToNHCBAsync>>;

type TargetScrapeResponse = Readonly<{
  parsed: ParsedScrape;
  scrapeResult: ConvertedScrape;
  bodySizeBytes: number;
}>;

type TransformedSamples = Readonly<{
  labelsByOriginalSeries: Map<string, readonly Label[]>;
  sourceSampleByTransformedSeries: Map<string, Sample>;
  sourceMetadataByTransformedSeries: Map<string, MetricMetadata>;
  transformedMetadata: Map<string, MetricMetadata>;
  parsedExplicitTimestampSeries: Set<string>;
  transformedExplicitTimestampSeries: Set<string>;
  samples: Sample[];
}>;

type SampleTransformContext = {
  target: Target;
  parsed: ParsedScrape;
  labelsByOriginalSeries: Map<string, readonly Label[]>;
  sourceSampleByTransformedSeries: Map<string, Sample>;
  sourceMetadataByTransformedSeries: Map<string, MetricMetadata>;
  transformedMetadata: Map<string, MetricMetadata>;
  parsedExplicitTimestampSeries: Set<string>;
  transformedExplicitTimestampSeries: Set<string>;
};

export abstract class ScrapeManagerTargetTransform extends ScrapeManagerLifecycle {
  protected async readTargetResponse(target: Target, controller: AbortController): Promise<TargetScrapeResponse> {
    let acceptEncoding = 'identity';
    if (target.job.enableCompression) {acceptEncoding = this.enableZstdScrape ? 'zstd,gzip' : 'gzip';}
    const response = await this.scrapeHttpClient(target.job, target.socketPath).requestRaw(scrapeUrl(target), {
      headers: {
        accept: createScrapeAcceptHeader(target.job.scrapeProtocols, target.job.metricNameEscapingScheme),
        'accept-encoding': acceptEncoding,
        'user-agent': `prometheus-ts/${PROMETHEUS_TS_VERSION}`,
        'x-prometheus-scrape-timeout-seconds': String(target.job.scrapeTimeoutMs / 1_000),
      },
      signal: controller.signal,
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.body.destroy();
      throw new Error(`Scrape returned HTTP ${response.statusCode}`);
    }
    const contentType = response.headers.get('content-type');
    let protocol: ReturnType<typeof resolveScrapeProtocol>;
    let body: Uint8Array;
    try {
      protocol = resolveScrapeProtocol(contentType, target.job.fallbackScrapeProtocol, this.enableOpenMetrics2);
      body = await readScrapeResponse(response, target.job.bodySizeLimitBytes, this.enableZstdScrape);
    } catch (error) {
      response.body.destroy();
      throw error;
    }
    const parsed = await this.parseScrapeBody(target, protocol, contentType, body, controller.signal);
    const scrapeResult = target.job.convertClassicHistogramsToNHCB
      ? await convertClassicHistogramsToNHCBAsync(parsed, {
        keepClassicHistograms: target.job.alwaysScrapeClassicHistograms,
        bucketLimit: target.job.nativeHistogramBucketLimit,
        minBucketFactor: target.job.nativeHistogramMinBucketFactor,
      }, controller.signal)
      : parsed;
    return { parsed, scrapeResult, bodySizeBytes: body.byteLength };
  }

  protected async parseScrapeBody(
    target: Target,
    protocol: ReturnType<typeof resolveScrapeProtocol>,
    contentType: string | null,
    body: Uint8Array,
    signal: AbortSignal,
  ): Promise<ParsedScrape> {
    const timestamp = Date.now();
    if (protocol === 'PrometheusProto') {
      return parsePrometheusProtoAsync(body, {
        timestamp,
        metricNameValidationScheme: target.job.metricNameValidationScheme,
        honorTimestamps: target.job.honorTimestamps,
        scrapeNativeHistograms: target.job.scrapeNativeHistograms,
        alwaysScrapeClassicHistograms: target.job.alwaysScrapeClassicHistograms,
        parseStartTimestamps: this.parseStartTimestamps,
        nativeHistogramBucketLimit: target.job.nativeHistogramBucketLimit,
        nativeHistogramMinBucketFactor: target.job.nativeHistogramMinBucketFactor,
        maxNativeHistogramSchema: MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA,
      }, signal);
    }
    if (protocol === 'OpenMetricsText2.0.0' || protocol === 'OpenMetricsText2.0.0-rc') {
      return parseOpenMetrics2Async(body, {
        timestamp,
        metricNameValidationScheme: target.job.metricNameValidationScheme,
        honorTimestamps: target.job.honorTimestamps,
        parseStartTimestamps: this.parseStartTimestamps,
        scrapeNativeHistograms: target.job.scrapeNativeHistograms,
        alwaysScrapeClassicHistograms: target.job.alwaysScrapeClassicHistograms,
        nativeHistogramBucketLimit: target.job.nativeHistogramBucketLimit,
        nativeHistogramMinBucketFactor: target.job.nativeHistogramMinBucketFactor,
      }, signal);
    }
    return parsePrometheusTextWithMetadataAsync(body, {
      timestamp,
      metricNameValidationScheme: target.job.metricNameValidationScheme,
      honorTimestamps: target.job.honorTimestamps,
      timestampUnit: protocol.startsWith('OpenMetricsText') ? 'seconds' : 'milliseconds',
      requireEndMarker: protocol.startsWith('OpenMetricsText'),
      parseStartTimestamps: this.parseStartTimestamps && protocol === 'OpenMetricsText1.0.0',
      metricNameEscapingScheme: protocol.endsWith('1.0.0')
        ? resolveScrapeMetricNameEscapingScheme(contentType, target.job.metricNameEscapingScheme)
        : 'allow-utf-8',
    }, signal);
  }

  protected async transformParsedScrape(
    target: Target,
    parsed: ParsedScrape,
    scrapeResult: ConvertedScrape,
    signal: AbortSignal,
  ): Promise<Readonly<{
    samples: Sample[];
    synthesisStateAfterScrape: Map<string, StartTimestampSynthesisState> | undefined;
    exemplars: Exemplar[];
    metricMetadata: readonly MetricMetadata[];
    explicitTimestampSeries: Set<string>;
    sampleCount: number;
  }>> {
    const transformed = await this.transformSamples(target, parsed, scrapeResult, signal);
    await enforceScrapeLimits(transformed.samples, target.job, signal);
    const synthesis = await this.synthesizeScrapeSamples(target, parsed, transformed, signal);
    const transformedExemplars = await this.transformScrapeExemplars(transformed.labelsByOriginalSeries, scrapeResult.exemplars, signal);
    const exemplars = await this.selectIngestedExemplars(synthesis.samples, transformedExemplars, signal);
    const metricMetadata = await this.scrapeMetricMetadata(parsed, transformed.transformedMetadata, signal);
    return {
      samples: synthesis.samples,
      synthesisStateAfterScrape: synthesis.state,
      exemplars,
      metricMetadata,
      explicitTimestampSeries: transformed.transformedExplicitTimestampSeries,
      sampleCount: scrapeResult.samples.length,
    };
  }

  protected async transformSamples(
    target: Target,
    parsed: ParsedScrape,
    scrapeResult: ConvertedScrape,
    signal: AbortSignal,
  ): Promise<TransformedSamples> {
    const labelsByOriginalSeries = new Map<string, readonly Label[]>();
    const sourceSampleByTransformedSeries = new Map<string, Sample>();
    const sourceMetadataByTransformedSeries = new Map<string, MetricMetadata>();
    const transformedMetadata = new Map<string, MetricMetadata>();
    const parsedExplicitTimestampSeries = new Set<string>();
    for (let index = 0; index < scrapeResult.explicitTimestampSeries.length; index += 1) {
      if ((index + 1) % 1_024 === 0 || signal.aborted) {await scrapeProcessingCheckpoint(signal);}
      parsedExplicitTimestampSeries.add(scrapeResult.explicitTimestampSeries[index]!);
    }
    const context: SampleTransformContext = {
      target,
      parsed,
      labelsByOriginalSeries,
      sourceSampleByTransformedSeries,
      sourceMetadataByTransformedSeries,
      transformedMetadata,
      parsedExplicitTimestampSeries,
      transformedExplicitTimestampSeries: new Set(),
    };
    const samples: Sample[] = [];
    for (let index = 0; index < scrapeResult.samples.length; index += 1) {
      if ((index + 1) % 1_024 === 0 || signal.aborted) {await scrapeProcessingCheckpoint(signal);}
      const transformed = this.transformSample(context, scrapeResult.samples[index]!);
      if (transformed) {samples.push(transformed);}
    }
    return {
      labelsByOriginalSeries,
      sourceSampleByTransformedSeries,
      sourceMetadataByTransformedSeries,
      transformedMetadata,
      parsedExplicitTimestampSeries,
      transformedExplicitTimestampSeries: context.transformedExplicitTimestampSeries,
      samples,
    };
  }

  protected transformSample(context: SampleTransformContext, sample: Sample): Sample | undefined {
    const { target, parsed } = context;
    const originalFingerprint = labelsFingerprint(sample.labels);
    const sourceMetadata = this.enableMetadataRelabeling || this.enableTypeAndUnitLabels
      ? findMetricMetadataForSample(getLabel(sample.labels, '__name__') ?? '', parsed.metadata)
      : undefined;
    const sourceLabels = this.enableTypeAndUnitLabels
      ? addMetricTypeAndUnitLabels(sample.labels, sourceMetadata)
      : sample.labels;
    const merged = createStoredSample({
      ...sample,
      labels: mergeLabels(sourceLabels, target.labels, target.job.honorLabels),
    });
    const metricRelabeling = this.enableMetadataRelabeling
      ? applyMetricRelabelConfigs(merged.labels, sourceMetadata, target.job.metricRelabelConfigs)
      : undefined;
    const relabeledLabels = this.enableMetadataRelabeling
      ? metricRelabeling?.labels
      : applyRelabelConfigs(merged.labels, target.job.metricRelabelConfigs);
    if (!relabeledLabels || !getLabel(relabeledLabels, '__name__')) {return undefined;}
    const relabeled = this.enableTypeAndUnitLabels && metricRelabeling?.metadata
      ? addMetricTypeAndUnitLabels(relabeledLabels, metricRelabeling.metadata)
      : relabeledLabels;
    validateLabelNames(relabeled, target.job.metricNameValidationScheme);
    context.labelsByOriginalSeries.set(originalFingerprint, relabeled);
    if (target.job.honorTimestamps && context.parsedExplicitTimestampSeries.has(originalFingerprint)) {
      context.transformedExplicitTimestampSeries.add(labelsFingerprint(relabeled));
    }
    const transformed = createStoredSample({ ...merged, labels: relabeled });
    const transformedFingerprint = labelsFingerprint(transformed.labels);
    context.sourceSampleByTransformedSeries.set(transformedFingerprint, sample);
    if (metricRelabeling?.metadata) {
      const metadataKey = JSON.stringify([
        metricRelabeling.metadata.metricFamilyName,
        metricRelabeling.metadata.type,
        metricRelabeling.metadata.help,
        metricRelabeling.metadata.unit,
      ]);
      context.transformedMetadata.set(metadataKey, metricRelabeling.metadata);
    }
    if (metricRelabeling?.sourceMetadata) {
      context.sourceMetadataByTransformedSeries.set(transformedFingerprint, metricRelabeling.sourceMetadata);
    }
    return transformed;
  }

  protected async synthesizeScrapeSamples(
    target: Target,
    parsed: ParsedScrape,
    transformed: TransformedSamples,
    signal: AbortSignal,
  ): Promise<Readonly<{ samples: Sample[]; state: Map<string, StartTimestampSynthesisState> | undefined }>> {
    if (!this.synthesizeStartTimestamps) {return { samples: transformed.samples, state: undefined };}
    const priorSynthesisState = this.startTimestampSynthesisByTarget.get(target.id) ?? new Map();
    const nextSynthesisState = new Map<string, StartTimestampSynthesisState>();
    const synthesizedSamples: Sample[] = [];
    for (let index = 0; index < transformed.samples.length; index += 1) {
      if ((index + 1) % 1_024 === 0 || signal.aborted) {await scrapeProcessingCheckpoint(signal);}
      const sample = transformed.samples[index]!;
      const fingerprint = labelsFingerprint(sample.labels);
      const prior = nextSynthesisState.get(fingerprint) ?? priorSynthesisState.get(fingerprint);
      const sourceSample = transformed.sourceSampleByTransformedSeries.get(fingerprint)!;
      const synthesisMetadata = this.synthesisMetadata(parsed, transformed, fingerprint);
      const synthesized = synthesizeStartTimestamp(sample, synthesisMetadata, prior, sourceSample);
      if (synthesized.outOfOrder) {this.startTimestampSynthesisOutOfOrderTotal += 1;}
      if (synthesized.state) {nextSynthesisState.set(fingerprint, synthesized.state);}
      else {nextSynthesisState.delete(fingerprint);}
      if (synthesized.sample) {synthesizedSamples.push(synthesized.sample);}
    }
    return { samples: synthesizedSamples, state: nextSynthesisState };
  }

  protected synthesisMetadata(parsed: ParsedScrape, transformed: TransformedSamples, fingerprint: string): readonly MetricMetadata[] {
    if (!this.enableMetadataRelabeling) {return parsed.metadata;}
    const sourceMetadata = transformed.sourceMetadataByTransformedSeries.get(fingerprint);
    return sourceMetadata === undefined ? [] : [sourceMetadata];
  }

  protected async transformScrapeExemplars(
    labelsByOriginalSeries: ReadonlyMap<string, readonly Label[]>,
    exemplars: readonly Exemplar[],
    signal: AbortSignal,
  ): Promise<Exemplar[]> {
    const transformed: Exemplar[] = [];
    for (let index = 0; index < exemplars.length; index += 1) {
      if ((index + 1) % 1_024 === 0 || signal.aborted) {await scrapeProcessingCheckpoint(signal);}
      const exemplar = exemplars[index]!;
      const seriesLabels = labelsByOriginalSeries.get(labelsFingerprint(exemplar.seriesLabels));
      if (seriesLabels) {transformed.push(createExemplar({ ...exemplar, seriesLabels }));}
    }
    return transformed;
  }

  protected async selectIngestedExemplars(
    samples: readonly Sample[],
    exemplars: readonly Exemplar[],
    signal: AbortSignal,
  ): Promise<Exemplar[]> {
    const ingestedSeries = new Set<string>();
    for (let index = 0; index < samples.length; index += 1) {
      if ((index + 1) % 1_024 === 0 || signal.aborted) {await scrapeProcessingCheckpoint(signal);}
      ingestedSeries.add(labelsFingerprint(samples[index]!.labels));
    }
    const selected: Exemplar[] = [];
    for (let index = 0; index < exemplars.length; index += 1) {
      if ((index + 1) % 1_024 === 0 || signal.aborted) {await scrapeProcessingCheckpoint(signal);}
      const exemplar = exemplars[index]!;
      if (ingestedSeries.has(labelsFingerprint(exemplar.seriesLabels))) {selected.push(exemplar);}
    }
    return selected;
  }

  protected async scrapeMetricMetadata(
    parsed: ParsedScrape,
    transformedMetadata: ReadonlyMap<string, MetricMetadata>,
    signal: AbortSignal,
  ): Promise<readonly MetricMetadata[]> {
    if (!this.enableMetadataRelabeling) {return parsed.metadata;}
    const result: MetricMetadata[] = [];
    let index = 0;
    for (const metadata of transformedMetadata.values()) {
      index += 1;
      if (index % 1_024 === 0 || signal.aborted) {await scrapeProcessingCheckpoint(signal);}
      result.push(metadata);
    }
    return Object.freeze(result);
  }

}
