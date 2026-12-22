import { createExemplar } from '../model/exemplar.js';
import {
  applyNativeHistogramScrapeLimits,
  createNativeHistogramSample,
  MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA,
} from '../model/histogram.js';
import {
  labelsFingerprint,
  normalizeLabels,
  validateLabelNames,
  type Label,
} from '../model/labels.js';
import { createMetricMetadata, type MetricMetadata, type MetricType } from '../model/metadata.js';
import { createSample, type Sample } from '../model/sample.js';
import {
  consumeCooperativeStepsAsync,
  consumeCooperativeStepsSync,
  decodeUtf8Cooperatively,
  scanTextLinesAsync,
  scanTextLines,
  type CooperativeTextInput,
} from '../util/cooperative.js';
import type { ExpositionStreamSink } from './streaming.js';
import { ExpositionParseError } from './prometheus-text.js';
import { formatFloatLabelValue, normalizeFloatLabelValue } from './float-label-values.js';
import {
  parseClassicBuckets,
  parseCompositeFields,
  parseExemplarLabelNames,
  parseMetadataLine,
  parseNativeHistogram,
  parseNumber,
  parseSamplePrefix,
  parseSampleTail,
  parseSummary,
  requireField,
} from './openmetrics2-readers.js';
import type {
  ClassicBucket,
  ExemplarLine,
  FamilyMetadata,
  OpenMetrics2HistogramParts,
  OpenMetrics2Options,
  OpenMetrics2ParserState,
  OpenMetrics2SampleTime,
  ParsedLine,
  ParsedOpenMetrics2,
} from './openmetrics2-types.js';

function activateFamily(state: OpenMetrics2ParserState, name: string, descriptor: boolean): FamilyMetadata {
  if (state.activeFamily !== name) {
    if (state.seenFamilies.has(name)) {
      throw new ExpositionParseError(`Metric family ${JSON.stringify(name)} is interleaved`, state.lineNumber);
    }
    state.activeFamily = name;
    state.activeFamilyHasSamples = false;
    state.seenFamilies.add(name);
  }
  if (descriptor && state.activeFamilyHasSamples) {
    throw new ExpositionParseError('Metric family metadata must precede its samples', state.lineNumber);
  }
  const metadata = state.familyMetadata.get(name) ?? {};
  state.familyMetadata.set(name, metadata);
  return metadata;
}

function addFloatSample(
  state: OpenMetrics2ParserState,
  name: string,
  baseLabels: readonly Label[],
  value: number,
  time: OpenMetrics2SampleTime,
): Readonly<{ sample: Sample; labels: readonly Label[] }> {
  const labels = normalizeLabels([{ name: '__name__', value: name }, ...baseLabels]);
  validateLabelNames(labels, state.validationScheme);
  const sample = createSample({
    labels,
    timestamp: time.timestamp,
    ...(state.options.parseStartTimestamps && time.startTimestamp !== undefined ? { startTimestamp: time.startTimestamp } : {}),
    value,
  });
  state.samples.push(sample);
  if (time.explicitTimestamp) {state.explicitTimestampSeries.add(labelsFingerprint(labels));}
  return Object.freeze({ sample, labels });
}

function addExemplar(state: OpenMetrics2ParserState, parsed: ExemplarLine, seriesLabels: readonly Label[]): void {
  parseExemplarLabelNames(parsed.labels, state.validationScheme);
  state.exemplars.push(createExemplar({
    seriesLabels,
    labels: parsed.labels,
    value: parsed.value,
    timestamp: parsed.timestamp,
  }));
}

function addBucketExemplars(
  state: OpenMetrics2ParserState,
  parsed: readonly ExemplarLine[],
  buckets: readonly ClassicBucket[],
  labelsByBucket: readonly (readonly Label[])[],
): void {
  for (const exemplar of parsed) {
    let lower = Number.NEGATIVE_INFINITY;
    let hasLower = false;
    const matched = buckets.findIndex((bucket) => {
      const isPositiveInfinity = bucket.bound === Infinity;
      const contains = (exemplar.value <= bucket.bound && (!hasLower || exemplar.value > lower))
        || (isPositiveInfinity && Number.isNaN(exemplar.value));
      lower = bucket.bound;
      hasLower = true;
      return contains;
    });
    addExemplar(state, exemplar, labelsByBucket[matched]!);
  }
}

function processMetadataDirective(state: OpenMetrics2ParserState, line: string): void {
  const directive = parseMetadataLine(line, state.validationScheme);
  const metadata = activateFamily(state, directive.name, true);
  state.metadataDeclaredFamilies.add(directive.name);
  if (metadata[directive.field] !== undefined) {
    throw new ExpositionParseError(
      `Metric family ${JSON.stringify(directive.name)} declares ${directive.field} more than once`,
      state.lineNumber,
    );
  }
  if (directive.field === 'unit' && (metadata.type === 'info' || metadata.type === 'stateset') && directive.value !== '') {
    throw new ExpositionParseError(`${metadata.type} metrics must not declare a unit`, state.lineNumber);
  }
  if (directive.field === 'type' && (directive.value === 'info' || directive.value === 'stateset') && metadata.unit) {
    throw new ExpositionParseError(`${directive.value} metrics must not declare a unit`, state.lineNumber);
  }
  if (directive.field === 'type') {metadata.type = directive.value as MetricType;}
  else if (directive.field === 'help') {metadata.help = directive.value;}
  else {metadata.unit = directive.value;}
}

function sampleTime(
  state: OpenMetrics2ParserState,
  parsedLine: ParsedLine,
  sourceLine: string,
): Readonly<{ time: OpenMetrics2SampleTime; exemplars: readonly ExemplarLine[] }> {
  const tail = parseSampleTail(sourceLine, parsedLine.next);
  if (state.options.requireSampleTimestamps && tail.timestamp === undefined) {
    throw new Error('A sample timestamp is required');
  }
  return {
    time: {
      timestamp: tail.timestamp === undefined || !state.honorTimestamps ? state.timestamp : tail.timestamp,
      startTimestamp: tail.startTimestamp,
      explicitTimestamp: tail.timestamp !== undefined,
    },
    exemplars: tail.exemplars,
  };
}

function validateStartTimestamp(type: MetricType | 'unknown', start: number | undefined): void {
  if (start !== undefined && type !== 'unknown' && !['counter', 'histogram', 'summary'].includes(type)) {
    throw new Error(`${type} metrics do not support a start timestamp`);
  }
}

function addSummary(
  state: OpenMetrics2ParserState,
  line: ParsedLine,
  time: OpenMetrics2SampleTime,
  exemplars: readonly ExemplarLine[],
): void {
  const summary = parseSummary(parseCompositeFields(line.value, ['count', 'sum', 'quantile']));
  if (line.labels.some(({ name }) => name === 'quantile')) {
    throw new Error('Summary metric labels must not contain the quantile label');
  }
  const count = addFloatSample(state, `${line.metricName}_count`, line.labels, summary.count, time);
  addFloatSample(state, `${line.metricName}_sum`, line.labels, summary.sum, time);
  for (const quantile of summary.quantiles) {
    addFloatSample(
      state,
      line.metricName,
      [...line.labels, { name: 'quantile', value: formatFloatLabelValue(quantile.quantile) }],
      quantile.value,
      time,
    );
  }
  exemplars.forEach((exemplar) => addExemplar(state, exemplar, count.labels));
}

function nativeHistogramLabels(
  state: OpenMetrics2ParserState,
  line: ParsedLine,
  time: OpenMetrics2SampleTime,
  fields: ReadonlyMap<string, string>,
  gauge: boolean,
): readonly Label[] {
  const parsed = parseNativeHistogram(fields, gauge);
  const histogram = applyNativeHistogramScrapeLimits(parsed.input, {
    bucketLimit: state.options.nativeHistogramBucketLimit ?? 0,
    minBucketFactor: state.options.nativeHistogramMinBucketFactor ?? 0,
    maxSchema: MAX_STORAGE_NATIVE_HISTOGRAM_SCHEMA,
  });
  const labels = normalizeLabels([{ name: '__name__', value: line.metricName }, ...line.labels]);
  validateLabelNames(labels, state.validationScheme);
  state.samples.push(createNativeHistogramSample({
    labels,
    timestamp: time.timestamp,
    ...(state.options.parseStartTimestamps && time.startTimestamp !== undefined ? { startTimestamp: time.startTimestamp } : {}),
    histogram,
  }));
  if (time.explicitTimestamp) {state.explicitTimestampSeries.add(labelsFingerprint(labels));}
  return labels;
}

// Like Prometheus 3, classic histogram `le` values are written in one float format.
function makeClassicBucketLabels(line: ParsedLine, buckets: readonly ClassicBucket[], gauge: boolean): readonly (readonly Label[])[] {
  return buckets.map((bucket) => normalizeLabels([
    { name: '__name__', value: `${line.metricName}_bucket` },
    ...line.labels,
    { name: 'le', value: gauge ? bucket.boundText : normalizeFloatLabelValue(bucket.boundText) },
  ]));
}

function addClassicHistogram(
  state: OpenMetrics2ParserState,
  line: ParsedLine,
  time: OpenMetrics2SampleTime,
  parts: OpenMetrics2HistogramParts,
  gauge: boolean,
  labelsByBucket: readonly (readonly Label[])[],
  exemplars: readonly ExemplarLine[],
): void {
  const countSuffix = gauge ? '_gcount' : '_count';
  const sumSuffix = gauge ? '_gsum' : '_sum';
  addFloatSample(state, `${line.metricName}${countSuffix}`, line.labels, parts.count, time);
  addFloatSample(state, `${line.metricName}${sumSuffix}`, line.labels, parts.sum, time);
  for (const [index, bucket] of parts.buckets.entries()) {
    const labels = labelsByBucket[index] as readonly Label[];
    validateLabelNames(labels, state.validationScheme);
    const sample = createSample({
      labels,
      timestamp: time.timestamp,
      ...(state.options.parseStartTimestamps && time.startTimestamp !== undefined ? { startTimestamp: time.startTimestamp } : {}),
      value: bucket.count,
    });
    state.samples.push(sample);
    if (time.explicitTimestamp) {state.explicitTimestampSeries.add(labelsFingerprint(labels));}
  }
  addBucketExemplars(state, exemplars, parts.buckets, labelsByBucket);
}

function addHistogramFallback(
  state: OpenMetrics2ParserState,
  line: ParsedLine,
  time: OpenMetrics2SampleTime,
  parts: OpenMetrics2HistogramParts,
  gauge: boolean,
  exemplars: readonly ExemplarLine[],
): void {
  const countSuffix = gauge ? '_gcount' : '_count';
  const sumSuffix = gauge ? '_gsum' : '_sum';
  addFloatSample(state, `${line.metricName}${countSuffix}`, line.labels, parts.count, time);
  addFloatSample(state, `${line.metricName}${sumSuffix}`, line.labels, parts.sum, time);
  const overflow = addFloatSample(
    state,
    `${line.metricName}_bucket`,
    [...line.labels, { name: 'le', value: '+Inf' }],
    parts.count,
    time,
  );
  exemplars.forEach((exemplar) => addExemplar(state, exemplar, overflow.labels));
}

function readOpenMetrics2HistogramParts(line: ParsedLine, gauge: boolean, type: MetricType | 'unknown'): OpenMetrics2HistogramParts {
  const countKey = gauge ? 'gcount' : 'count';
  const sumKey = gauge ? 'gsum' : 'sum';
  const allowed = gauge
    ? ['gcount', 'gsum', 'schema', 'zero_threshold', 'zero_count', 'negative_spans', 'negative_buckets', 'positive_spans', 'positive_buckets', 'bucket']
    : ['count', 'sum', 'schema', 'zero_threshold', 'zero_count', 'negative_spans', 'negative_buckets', 'positive_spans', 'positive_buckets', 'bucket'];
  const fields = parseCompositeFields(line.value, allowed);
  const bucketText = fields.get('bucket');
  const native = fields.has('schema');
  if (type === 'unknown' && !native && bucketText === undefined) {
    throw new Error('An unknown composite value must identify a histogram or summary');
  }
  const count = parseNumber(requireField(fields, countKey));
  const sum = parseNumber(requireField(fields, sumKey));
  if (!Number.isFinite(count) || count < 0 || (!gauge && !Number.isInteger(count))) {
    throw new Error(`${countKey} must be a finite non-negative${gauge ? '' : ' integer'}`);
  }
  if (line.labels.some(({ name }) => name === 'le')) {
    throw new Error('Histogram metric labels must not contain the le label');
  }
  if (native) {
    requireField(fields, 'zero_threshold');
    requireField(fields, 'zero_count');
  }
  if (!native && bucketText === undefined) {
    throw new Error('A histogram requires native fields or a classic bucket list');
  }
  const buckets = bucketText === undefined ? Object.freeze([]) : parseClassicBuckets(bucketText, count, !gauge);
  return { fields, count, sum, native, buckets };
}

function processHistogram(
  state: OpenMetrics2ParserState,
  line: ParsedLine,
  time: OpenMetrics2SampleTime,
  type: MetricType | 'unknown',
  exemplars: readonly ExemplarLine[],
): void {
  if (type !== 'histogram' && type !== 'gaugehistogram' && type !== 'unknown') {
    throw new Error(`Composite values are not supported for metric type ${JSON.stringify(type)}`);
  }
  const gauge = type === 'gaugehistogram'
    || (type === 'unknown' && (line.value.startsWith('{gcount:') || line.value.startsWith('{gsum:')));
  if (gauge && time.startTimestamp !== undefined) {
    throw new Error('Gauge histogram metrics do not support a start timestamp');
  }
  const parts = readOpenMetrics2HistogramParts(line, gauge, type);
  const includeNative = parts.native && (state.options.scrapeNativeHistograms ?? false);
  const keepClassic = parts.buckets.length > 0
    && (!parts.native || !includeNative || (state.options.alwaysScrapeClassicHistograms ?? false));
  const nativeLabels = includeNative ? nativeHistogramLabels(state, line, time, parts.fields, gauge) : undefined;
  const bucketLabels = keepClassic ? makeClassicBucketLabels(line, parts.buckets, gauge) : Object.freeze([]);
  if (keepClassic) {
    addClassicHistogram(state, line, time, parts, gauge, bucketLabels, exemplars);
  } else if (parts.native && !includeNative) {
    addHistogramFallback(state, line, time, parts, gauge, exemplars);
  }
  if (nativeLabels) {
    exemplars.forEach((exemplar) => addExemplar(state, exemplar, nativeLabels));
  }
}

function processComposite(
  state: OpenMetrics2ParserState,
  line: ParsedLine,
  time: OpenMetrics2SampleTime,
  type: MetricType | 'unknown',
  exemplars: readonly ExemplarLine[],
): void {
  if (type === 'summary' || (type === 'unknown' && line.value.includes('quantile:['))) {
    addSummary(state, line, time, exemplars);
    return;
  }
  processHistogram(state, line, time, type, exemplars);
}

function validateStateSet(line: ParsedLine, value: number): void {
  if (value !== 0 && value !== 1) {throw new Error('StateSet sample value must be 0 or 1');}
  if (!line.labels.some(({ name, value: labelValue }) => name === line.metricName && labelValue !== '')) {
    throw new Error('StateSet sample must have a label matching the metric family name');
  }
}

function processScalar(
  state: OpenMetrics2ParserState,
  line: ParsedLine,
  time: OpenMetrics2SampleTime,
  type: MetricType | 'unknown',
  exemplars: readonly ExemplarLine[],
): void {
  const value = parseNumber(line.value);
  if (type === 'unknown' && time.startTimestamp !== undefined) {
    throw new Error('Unknown scalar metrics do not support a start timestamp');
  }
  if (type === 'histogram' || type === 'gaugehistogram' || type === 'summary') {
    throw new Error(`A composite value is required for metric type ${JSON.stringify(type)}`);
  }
  if (type === 'counter' && Number.isNaN(value)) {throw new Error('Counter sample value must not be NaN');}
  if (type === 'info' && value !== 1) {throw new Error('Info sample value must be 1');}
  if (type === 'stateset') {validateStateSet(line, value);}
  const sample = addFloatSample(state, line.metricName, line.labels, value, time);
  exemplars.forEach((exemplar) => addExemplar(state, exemplar, sample.labels));
}

function processSample(state: OpenMetrics2ParserState, line: string): void {
  const parsed = parseSamplePrefix(line, state.validationScheme);
  const metadata = activateFamily(state, parsed.metricName, false);
  state.activeFamilyHasSamples = true;
  const type = metadata.type ?? 'unknown';
  const tail = sampleTime(state, parsed, line);
  validateStartTimestamp(type, tail.time.startTimestamp);
  if (parsed.value.startsWith('{')) {
    processComposite(state, parsed, tail.time, type, tail.exemplars);
  } else {
    processScalar(state, parsed, tail.time, type, tail.exemplars);
  }
}

function processContent(state: OpenMetrics2ParserState, line: string): void {
  try {
    if (line.startsWith('#')) {
      processMetadataDirective(state, line);
    } else {
      processSample(state, line);
    }
  } catch (error) {
    if (error instanceof ExpositionParseError) {throw error;}
    throw new ExpositionParseError((error as Error).message, state.lineNumber);
  }
}

function processScannedLine(state: OpenMetrics2ParserState, line: string): void {
  state.lineNumber += 1;
  if (line.endsWith('\r')) {
    throw new ExpositionParseError('Carriage return line endings are not allowed', state.lineNumber);
  }
  if (state.endMarkerSeen) {
    if (line === '' && state.trailingBlankAfterEndMarkerLine === undefined) {
      state.trailingBlankAfterEndMarkerLine = state.lineNumber;
      return;
    }
    throw new ExpositionParseError(
      'No exposition data may follow # EOF',
      state.trailingBlankAfterEndMarkerLine ?? state.lineNumber,
    );
  }
  if (line === '# EOF') {
    state.endMarkerSeen = true;
    return;
  }
  if (!line) {
    throw new ExpositionParseError('Blank lines are not allowed in an OpenMetrics 2.0 exposition', state.lineNumber);
  }
  processContent(state, line);
}

function* finishMetadata(state: OpenMetrics2ParserState): Generator<
  boolean,
  Readonly<{ metadata: readonly MetricMetadata[]; work: number }>,
  void
> {
  const metadata: MetricMetadata[] = [];
  let work = 0;
  for (const [metricFamilyName, fields] of state.familyMetadata) {
    if (state.metadataDeclaredFamilies.has(metricFamilyName)) {
      metadata.push(createMetricMetadata({
        metricFamilyName,
        type: fields.type ?? 'unknown',
        help: fields.help ?? '',
        unit: fields.unit ?? '',
      }));
    }
    if (++work % 1_024 === 0) {yield true;}
  }
  return { metadata: Object.freeze(metadata), work };
}

function parserResult(
  state: OpenMetrics2ParserState,
  metadata: readonly MetricMetadata[],
  explicitTimestampSeries: readonly string[],
): ParsedOpenMetrics2 {
  return Object.freeze({
    samples: Object.freeze(state.samples),
    exemplars: Object.freeze(state.exemplars),
    metadata,
    explicitTimestampSeries: Object.freeze(explicitTimestampSeries),
  });
}

function initialState(options: OpenMetrics2Options): OpenMetrics2ParserState {
  return {
    options,
    validationScheme: options.metricNameValidationScheme ?? 'utf8',
    timestamp: options.timestamp,
    honorTimestamps: options.honorTimestamps ?? true,
    samples: [],
    exemplars: [],
    explicitTimestampSeries: new Set(),
    familyMetadata: new Map(),
    metadataDeclaredFamilies: new Set(),
    seenFamilies: new Set(),
    activeFamily: undefined,
    activeFamilyHasSamples: false,
    endMarkerSeen: false,
    trailingBlankAfterEndMarkerLine: undefined,
    lineNumber: 0,
  };
}

export function* parseOpenMetrics2Steps(
  text: CooperativeTextInput,
  options: OpenMetrics2Options,
): Generator<boolean, ParsedOpenMetrics2, void> {
  if (!Number.isSafeInteger(options.timestamp)) {
    throw new TypeError('Default timestamp must be safe integer milliseconds');
  }
  const firstTextChunk = typeof text === 'string' ? text : text.find((chunk) => chunk.length > 0) ?? '';
  if (firstTextChunk.startsWith('\uFEFF')) {
    throw new ExpositionParseError('Byte order marks are not allowed', 1);
  }
  const state = initialState(options);
  for (const line of scanTextLines(text)) {
    if (line === undefined) {
      yield true;
      continue;
    }
    processScannedLine(state, line);
  }
  if (!state.endMarkerSeen) {
    throw new ExpositionParseError('OpenMetrics 2.0 exposition must end with # EOF', state.lineNumber);
  }
  const finishedMetadata = yield* finishMetadata(state);
  const explicitTimestampSeries: string[] = [];
  let work = finishedMetadata.work;
  for (const fingerprint of state.explicitTimestampSeries) {
    explicitTimestampSeries.push(fingerprint);
    if (++work % 1_024 === 0) {yield true;}
  }
  return parserResult(state, finishedMetadata.metadata, explicitTimestampSeries);
}

export function parseOpenMetrics2(text: string, options: OpenMetrics2Options): ParsedOpenMetrics2 {
  return consumeCooperativeStepsSync(parseOpenMetrics2Steps(text, options));
}

export async function parseOpenMetrics2Stream(
  input: AsyncIterable<string | Uint8Array>,
  options: OpenMetrics2Options,
  sink: ExpositionStreamSink,
  signal?: AbortSignal,
): Promise<readonly MetricMetadata[]> {
  if (!Number.isSafeInteger(options.timestamp)) {
    throw new TypeError('Default timestamp must be safe integer milliseconds');
  }
  const state = initialState(options);
  for await (const line of scanTextLinesAsync(input, signal)) {
    if (state.lineNumber === 0 && line.startsWith('\uFEFF')) {
      throw new ExpositionParseError('Byte order marks are not allowed', 1);
    }
    processScannedLine(state, line);
    for (const sample of state.samples) {sink.sample(sample, state.lineNumber);}
    for (const exemplar of state.exemplars) {
      sink.exemplar(exemplar, state.lineNumber);
    }
    state.samples.length = 0;
    state.exemplars.length = 0;
    state.explicitTimestampSeries.clear();
  }
  if (!state.endMarkerSeen) {
    throw new ExpositionParseError(
      'OpenMetrics 2.0 exposition must end with # EOF', state.lineNumber,
    );
  }
  return consumeCooperativeStepsSync(finishMetadata(state)).metadata;
}

export async function parseOpenMetrics2Async(
  text: string | Uint8Array,
  options: OpenMetrics2Options,
  signal?: AbortSignal,
): Promise<ParsedOpenMetrics2> {
  const input = typeof text === 'string' ? text : await decodeUtf8Cooperatively(text, signal);
  return consumeCooperativeStepsAsync(
    parseOpenMetrics2Steps(input, options),
    signal,
    'OpenMetrics 2.0 parsing was cancelled',
  );
}
