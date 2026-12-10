import { createExemplar, type Exemplar } from '../../model/exemplar.js';
import { getLabel, labelsFingerprint, type Label } from '../../model/labels.js';
import type { MetricMetadata } from '../../model/metadata.js';
import { isNativeHistogramSample, type Sample } from '../../model/sample.js';
import { type CooperativeCheckpoint, type ClassicHistogramGroup, type ClassicHistogramConversionOptions, makeNHCBAsync, checkCooperativeSignal, createCooperativeCheckpoint } from './classic-histograms-async.js';
import { nativeSeriesKey, sampleFamilyLabels, addClassicHistogramComponent, type ConversionResult } from './classic-histograms-conversion.js';

export async function checkpointClassicHistogramWork(checkpoint: CooperativeCheckpoint): Promise<void> {
  const pending = checkpoint();
  if (pending) {await pending;}
}

export async function collectExplicitTimestampSeries(
  fingerprints: readonly string[] | undefined,
  checkpoint: CooperativeCheckpoint,
): Promise<Set<string>> {
  const result = new Set<string>();
  for (const fingerprint of fingerprints ?? []) {
    result.add(fingerprint);
    await checkpointClassicHistogramWork(checkpoint);
  }
  return result;
}

export async function collectHistogramFamilies(
  metadata: readonly MetricMetadata[],
  checkpoint: CooperativeCheckpoint,
): Promise<Set<string>> {
  const result = new Set<string>();
  for (const entry of metadata) {
    if (entry.type === 'histogram') {result.add(entry.metricFamilyName);}
    await checkpointClassicHistogramWork(checkpoint);
  }
  return result;
}

export async function collectNativeClassicHistogramSeries(
  samples: readonly Sample[],
  histogramFamilies: ReadonlySet<string>,
  checkpoint: CooperativeCheckpoint,
): Promise<Set<string>> {
  const result = new Set<string>();
  for (const sample of samples) {
    if (isNativeHistogramSample(sample)) {
      const familyName = getLabel(sample.labels, '__name__');
      if (familyName && histogramFamilies.has(familyName)) {
        result.add(nativeSeriesKey(familyName, sampleFamilyLabels(sample), sample.timestamp));
      }
    }
    await checkpointClassicHistogramWork(checkpoint);
  }
  return result;
}

export async function collectClassicHistogramGroupsAsync(
  samples: readonly Sample[],
  histogramFamilies: ReadonlySet<string>,
  checkpoint: CooperativeCheckpoint,
): Promise<Map<string, ClassicHistogramGroup>> {
  const groups = new Map<string, ClassicHistogramGroup>();
  for (const [index, sample] of samples.entries()) {
    if (!isNativeHistogramSample(sample)) {addClassicHistogramComponent(groups, histogramFamilies, sample, index);}
    await checkpointClassicHistogramWork(checkpoint);
  }
  return groups;
}

export async function convertClassicHistogramGroupAsync(
  group: ClassicHistogramGroup,
  explicitTimestampSeries: Set<string>,
  state: ConversionResult,
  options: ClassicHistogramConversionOptions,
  checkpoint: CooperativeCheckpoint,
  signal?: AbortSignal,
): Promise<void> {
  await checkpointClassicHistogramWork(checkpoint);
  const converted = await makeNHCBAsync(group, options, checkpoint, signal);
  let groupHasExplicitTimestamp = false;
  for (const { sample } of group.parts) {
    if (explicitTimestampSeries.has(labelsFingerprint(sample.labels))) {groupHasExplicitTimestamp = true;}
    await checkpointClassicHistogramWork(checkpoint);
  }
  if (groupHasExplicitTimestamp) {explicitTimestampSeries.add(labelsFingerprint(converted.labels));}
  let firstIndex = Number.POSITIVE_INFINITY;
  for (const { index } of group.parts) {
    firstIndex = Math.min(firstIndex, index);
    await checkpointClassicHistogramWork(checkpoint);
  }
  state.additions.set(firstIndex, converted);
  if (!options.keepClassicHistograms) {
    for (const { sample, index } of group.parts) {
      state.removed.add(index);
      explicitTimestampSeries.delete(labelsFingerprint(sample.labels));
      await checkpointClassicHistogramWork(checkpoint);
    }
  }
  for (const { sample } of group.parts) {
    state.convertedSeriesLabels.set(labelsFingerprint(sample.labels), converted.labels);
    await checkpointClassicHistogramWork(checkpoint);
  }
}

export async function convertClassicHistogramGroupsAsync(
  groups: ReadonlyMap<string, ClassicHistogramGroup>,
  nativeSeries: ReadonlySet<string>,
  explicitTimestampSeries: Set<string>,
  options: ClassicHistogramConversionOptions,
  checkpoint: CooperativeCheckpoint,
  signal?: AbortSignal,
): Promise<ConversionResult> {
  const state: ConversionResult = {
    additions: new Map(),
    removed: new Set(),
    convertedSeriesLabels: new Map(),
  };
  for (const group of groups.values()) {
    await checkpointClassicHistogramWork(checkpoint);
    if (!nativeSeries.has(group.nativeSeriesKey)) {
      await convertClassicHistogramGroupAsync(group, explicitTimestampSeries, state, options, checkpoint, signal);
    }
  }
  return state;
}

export async function rebuildConvertedSamplesAsync(
  parsedSamples: readonly Sample[],
  state: ConversionResult,
  checkpoint: CooperativeCheckpoint,
): Promise<Sample[]> {
  const samples: Sample[] = [];
  for (const [index, sample] of parsedSamples.entries()) {
    const addition = state.additions.get(index);
    if (addition) {samples.push(addition);}
    if (!state.removed.has(index)) {samples.push(sample);}
    await checkpointClassicHistogramWork(checkpoint);
  }
  return samples;
}

export async function rebuildConvertedExemplarsAsync(
  exemplars: readonly Exemplar[],
  convertedSeriesLabels: ReadonlyMap<string, readonly Label[]>,
  checkpoint: CooperativeCheckpoint,
): Promise<Exemplar[]> {
  const result: Exemplar[] = [];
  for (const exemplar of exemplars) {
    const seriesLabels = convertedSeriesLabels.get(labelsFingerprint(exemplar.seriesLabels));
    result.push(seriesLabels === undefined ? exemplar : createExemplar({ ...exemplar, seriesLabels }));
    await checkpointClassicHistogramWork(checkpoint);
  }
  return result;
}

export async function collectExplicitTimestampSeriesResult(
  explicitTimestampSeries: ReadonlySet<string>,
  checkpoint: CooperativeCheckpoint,
): Promise<string[]> {
  const result: string[] = [];
  for (const fingerprint of explicitTimestampSeries) {
    result.push(fingerprint);
    await checkpointClassicHistogramWork(checkpoint);
  }
  return result;
}

export async function convertClassicHistogramsToNHCBAsync(
  parsed: Readonly<{
    samples: readonly Sample[];
    exemplars: readonly Exemplar[];
    metadata: readonly MetricMetadata[];
    explicitTimestampSeries?: readonly string[];
  }>,
  options: ClassicHistogramConversionOptions,
  signal?: AbortSignal,
): Promise<Readonly<{ samples: readonly Sample[]; exemplars: readonly Exemplar[]; explicitTimestampSeries: readonly string[] }>> {
  checkCooperativeSignal(signal);
  const checkpoint = createCooperativeCheckpoint(signal);
  const explicitTimestampSeries = await collectExplicitTimestampSeries(parsed.explicitTimestampSeries, checkpoint);
  const histogramFamilies = await collectHistogramFamilies(parsed.metadata, checkpoint);
  if (histogramFamilies.size === 0) {
    return Object.freeze({
      samples: parsed.samples,
      exemplars: parsed.exemplars,
      metadata: parsed.metadata,
      explicitTimestampSeries: Object.freeze(await collectExplicitTimestampSeriesResult(explicitTimestampSeries, checkpoint)),
    });
  }
  const nativeSeries = await collectNativeClassicHistogramSeries(parsed.samples, histogramFamilies, checkpoint);
  const groups = await collectClassicHistogramGroupsAsync(parsed.samples, histogramFamilies, checkpoint);
  const converted = await convertClassicHistogramGroupsAsync(
    groups,
    nativeSeries,
    explicitTimestampSeries,
    options,
    checkpoint,
    signal,
  );
  const samples = await rebuildConvertedSamplesAsync(parsed.samples, converted, checkpoint);
  const exemplars = await rebuildConvertedExemplarsAsync(parsed.exemplars, converted.convertedSeriesLabels, checkpoint);
  const explicitTimestampSeriesResult = await collectExplicitTimestampSeriesResult(explicitTimestampSeries, checkpoint);
  return Object.freeze({
    samples: Object.freeze(samples),
    exemplars: Object.freeze(exemplars),
    explicitTimestampSeries: Object.freeze(explicitTimestampSeriesResult),
  });
}
