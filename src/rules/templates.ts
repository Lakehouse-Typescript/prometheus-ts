import {
  createEngine,
  type ArgType,
  type TemplateFunc,
} from '@promptctl/go-template-js';
import type { PromQLQueryEngine } from '../promql/engine.js';
import type { PromQLVector } from '../promql/ast.js';
import { isNativeHistogramSample } from '../model/sample.js';
import { isIP } from 'node:net';
import { compilePrometheusRegex } from '../util/prometheus-regex.js';
import { parseDuration } from '../util/duration.js';
import {
  formatTemplatePrintf,
  formatTemplateValue,
  formatValueActions,
} from './template-number-format.js';

export type AlertTemplateData = Readonly<{
  Labels: Readonly<Record<string, string>>;
  ExternalLabels: Readonly<Record<string, string>>;
  ExternalURL: string;
  Value: unknown;
}>;

export type PrometheusTemplateSample = Readonly<{
  Labels: Readonly<Record<string, string>>;
  Value: unknown;
}>;

class MissingTemplateQuery extends Error {
  constructor(readonly query: string) {
    super('Template query result is not available yet');
    this.name = 'MissingTemplateQuery';
  }
}

function templateFunc(
  argTypes: readonly ArgType[],
  kind: 'exact' | 'variadic',
  fn: (...args: unknown[]) => unknown,
): TemplateFunc {
  return {
    fn,
    argTypes,
    arity: kind === 'variadic' ? { kind } : { kind: 'exact' },
  };
}

function asStringMap(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected a template sample with a label map');
  }
  return value as Readonly<Record<string, string>>;
}

export function zeroValueStringMap(value: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const target = { ...value };
  return new Proxy(target, {
    has(record, property) {
      return typeof property === 'string' || Reflect.has(record, property);
    },
    get(record, property, receiver) {
      if (typeof property !== 'string') {return Reflect.get(record, property, receiver);}
      return Object.hasOwn(record, property) ? record[property] : '';
    },
  });
}

function parseTemplateNumber(value: unknown): number {
  if (typeof value === 'number') {return value;}
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0) {
    throw new TypeError('Expected a number or numeric string');
  }
  if (value === 'Inf' || value === '+Inf') {return Number.POSITIVE_INFINITY;}
  if (value === '-Inf') {return Number.NEGATIVE_INFINITY;}
  if (value === 'NaN') {return Number.NaN;}
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {throw new TypeError('Expected a number or numeric string');}
  return parsed;
}

function specialNumber(value: number): string | undefined {
  if (Number.isNaN(value)) {return 'NaN';}
  if (value === Number.POSITIVE_INFINITY) {return '+Inf';}
  if (value === Number.NEGATIVE_INFINITY) {return '-Inf';}
  return undefined;
}

function trimDecimalZeros(value: string): string {
  if (!value.includes('.')) {return value;}
  return value.replace(/0+$/u, '').replace(/\.$/u, '');
}

function formatSignificant(value: number, digits = 4): string {
  const special = specialNumber(value);
  if (special !== undefined) {return special;}
  if (value === 0) {return '0';}
  const exponent = Math.floor(Math.log10(Math.abs(value)));
  if (exponent < -4 || exponent >= digits) {
    const mantissa = trimDecimalZeros(value.toExponential(digits - 1).split('e')[0]!);
    const sign = exponent >= 0 ? '+' : '-';
    return mantissa + 'e' + sign + String(Math.abs(exponent)).padStart(2, '0');
  }
  return trimDecimalZeros(value.toFixed(Math.max(0, digits - 1 - exponent)));
}

function humanizeMetric(value: number, base: 1000 | 1024): string {
  const special = specialNumber(value);
  if (special !== undefined) {return special;}
  if (base === 1024 && Math.abs(value) <= 1) {return formatSignificant(value);}
  const larger = base === 1000
    ? ['', 'k', 'M', 'G', 'T', 'P', 'E', 'Z', 'Y']
    : ['', 'ki', 'Mi', 'Gi', 'Ti', 'Pi', 'Ei', 'Zi', 'Yi'];
  const smaller = ['', 'm', 'u', 'n', 'p', 'f', 'a', 'z', 'y'];
  let scaled = value;
  let suffix = '';
  if (Math.abs(scaled) >= 1) {
    for (let index = 1; index < larger.length && Math.abs(scaled) >= base; index += 1) {
      scaled /= base;
      suffix = larger[index]!;
    }
  } else if (base === 1000 && scaled !== 0) {
    for (let index = 1; index < smaller.length && Math.abs(scaled) < 1; index += 1) {
      scaled *= 1_000;
      suffix = smaller[index]!;
    }
  }
  return formatSignificant(scaled) + suffix;
}

function humanizeDuration(seconds: number): string {
  const special = specialNumber(seconds);
  if (special !== undefined) {return special;}
  if (seconds === 0) {return '0s';}
  const sign = seconds < 0 ? '-' : '';
  let remaining = Math.abs(seconds);
  if (remaining < 1) {
    if (remaining >= 1e-3) {return sign + formatSignificant(remaining * 1_000) + 'ms';}
    if (remaining >= 1e-6) {return sign + formatSignificant(remaining * 1_000_000) + 'us';}
    return sign + formatSignificant(remaining * 1_000_000_000) + 'ns';
  }
  const parts: string[] = [];
  for (const [unit, secondsPerUnit] of [
    ['y', 31_536_000], ['d', 86_400], ['h', 3_600], ['m', 60],
  ] as const) {
    const amount = Math.floor(remaining / secondsPerUnit);
    if (amount > 0) {
      parts.push(String(amount) + unit);
      remaining -= amount * secondsPerUnit;
    }
  }
  if (parts.length === 0) {return sign + formatSignificant(remaining) + 's';}
  parts.push(formatSignificant(remaining) + 's');
  return sign + parts.join(' ');
}

function formatGoTime(date: Date, layout = '2006-01-02 15:04:05 -0700 MST'): string {
  if (Number.isNaN(date.getTime())) {throw new RangeError('Timestamp is outside the supported date range');}
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const month = date.getUTCMonth();
  const weekday = date.getUTCDay();
  const replacements: Readonly<Record<string, string>> = {
    'January': months[month]!,
    'Jan': months[month]!.slice(0, 3),
    'Monday': weekdays[weekday]!,
    'Mon': weekdays[weekday]!.slice(0, 3),
    '2006': String(date.getUTCFullYear()).padStart(4, '0'),
    '06': String(date.getUTCFullYear() % 100).padStart(2, '0'),
    '01': String(month + 1).padStart(2, '0'),
    '02': String(date.getUTCDate()).padStart(2, '0'),
    '_2': String(date.getUTCDate()).padStart(2, ' '),
    '2': String(date.getUTCDate()),
    '15': String(date.getUTCHours()).padStart(2, '0'),
    '03': String((date.getUTCHours() % 12) || 12).padStart(2, '0'),
    '04': String(date.getUTCMinutes()).padStart(2, '0'),
    '05': String(date.getUTCSeconds()).padStart(2, '0'),
    '.000000000': String(date.getUTCMilliseconds()).padStart(3, '0') + '000000',
    '.000000': String(date.getUTCMilliseconds()).padStart(3, '0') + '000',
    '.000': String(date.getUTCMilliseconds()).padStart(3, '0'),
    '.999999999': String(date.getUTCMilliseconds()).padStart(3, '0').replace(/0+$/u, ''),
    '.999999': String(date.getUTCMilliseconds()).padStart(3, '0').replace(/0+$/u, ''),
    '.999': String(date.getUTCMilliseconds()).padStart(3, '0').replace(/0+$/u, ''),
    'MST': 'UTC',
    'Z07:00': 'Z',
    '-07:00': '+00:00',
    'Z0700': 'Z',
    '-0700': '+0000',
    'Z07': 'Z',
    '-07': '+00',
    'PM': date.getUTCHours() >= 12 ? 'PM' : 'AM',
    'pm': date.getUTCHours() >= 12 ? 'pm' : 'am',
    '3': String((date.getUTCHours() % 12) || 12),
    '4': String(date.getUTCMinutes()),
    '5': String(date.getUTCSeconds()),
  };
  const tokens = Object.keys(replacements).sort((left, right) => right.length - left.length);
  const tokenPattern = new RegExp(tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'gu');
  return layout.replace(tokenPattern, (token) => replacements[token]!);
}

class TemplateDuration {
  readonly String: string;
  readonly nanoseconds: bigint;

  constructor(seconds: number) {
    if (!Number.isFinite(seconds)) {throw new RangeError('Duration must be finite');}
    this.nanoseconds = BigInt(Math.trunc(seconds * 1_000_000_000));
    this.String = formatGoDuration(this.nanoseconds);
  }

  toString(): string {
    return this.String;
  }

  Nanoseconds(): bigint {
    return this.nanoseconds;
  }

  Seconds(): number {
    return Number(this.nanoseconds) / 1_000_000_000;
  }
}

function formatGoDuration(nanoseconds: bigint): string {
  if (nanoseconds === 0n) {return '0s';}
  const sign = nanoseconds < 0n ? '-' : '';
  let remaining = nanoseconds < 0n ? -nanoseconds : nanoseconds;
  if (remaining < 1_000n) {return sign + String(remaining) + 'ns';}
  if (remaining < 1_000_000n) {return sign + trimDecimalZeros((Number(remaining) / 1_000).toFixed(3)) + 'µs';}
  if (remaining < 1_000_000_000n) {return sign + trimDecimalZeros((Number(remaining) / 1_000_000).toFixed(6)) + 'ms';}
  const hours = remaining / 3_600_000_000_000n;
  remaining %= 3_600_000_000_000n;
  const minutes = remaining / 60_000_000_000n;
  remaining %= 60_000_000_000n;
  const wholeSeconds = remaining / 1_000_000_000n;
  const fraction = remaining % 1_000_000_000n;
  const seconds = String(wholeSeconds) + (fraction === 0n ? '' : '.' + String(fraction).padStart(9, '0').replace(/0+$/u, '')) + 's';
  if (hours > 0n) {return sign + String(hours) + 'h' + String(minutes) + 'm' + seconds;}
  if (minutes > 0n) {return sign + String(minutes) + 'm' + seconds;}
  return sign + seconds;
}

class TemplateTime {
  readonly String: string;

  constructor(readonly date: Date) {
    this.String = formatGoTime(date);
  }

  toString(): string {
    return this.String;
  }

  Format(layout: string): string {
    return formatGoTime(this.date, layout);
  }

  Add(duration: TemplateDuration): TemplateTime {
    return new TemplateTime(new Date(this.date.getTime() + duration.Seconds() * 1_000));
  }

  Unix(): number {
    return Math.floor(this.date.getTime() / 1_000);
  }

  UnixMilli(): number {
    return this.date.getTime();
  }
}

function expandRegexReplacement(replacement: string, matcher: ReturnType<ReturnType<typeof compilePrometheusRegex>['matcher']>): string {
  let output = '';
  for (let index = 0; index < replacement.length;) {
    if (replacement[index] !== '$') {
      output += replacement[index];
      index += 1;
      continue;
    }
    if (replacement[index + 1] === '$') {
      output += '$';
      index += 2;
      continue;
    }
    let group: string | undefined;
    let next = index + 1;
    if (replacement[next] === '{') {
      const end = replacement.indexOf('}', next + 1);
      if (end >= 0) {
        group = replacement.slice(next + 1, end);
        next = end + 1;
      }
    } else {
      group = replacement.slice(next).match(/^[A-Za-z0-9_]+/u)?.[0];
      if (group) {next += group.length;}
    }
    if (!group) {
      output += '$';
      index += 1;
      continue;
    }
    output += matcher.group(/^\d+$/u.test(group) ? Number(group) : group) ?? '';
    index = next;
  }
  return output;
}

function replaceAllPrometheusRegex(pattern: string, replacement: string, input: string): string {
  const matcher = compilePrometheusRegex(pattern).matcher(input);
  let output = '';
  let appended = 0;
  let searchFrom = 0;
  while (matcher.find(searchFrom)) {
    const start = matcher.start();
    const end = matcher.end();
    output += input.slice(appended, start) + expandRegexReplacement(replacement, matcher);
    appended = end;
    searchFrom = end > start ? end : end + 1;
    if (searchFrom > input.length) {break;}
  }
  return output + input.slice(appended);
}

function stripPort(value: string): string {
  const bracketed = value.match(/^\[([^\]]+)\]:(.*)$/u);
  if (bracketed?.[1] !== undefined) {return bracketed[1];}
  const lastColon = value.lastIndexOf(':');
  if (lastColon <= 0 || value.slice(0, lastColon).includes(':')) {return value;}
  return value.slice(0, lastColon);
}

function stripDomain(value: string): string {
  let host = value;
  let port = '';
  const bracketed = value.match(/^\[([^\]]+)\]:(.*)$/u);
  if (bracketed?.[1] !== undefined) {
    host = bracketed[1];
    port = bracketed[2]!;
  } else {
    const lastColon = value.lastIndexOf(':');
    if (lastColon > 0 && !value.slice(0, lastColon).includes(':')) {
      host = value.slice(0, lastColon);
      port = value.slice(lastColon + 1);
    }
  }
  if (isIP(host) !== 0) {return value;}
  const shortHost = host.split('.')[0]!;
  if (!port) {return shortHost;}
  return shortHost + ':' + port;
}

function queryEscape(value: string): string {
  return encodeURIComponent(value)
    .replaceAll('%20', '+')
    .replaceAll('!', '%21')
    .replaceAll("'", '%27')
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll('*', '%2A');
}

export function createPrometheusTemplateFunctions(
  queryCache: ReadonlyMap<string, readonly PrometheusTemplateSample[]>,
  timestamp: number,
  externalUrl: string,
): Readonly<Record<string, TemplateFunc>> {
  return {
    printf: templateFunc(
      ['string', 'value'], 'variadic', (format, ...values) => {
        if (typeof format !== 'string') {
          throw new TypeError('printf expects a format string');
        }
        return formatTemplatePrintf(format, ...values);
      },
    ),
    formatAlertValue: templateFunc(['value'], 'exact', formatTemplateValue),
    query: templateFunc(['string'], 'exact', (query) => {
      if (typeof query !== 'string') {throw new TypeError('query expects a PromQL string');}
      if (!queryCache.has(query)) {throw new MissingTemplateQuery(query);}
      return queryCache.get(query)!;
    }),
    first: templateFunc(['list'], 'exact', (samples) => {
      if (!Array.isArray(samples) || samples.length === 0) {throw new TypeError('first() called on vector with no elements');}
      return samples[0];
    }),
    label: templateFunc(['string', 'dict'], 'exact', (name, sample) => {
      if (typeof name !== 'string' || typeof sample !== 'object' || sample === null || !('Labels' in sample)) {
        throw new TypeError('label expects a label name and a template sample');
      }
      return asStringMap(sample.Labels)[name] ?? '';
    }),
    value: templateFunc(['dict'], 'exact', (sample) => {
      if (typeof sample !== 'object' || sample === null || !('Value' in sample)) {throw new TypeError('value expects a template sample');}
      return sample.Value;
    }),
    strvalue: templateFunc(['dict'], 'exact', (sample) => {
      if (typeof sample !== 'object' || sample === null || !('Labels' in sample)) {throw new TypeError('strvalue expects a template sample');}
      return asStringMap(sample.Labels)['__value__'] ?? '';
    }),
    args: templateFunc(['value'], 'variadic', (...values) => Object.fromEntries(values.map((value, index) => ['arg' + index, value]))),
    reReplaceAll: templateFunc(['string', 'string', 'string'], 'exact', (pattern, replacement, input) => {
      if (typeof pattern !== 'string' || typeof replacement !== 'string' || typeof input !== 'string') {throw new TypeError('reReplaceAll expects three strings');}
      return replaceAllPrometheusRegex(pattern, replacement, input);
    }),
    safeHtml: templateFunc(['string'], 'exact', (value) => value),
    match: templateFunc(['string', 'string'], 'exact', (pattern, value) => {
      if (typeof pattern !== 'string' || typeof value !== 'string') {throw new TypeError('match expects two strings');}
      return compilePrometheusRegex(pattern).matcher(value).find();
    }),
    title: templateFunc(['string'], 'exact', (value) => {
      if (typeof value !== 'string') {throw new TypeError('title expects a string');}
      return value.replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (_match, prefix: string, letter: string) => prefix + letter.toLocaleUpperCase('en-US'));
    }),
    toUpper: templateFunc(['string'], 'exact', (value) => typeof value === 'string' ? value.toLocaleUpperCase('en-US') : String(value)),
    toLower: templateFunc(['string'], 'exact', (value) => typeof value === 'string' ? value.toLocaleLowerCase('en-US') : String(value)),
    graphLink: templateFunc(['string'], 'exact', (expression) => '/graph?g0.expr=' + queryEscape(String(expression)) + '&g0.tab=0'),
    tableLink: templateFunc(['string'], 'exact', (expression) => '/graph?g0.expr=' + queryEscape(String(expression)) + '&g0.tab=1'),
    sortByLabel: templateFunc(['string', 'list'], 'exact', (label, samples) => {
      if (typeof label !== 'string' || !Array.isArray(samples)) {throw new TypeError('sortByLabel expects a label and sample list');}
      return samples.map((sample, index) => ({ sample, index, value: typeof sample === 'object' && sample !== null && 'Labels' in sample
        ? asStringMap(sample.Labels)[label] ?? ''
        : '' }))
        .sort((left, right) => {
          if (left.value < right.value) { return -1; }
          if (left.value > right.value) { return 1; }
          return left.index - right.index;
        })
        .map(({ sample }) => sample);
    }),
    stripPort: templateFunc(['string'], 'exact', (value) => typeof value === 'string' ? stripPort(value) : String(value)),
    stripDomain: templateFunc(['string'], 'exact', (value) => typeof value === 'string' ? stripDomain(value) : String(value)),
    humanize: templateFunc(['value'], 'exact', (value) => humanizeMetric(parseTemplateNumber(value), 1000)),
    humanize1024: templateFunc(['value'], 'exact', (value) => humanizeMetric(parseTemplateNumber(value), 1024)),
    humanizeDuration: templateFunc(['value'], 'exact', (value) => humanizeDuration(parseTemplateNumber(value))),
    humanizePercentage: templateFunc(['value'], 'exact', (value) => formatSignificant(parseTemplateNumber(value) * 100) + '%'),
    humanizeTimestamp: templateFunc(['value'], 'exact', (value) => formatGoTime(new Date(parseTemplateNumber(value) * 1_000))),
    toTime: templateFunc(['value'], 'exact', (value) => new TemplateTime(new Date(parseTemplateNumber(value) * 1_000))),
    toDuration: templateFunc(['value'], 'exact', (value) => new TemplateDuration(parseTemplateNumber(value))),
    now: templateFunc([], 'exact', () => timestamp / 1_000),
    pathPrefix: templateFunc([], 'exact', () => {
      try { return new URL(externalUrl).pathname; } catch { return ''; }
    }),
    externalURL: templateFunc([], 'exact', () => externalUrl),
    parseDuration: templateFunc(['string'], 'exact', (duration) => {
      if (typeof duration !== 'string') {throw new TypeError('parseDuration expects a string');}
      const negative = duration.startsWith('-');
      const positive = duration.startsWith('+');
      const magnitude = negative || positive ? duration.slice(1) : duration;
      const milliseconds = parseDuration(magnitude);
      return (negative ? -milliseconds : milliseconds) / 1_000;
    }),
    urlQueryEscape: templateFunc(['string'], 'exact', (value) => queryEscape(String(value))),
  };
}

export function missingTemplateQueryFrom(error: unknown): MissingTemplateQuery | undefined {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    if (current instanceof MissingTemplateQuery) {return current;}
    visited.add(current);
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

export function prometheusVectorSamples(value: unknown): readonly PrometheusTemplateSample[] {
  if (typeof value !== 'object' || value === null || !('kind' in value) || value.kind !== 'vector') {
    throw new TypeError('query template function must return an instant vector');
  }
  const vector = value as PromQLVector;
  return vector.samples.map((sample) => ({
    Labels: zeroValueStringMap(Object.fromEntries(sample.labels.map(({ name, value: labelValue }) => [name, labelValue]))),
    Value: isNativeHistogramSample(sample) ? sample.histogram : sample.value,
  }));
}

async function evaluateMissingTemplateQuery(
  missingQuery: MissingTemplateQuery,
  timestamp: number,
  queryEngine: PromQLQueryEngine,
  queryCache: Map<string, readonly PrometheusTemplateSample[]>,
  queryResultLeases: Array<() => void>,
): Promise<void> {
  let releaseResultLease: (() => void) | undefined;
  try {
    const result = await queryEngine.evaluateAsync(missingQuery.query, timestamp, {
      logQuery: false,
      onInstantResultLease: (release) => { releaseResultLease = release; },
    });
    queryCache.set(missingQuery.query, prometheusVectorSamples(result));
    if (releaseResultLease) {
      queryResultLeases.push(releaseResultLease);
      releaseResultLease = undefined;
    }
  } finally {
    releaseResultLease?.();
  }
}

export async function expandAlertTemplate(
  source: string,
  data: AlertTemplateData,
  timestamp: number,
  queryEngine: PromQLQueryEngine,
): Promise<string> {
  const queryCache = new Map<string, readonly PrometheusTemplateSample[]>();
  const queryResultLeases: Array<() => void> = [];
  const templateData: AlertTemplateData = {
    ...data,
    Labels: zeroValueStringMap(data.Labels),
    ExternalLabels: zeroValueStringMap(data.ExternalLabels),
  };
  const engine = createEngine<string>({
    fromString: (value) => value,
    missingKey: 'zero',
    funcs: createPrometheusTemplateFunctions(queryCache, timestamp, data.ExternalURL),
  });
  const body = '{{$labels := .Labels}}{{$externalLabels := .ExternalLabels}}{{$externalURL := .ExternalURL}}{{$value := .Value}}' + source;
  const template = engine.parse(formatValueActions(body));
  try {
    while (true) {
      try {
        return template.evaluate(templateData).join('');
      } catch (error) {
        const missingQuery = missingTemplateQueryFrom(error);
        if (!missingQuery) {throw error;}
        await evaluateMissingTemplateQuery(missingQuery, timestamp, queryEngine, queryCache, queryResultLeases);
      }
    }
  } finally {
    for (const release of queryResultLeases) {release();}
  }
}
