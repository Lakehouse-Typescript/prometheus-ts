import {
  labelsFingerprint,
  normalizeLabels,
  validateMetricName,
  type Label,
  type MetricNameValidationScheme,
} from '../model/labels.js';
import { createMetricMetadata, type MetricMetadata, type MetricType } from '../model/metadata.js';
import { createExemplar, type Exemplar } from '../model/exemplar.js';
import { createSample, type FloatSample } from '../model/sample.js';
import type { MetricNameEscapingScheme } from '../config/index.js';
import {
  consumeCooperativeStepsAsync,
  consumeCooperativeStepsSync,
  decodeUtf8Cooperatively,
  scanTextLinesAsync,
  scanTextLines,
  type CooperativeTextInput,
} from '../util/cooperative.js';
import type { ExpositionStreamSink } from './streaming.js';

import { attachCreatedTimestampsSteps } from './prometheus-text-created.js';
import { floatLabelForSeries, normalizeFloatLabel } from './float-label-values.js';
import { ExpositionParseError } from './prometheus-text-error.js';
export { ExpositionParseError } from './prometheus-text-error.js';

export type PrometheusTextOptions = Readonly<{
  timestamp: number;
  timestampUnit?: 'milliseconds' | 'seconds';
  honorTimestamps?: boolean;
  metricNameValidationScheme?: MetricNameValidationScheme;
  metricNameEscapingScheme?: MetricNameEscapingScheme;
  requireEndMarker?: boolean;
  requireSampleTimestamps?: boolean;
  parseStartTimestamps?: boolean;
}>;

export type ParsedPrometheusText = Readonly<{
  samples: readonly FloatSample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
  explicitTimestampSeries: readonly string[];
}>;


export function decodeEscapedName(name: string, scheme: MetricNameEscapingScheme): string {
  if (scheme === 'allow-utf-8' || scheme === 'underscores') {return name;}
  if (scheme === 'dots') {
    let decoded = '';
    for (let index = 0; index < name.length;) {
      if (name.startsWith('__', index)) {
        decoded += '_';
        index += 2;
      } else if (name.startsWith('_dot_', index)) {
        decoded += '.';
        index += 5;
      } else {
        decoded += name[index];
        index += 1;
      }
    }
    return decoded;
  }
  if (!name.startsWith('U__')) {return name;}
  let decoded = '';
  for (let index = 3; index < name.length;) {
    const character = name[index];
    if (character !== '_') {
      decoded += character;
      index += 1;
      continue;
    }
    if (name[index + 1] === '_') {
      decoded += '_';
      index += 2;
      continue;
    }
    const end = name.indexOf('_', index + 1);
    if (end < 0) {throw new Error(`Invalid values-escaped name ${JSON.stringify(name)}`);}
    const hex = name.slice(index + 1, end);
    if (!/^[0-9a-fA-F]{1,6}$/u.test(hex)) {throw new Error(`Invalid values-escaped code point ${JSON.stringify(hex)}`);}
    const codePoint = Number.parseInt(hex, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new Error(`Invalid Unicode code point ${JSON.stringify(hex)} in values-escaped name`);
    }
    decoded += String.fromCodePoint(codePoint);
    index = end + 1;
  }
  return decoded;
}

function decodeLabelNames(labels: readonly Label[], scheme: MetricNameEscapingScheme): Label[] {
  return labels.map(({ name, value }) => ({ name: decodeEscapedName(name, scheme), value }));
}

function isWhitespace(character: string | undefined): boolean {
  return character === ' ' || character === '\t' || character === '\r';
}

function skipWhitespace(line: string, offset: number): number {
  while (offset < line.length && isWhitespace(line[offset])) {offset += 1;}
  return offset;
}

function readEscapedString(line: string, offset: number): { value: string; next: number } {
  if (line[offset] !== '"') {throw new Error('Expected a quoted string');}
  let value = '';
  let index = offset + 1;
  while (index < line.length) {
    const character = line[index];
    if (character === '"') {return { value, next: index + 1 };}
    if (character === '\\') {
      const escaped = line[index + 1];
      if (escaped === 'n') {value += '\n';}
      else if (escaped === '"' || escaped === '\\') {value += escaped;}
      else if (escaped === undefined || escaped === '\n') {
        throw new Error('Unsupported escape sequence');
      } else {value += '\\' + escaped;}
      index += 2;
      continue;
    }
    if (character === '\n') {throw new Error('Line breaks must be escaped');}
    value += character;
    index += 1;
  }
  throw new Error('Unterminated quoted string');
}

function readIdentifier(line: string, offset: number): { value: string; next: number } {
  if (line[offset] === '"') {return readEscapedString(line, offset);}
  let index = offset;
  while (index < line.length && !isWhitespace(line[index]) && !',{}='.includes(line[index]!)) {index += 1;}
  if (index === offset) {throw new Error('Expected a name');}
  return { value: line.slice(offset, index), next: index };
}

function readLabels(line: string, offset: number): { labels: Label[]; metricName?: string; next: number } {
  const labels: Label[] = [];
  let metricName: string | undefined;
  let index = offset + 1;
  index = skipWhitespace(line, index);

  if (line[index] === '"' || (line[index] && line[index] !== '}' && line[index] !== ',' && !line.slice(index).includes('='))) {
    const possibleName = readIdentifier(line, index);
    const afterName = skipWhitespace(line, possibleName.next);
    if (line[afterName] === ',') {
      metricName = possibleName.value;
      index = afterName + 1;
    } else if (line[afterName] === '}') {
      metricName = possibleName.value;
      index = afterName;
    }
  }

  while (true) {
    index = skipWhitespace(line, index);
    if (line[index] === '}') {return { labels, ...(metricName === undefined ? {} : { metricName }), next: index + 1 };}
    if (line[index] === ',') {
      index += 1;
      continue;
    }
    const name = readIdentifier(line, index);
    index = skipWhitespace(line, name.next);
    if (line[index] !== '=') {throw new Error(`Expected '=' after label ${JSON.stringify(name.value)}`);}
    index = skipWhitespace(line, index + 1);
    const value = readEscapedString(line, index);
    labels.push({ name: name.value, value: value.value });
    index = skipWhitespace(line, value.next);
    if (line[index] === ',') {index += 1;}
    else if (line[index] !== '}') {throw new Error("Expected ',' or '}' after a label value");}
  }
}

function parseValue(value: string): number {
  if (/^nan$/iu.test(value)) {return Number.NaN;}
  if (/^[+-]?inf(?:inity)?$/iu.test(value)) {
    return value.startsWith('-') ? -Infinity : Infinity;
  }
  if (!/^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?$/u.test(value)) {
    throw new Error(`Invalid sample value ${JSON.stringify(value)}`);
  }
  return Number(value);
}

function parseTimestamp(value: string, unit: 'milliseconds' | 'seconds'): number {
  if (unit === 'milliseconds') {
    if (!/^[+-]?\d+$/u.test(value)) {throw new Error(`Invalid timestamp ${JSON.stringify(value)}`);}
    const timestamp = Number(value);
    if (!Number.isSafeInteger(timestamp)) {throw new Error('Timestamp is outside the safe millisecond range');}
    return timestamp;
  }
  if (!/^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?$/u.test(value)) {
    throw new Error(`Invalid timestamp ${JSON.stringify(value)}`);
  }
  const timestamp = Math.round(Number(value) * 1_000);
  if (!Number.isSafeInteger(timestamp)) {throw new Error('Timestamp is outside the safe millisecond range');}
  return timestamp;
}

function parseExemplar(
  line: string,
  offset: number,
  lineNumber: number,
  seriesLabels: readonly Label[],
  sampleTimestamp: number,
  timestampUnit: 'milliseconds' | 'seconds',
  escapingScheme: MetricNameEscapingScheme,
  validationScheme: MetricNameValidationScheme,
): Exemplar {
  let index = skipWhitespace(line, offset);
  if (line[index] !== '{') {throw new Error('Expected exemplar labels after the sample value');}
  const parsedLabels = readLabels(line, index);
  if (parsedLabels.metricName !== undefined) {
    throw new Error('Exemplar labels must not contain a metric name');
  }
  index = skipWhitespace(line, parsedLabels.next);
  const valueStart = index;
  while (index < line.length && !isWhitespace(line[index])) {index += 1;}
  if (valueStart === index) {throw new Error('Expected an exemplar value');}
  const value = parseValue(line.slice(valueStart, index));
  index = skipWhitespace(line, index);
  let timestamp = sampleTimestamp;
  if (index < line.length) {
    const timestampStart = index;
    while (index < line.length && !isWhitespace(line[index])) {index += 1;}
    timestamp = parseTimestamp(line.slice(timestampStart, index), timestampUnit);
    index = skipWhitespace(line, index);
  }
  if (index < line.length) {throw new Error('Unexpected text after the exemplar timestamp');}
  try {
    return createExemplar({
      seriesLabels: normalizeLabels(seriesLabels, validationScheme),
      labels: normalizeLabels(decodeLabelNames(parsedLabels.labels, escapingScheme), validationScheme),
      value,
      timestamp,
    });
  } catch (error) {
    throw new ExpositionParseError((error as Error).message, lineNumber);
  }
}

function parseSampleLine(
  line: string,
  lineNumber: number,
  timestamp: number,
  timestampUnit: 'milliseconds' | 'seconds',
  escapingScheme: MetricNameEscapingScheme,
  honorTimestamps: boolean,
  requireSampleTimestamp: boolean,
  validationScheme: MetricNameValidationScheme,
  metadata: ReadonlyMap<string, Readonly<{ type?: MetricType }>>,
): Readonly<{ sample: FloatSample; timestampWasExplicit: boolean; exemplar?: Exemplar }> {
  try {
    let index = skipWhitespace(line, 0);
    let metricName: string;
    let labels: Label[] = [];

    if (line[index] === '{') {
      const parsed = readLabels(line, index);
      if (!parsed.metricName) {throw new Error('A quoted metric name is required inside braces');}
      metricName = decodeEscapedName(parsed.metricName, escapingScheme);
      labels = decodeLabelNames(parsed.labels, escapingScheme);
      index = parsed.next;
    } else {
      const name = readIdentifier(line, index);
      metricName = decodeEscapedName(name.value, escapingScheme);
      index = name.next;
      if (line[index] === '{') {
        const parsed = readLabels(line, index);
        labels = decodeLabelNames(parsed.labels, escapingScheme);
        if (parsed.metricName !== undefined) {throw new Error('Metric name cannot be repeated inside labels');}
        index = parsed.next;
      }
    }

    validateMetricName(metricName, validationScheme);
    if (labels.some(({ name }) => name === '__name__')) {
      throw new Error('The __name__ label is supplied by the metric name');
    }
    index = skipWhitespace(line, index);
    const valueStart = index;
    while (index < line.length && !isWhitespace(line[index])) {index += 1;}
    if (valueStart === index) {throw new Error('Expected a sample value');}
    const value = parseValue(line.slice(valueStart, index));

    index = skipWhitespace(line, index);
    let sampleTimestamp = timestamp;
    let timestampWasExplicit = false;
    if (index < line.length) {
      if (line[index] !== '#') {
        const timestampStart = index;
        while (index < line.length && !isWhitespace(line[index])) {index += 1;}
        const parsedTimestamp = parseTimestamp(line.slice(timestampStart, index), timestampUnit);
        if (honorTimestamps) {sampleTimestamp = parsedTimestamp;}
        timestampWasExplicit = true;
        index = skipWhitespace(line, index);
      }
    }
    if (requireSampleTimestamp && !timestampWasExplicit) {throw new Error('A sample timestamp is required');}

    // Like Prometheus 3, write histogram `le` and summary `quantile` values in one float format.
    const floatLabel = floatLabelForSeries(metricName, (name) => metadata.get(name)?.type);
    const sampleLabels = normalizeLabels(
      [{ name: '__name__', value: metricName }, ...normalizeFloatLabel(labels, floatLabel)],
      validationScheme,
    );
    const sample = createSample({
      labels: sampleLabels,
      timestamp: sampleTimestamp,
      value,
    });
    if (index < line.length) {
      if (line[index] !== '#') {throw new Error('Unexpected text after the sample timestamp');}
      const exemplar = parseExemplar(
        line,
        index + 1,
        lineNumber,
        sampleLabels,
        sampleTimestamp,
        timestampUnit,
        escapingScheme,
        validationScheme,
      );
      return Object.freeze({ sample, timestampWasExplicit, exemplar });
    }
    return Object.freeze({ sample, timestampWasExplicit });
  } catch (error) {
    throw new ExpositionParseError((error as Error).message, lineNumber);
  }
}

export function parsePrometheusText(text: string, options: PrometheusTextOptions): FloatSample[] {
  return [...parsePrometheusTextWithMetadata(text, options).samples];
}

function parseMetricType(value: string, lineNumber: number): MetricType {
  if (value === 'untyped') {return 'unknown';}
  if (value === 'unknown' || value === 'counter' || value === 'gauge' || value === 'histogram'
    || value === 'gaugehistogram' || value === 'summary' || value === 'info' || value === 'stateset') {return value;}
  throw new ExpositionParseError('Unsupported metric type ' + JSON.stringify(value), lineNumber);
}

function unescapeHelp(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character !== '\\') {
      result += character;
      continue;
    }
    const escaped = value[index + 1];
    if (escaped === 'n') {result += '\n';}
    else if (escaped === '\\') {result += '\\';}
    else {
      result += '\\';
      if (escaped !== undefined) {
        result += escaped;
        index += 1;
      }
      continue;
    }
    index += 1;
  }
  return result;
}

function readMetadataDirective(
  line: string,
  lineNumber: number,
  escapingScheme: MetricNameEscapingScheme,
  validationScheme: MetricNameValidationScheme,
): Readonly<{ name: string; field: 'type' | 'help' | 'unit'; value: string }> | undefined {
  const source = line.trimStart();
  let index = skipWhitespace(source, 1);
  const directiveStart = index;
  while (index < source.length && !isWhitespace(source[index])) {index += 1;}
  const directive = source.slice(directiveStart, index);
  if (directive !== 'HELP' && directive !== 'TYPE' && directive !== 'UNIT') {return undefined;}
  index = skipWhitespace(source, index);
  if (index === source.length) {throw new ExpositionParseError(`${directive} requires a metric family name`, lineNumber);}
  let name: string;
  let rawValue: string;
  try {
    const parsedName = readIdentifier(source, index);
    name = decodeEscapedName(parsedName.value, escapingScheme);
    if (!name) {throw new TypeError('Metric metadata requires a metric family name');}
    validateMetricName(name, validationScheme);
    index = skipWhitespace(source, parsedName.next);
    rawValue = source.slice(index);
  } catch (error) {
    throw new ExpositionParseError((error as Error).message, lineNumber);
  }
  if (directive === 'TYPE') {
    if (!rawValue || /\s/u.test(rawValue)) {throw new ExpositionParseError('TYPE requires one metric type', lineNumber);}
    return Object.freeze({ name, field: 'type', value: parseMetricType(rawValue, lineNumber) });
  }
  if (directive === 'UNIT') {
    if (!rawValue || /\s/u.test(rawValue)) {throw new ExpositionParseError('UNIT requires one unit name', lineNumber);}
    return Object.freeze({ name, field: 'unit', value: rawValue });
  }
  return Object.freeze({ name, field: 'help', value: unescapeHelp(rawValue) });
}

type PrometheusTextMetadataFields = { type?: MetricType; help?: string; unit?: string };
type PrometheusTextParseState = {
  samples: FloatSample[];
  sampleLines: number[];
  exemplars: Exemplar[];
  explicitTimestampSeries: Set<string>;
  metadata: Map<string, PrometheusTextMetadataFields>;
  endMarkerSeen: boolean;
  lineNumber: number;
};

function applyMetadataDirective(
  line: string,
  lineNumber: number,
  escapingScheme: MetricNameEscapingScheme,
  validationScheme: MetricNameValidationScheme,
  metadata: Map<string, PrometheusTextMetadataFields>,
): void {
  const directive = readMetadataDirective(line, lineNumber, escapingScheme, validationScheme);
  if (!directive) {return;}
  const entry = metadata.get(directive.name) ?? {};
  if (directive.field === 'type') {entry.type = directive.value as MetricType;}
  else if (directive.field === 'help') {entry.help = directive.value;}
  else {entry.unit = directive.value;}
  metadata.set(directive.name, entry);
}

function* parsePrometheusTextLines(
  text: CooperativeTextInput,
  options: PrometheusTextOptions,
  state: PrometheusTextParseState,
  escapingScheme: MetricNameEscapingScheme,
  validationScheme: MetricNameValidationScheme,
): Generator<boolean, void, void> {
  for (const sourceLine of scanTextLines(text)) {
    if (sourceLine === undefined) {
      yield true;
      continue;
    }
    processPrometheusTextLine(
      sourceLine, options, state, escapingScheme, validationScheme,
    );
  }
}

function processPrometheusTextLine(
  sourceLine: string,
  options: PrometheusTextOptions,
  state: PrometheusTextParseState,
  escapingScheme: MetricNameEscapingScheme,
  validationScheme: MetricNameValidationScheme,
): void {
  state.lineNumber += 1;
  const line = sourceLine.endsWith('\r') ? sourceLine.slice(0, -1) : sourceLine;
  const trimmed = line.trimStart();
  if (!trimmed) {return;}
  if (state.endMarkerSeen) {
    throw new ExpositionParseError(
      'No exposition data may follow # EOF', state.lineNumber,
    );
  }
  if (options.requireEndMarker && trimmed.trimEnd() === '# EOF') {
    state.endMarkerSeen = true;
    return;
  }
  if (trimmed.startsWith('#')) {
    applyMetadataDirective(
      line, state.lineNumber, escapingScheme, validationScheme, state.metadata,
    );
    return;
  }
  const parsed = parseSampleLine(
    line, state.lineNumber, options.timestamp,
    options.timestampUnit ?? 'milliseconds', escapingScheme,
    options.honorTimestamps ?? true, options.requireSampleTimestamps ?? false,
    validationScheme, state.metadata,
  );
  state.samples.push(parsed.sample);
  if (parsed.timestampWasExplicit) {
    state.explicitTimestampSeries.add(labelsFingerprint(parsed.sample.labels));
  }
  state.sampleLines.push(state.lineNumber);
  if (parsed.exemplar) {state.exemplars.push(parsed.exemplar);}
}

function initialTextState(): PrometheusTextParseState {
  return {
    samples: [], sampleLines: [], exemplars: [],
    explicitTimestampSeries: new Set(),
    metadata: new Map(), endMarkerSeen: false, lineNumber: 0,
  };
}

function textMetadata(
  state: PrometheusTextParseState,
): readonly MetricMetadata[] {
  return Object.freeze([...state.metadata].map(([metricFamilyName, fields]) =>
    createMetricMetadata({
      metricFamilyName, type: fields.type ?? 'unknown',
      help: fields.help ?? '', unit: fields.unit ?? '',
    })));
}

export async function parsePrometheusTextStream(
  input: AsyncIterable<string | Uint8Array>,
  options: PrometheusTextOptions,
  sink: ExpositionStreamSink,
  signal?: AbortSignal,
): Promise<readonly MetricMetadata[]> {
  if (!Number.isSafeInteger(options.timestamp)) {
    throw new TypeError('Default timestamp must be safe integer milliseconds');
  }
  const state = initialTextState();
  for await (const line of scanTextLinesAsync(input, signal)) {
    processPrometheusTextLine(
      line, options, state, options.metricNameEscapingScheme ?? 'allow-utf-8',
      options.metricNameValidationScheme ?? 'utf8',
    );
    for (const sample of state.samples) {sink.sample(sample, state.lineNumber);}
    for (const exemplar of state.exemplars) {
      sink.exemplar(exemplar, state.lineNumber);
    }
    state.samples.length = 0;
    state.sampleLines.length = 0;
    state.exemplars.length = 0;
    state.explicitTimestampSeries.clear();
  }
  if (options.requireEndMarker && !state.endMarkerSeen) {
    throw new ExpositionParseError(
      'OpenMetrics exposition must end with # EOF', state.lineNumber,
    );
  }
  return textMetadata(state);
}


function* parsePrometheusTextWithMetadataSteps(
  text: CooperativeTextInput,
  options: PrometheusTextOptions,
): Generator<boolean, ParsedPrometheusText, void> {
  if (!Number.isSafeInteger(options.timestamp)) {throw new TypeError('Default timestamp must be safe integer milliseconds');}
  const state = initialTextState();
  const validationScheme = options.metricNameValidationScheme ?? 'utf8';
  const escapingScheme = options.metricNameEscapingScheme ?? 'allow-utf-8';
  yield* parsePrometheusTextLines(text, options, state, escapingScheme, validationScheme);
  if (options.requireEndMarker && !state.endMarkerSeen) {
    throw new ExpositionParseError('OpenMetrics exposition must end with # EOF', state.lineNumber);
  }
  const parsedMetadata: MetricMetadata[] = [];
  let work = 0;
  for (const [metricFamilyName, fields] of state.metadata) {
    parsedMetadata.push(createMetricMetadata({
      metricFamilyName,
      type: fields.type ?? 'unknown',
      help: fields.help ?? '',
      unit: fields.unit ?? '',
    }));
    if (++work % 1_024 === 0) {yield true;}
  }
  const parsedSamples = options.parseStartTimestamps
    ? yield* attachCreatedTimestampsSteps(state.samples, state.sampleLines, state.exemplars, parsedMetadata)
    : state.samples;
  const parsedExplicitTimestampSeries: string[] = [];
  for (const fingerprint of state.explicitTimestampSeries) {
    parsedExplicitTimestampSeries.push(fingerprint);
    if (++work % 1_024 === 0) {yield true;}
  }
  return Object.freeze({
    samples: Object.freeze(parsedSamples),
    exemplars: Object.freeze(state.exemplars),
    metadata: Object.freeze(parsedMetadata),
    explicitTimestampSeries: Object.freeze(parsedExplicitTimestampSeries),
  });
}

export function parsePrometheusTextWithMetadata(text: string, options: PrometheusTextOptions): ParsedPrometheusText {
  return consumeCooperativeStepsSync(parsePrometheusTextWithMetadataSteps(text, options));
}

export async function parsePrometheusTextWithMetadataAsync(
  text: string | Uint8Array,
  options: PrometheusTextOptions,
  signal?: AbortSignal,
): Promise<ParsedPrometheusText> {
  const input = typeof text === 'string' ? text : await decodeUtf8Cooperatively(text, signal);
  return consumeCooperativeStepsAsync(
    parsePrometheusTextWithMetadataSteps(input, options),
    signal,
    'Prometheus text parsing was cancelled',
  );
}
