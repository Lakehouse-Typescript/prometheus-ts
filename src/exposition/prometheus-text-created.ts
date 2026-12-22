import { labelsFingerprint, type Label } from '../model/labels.js';
import { createSample, type FloatSample } from '../model/sample.js';
import type { Exemplar } from '../model/exemplar.js';
import type { MetricMetadata, MetricType } from '../model/metadata.js';
import { ExpositionParseError } from './prometheus-text-error.js';

function labelsWithoutName(
  labels: readonly Label[],
  ignored: readonly string[] = [],
): readonly Label[] {
  const excluded = new Set(['__name__', ...ignored]);
  return labels.filter(({ name }) => !excluded.has(name));
}

function createdTimestampForMetric(
  value: number,
  lineNumber: number,
): number {
  if (!Number.isFinite(value)) {
    throw new ExpositionParseError(
      'Created timestamp must be finite',
      lineNumber,
    );
  }
  const timestamp = Math.sign(value) * Math.round(Math.abs(value) * 1_000);
  if (!Number.isSafeInteger(timestamp)) {
    throw new ExpositionParseError(
      'Created timestamp is outside the safe millisecond range',
      lineNumber,
    );
  }
  return timestamp;
}

type SampleFamily = Readonly<{
  name: string;
  type: MetricType;
  ignoredLabels: readonly string[];
}>;

function addSampleFamilies(
  sampleFamilies: Map<string, SampleFamily>,
  familyName: string,
  type: MetricType,
): void {
  const add = (
    metricName: string,
    ignoredLabels: readonly string[] = [],
  ): void => {
    sampleFamilies.set(
      metricName,
      Object.freeze({ name: familyName, type, ignoredLabels }),
    );
  };
  if (type === 'counter') {
    add(familyName + '_total');
  } else if (type === 'summary') {
    add(familyName, ['quantile']);
    add(familyName + '_sum');
    add(familyName + '_count');
  } else if (type === 'histogram') {
    add(familyName + '_bucket', ['le']);
    add(familyName + '_sum');
    add(familyName + '_count');
  } else if (type === 'gaugehistogram') {
    add(familyName + '_bucket', ['le']);
    add(familyName + '_sum');
    add(familyName + '_count');
    add(familyName + '_gsum');
    add(familyName + '_gcount');
  }
}

function createdSample(
  sample: FloatSample,
  lineNumber: number,
  familyTypes: ReadonlyMap<string, MetricType>,
): Readonly<{ identity: string; timestamp: number }> | undefined {
  const metricName = sample.labels.find(
    ({ name }) => name === '__name__',
  )?.value;
  if (!metricName?.endsWith('_created')) {
    return undefined;
  }
  const familyName = metricName.slice(0, -'_created'.length);
  const familyType = familyTypes.get(familyName);
  if (
    familyType !== 'counter' &&
    familyType !== 'summary' &&
    familyType !== 'histogram' &&
    familyType !== 'gaugehistogram'
  ) {
    return undefined;
  }
  return {
    identity:
      familyName +
      '\u0000' +
      labelsFingerprint(labelsWithoutName(sample.labels)),
    timestamp: createdTimestampForMetric(sample.value, lineNumber),
  };
}

function sampleTimestampIdentity(
  sample: FloatSample,
  sampleFamilies: ReadonlyMap<string, SampleFamily>,
): string | undefined {
  const metricName = sample.labels.find(
    ({ name }) => name === '__name__',
  )?.value;
  const family =
    metricName === undefined ? undefined : sampleFamilies.get(metricName);
  if (!family) {
    return undefined;
  }
  return (
    family.name +
    '\u0000' +
    labelsFingerprint(labelsWithoutName(sample.labels, family.ignoredLabels))
  );
}

export function createdTimestampResolver(
  metadata: readonly MetricMetadata[],
): Readonly<{
  created: (
    sample: FloatSample,
    lineNumber: number,
  ) => Readonly<{ identity: string; timestamp: number }> | undefined;
  target: (sample: FloatSample) => string | undefined;
}> {
  const familyTypes = new Map(
    metadata.map(({ metricFamilyName, type }) => [metricFamilyName, type]),
  );
  const sampleFamilies = new Map<string, SampleFamily>();
  for (const [name, type] of familyTypes) {
    addSampleFamilies(sampleFamilies, name, type);
  }
  return {
    created: (sample, lineNumber) =>
      createdSample(sample, lineNumber, familyTypes),
    target: (sample) => sampleTimestampIdentity(sample, sampleFamilies),
  };
}

export function* attachCreatedTimestampsSteps(
  samples: readonly FloatSample[],
  sampleLines: readonly number[],
  exemplars: readonly Exemplar[],
  metadata: readonly MetricMetadata[],
): Generator<boolean, readonly FloatSample[], void> {
  const familyTypes = new Map<string, MetricType>();
  let work = 0;
  for (const entry of metadata) {
    familyTypes.set(entry.metricFamilyName, entry.type);
    if (++work % 1_024 === 0) {
      yield true;
    }
  }
  const sampleFamilies = new Map<string, SampleFamily>();
  for (const [familyName, type] of familyTypes) {
    addSampleFamilies(sampleFamilies, familyName, type);
    if (++work % 1_024 === 0) {
      yield true;
    }
  }

  const createdBySeries = new Map<string, number>();
  const createdSampleIndices = new Set<number>();
  const createdSampleLines = new Map<string, number>();
  for (let index = 0; index < samples.length; index += 1) {
    if (++work % 1_024 === 0) {
      yield true;
    }
    const sample = samples[index]!;
    const lineNumber = sampleLines[index]!;
    const created = createdSample(sample, lineNumber, familyTypes);
    if (!created) {
      continue;
    }
    const { identity, timestamp } = created;
    if (createdBySeries.has(identity)) {
      throw new ExpositionParseError(
        'Metric family ' +
          JSON.stringify(
            sample.labels
              .find(({ name }) => name === '__name__')!
              .value.slice(0, -'_created'.length),
          ) +
          ' has more than one created timestamp for a label set',
        lineNumber,
      );
    }
    createdBySeries.set(identity, timestamp);
    createdSampleIndices.add(index);
    createdSampleLines.set(labelsFingerprint(sample.labels), lineNumber);
  }

  for (let index = 0; index < exemplars.length; index += 1) {
    if (++work % 1_024 === 0) {
      yield true;
    }
    const exemplar = exemplars[index]!;
    const lineNumber = createdSampleLines.get(
      labelsFingerprint(exemplar.seriesLabels),
    );
    if (lineNumber !== undefined) {
      throw new ExpositionParseError(
        'Exemplars are not allowed on created timestamp samples',
        lineNumber,
      );
    }
  }

  const result: FloatSample[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    if (++work % 1_024 === 0) {
      yield true;
    }
    const sample = samples[index]!;
    if (createdSampleIndices.has(index)) {
      continue;
    }
    const identity = sampleTimestampIdentity(sample, sampleFamilies);
    const startTimestamp =
      identity === undefined ? undefined : createdBySeries.get(identity);
    result.push(
      startTimestamp === undefined
        ? sample
        : createSample({ ...sample, startTimestamp }),
    );
  }
  return Object.freeze(result);
}
