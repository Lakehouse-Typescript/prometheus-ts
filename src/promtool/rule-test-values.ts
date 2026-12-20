import {
  createNativeHistogram,
  createPromQLNativeHistogram,
  type FloatNativeHistogram,
  type HistogramSpan,
  type NativeHistogram,
} from '../model/histogram.js';

const maximumInputSamplesPerSeries = 1_000_000;

export function parseFloatValue(value: string, context: string): number {
  if (/^[+]?Inf(?:inity)?$/iu.test(value)) {
    return Number.POSITIVE_INFINITY;
  }
  if (/^-Inf(?:inity)?$/iu.test(value)) {
    return Number.NEGATIVE_INFINITY;
  }
  if (/^NaN$/iu.test(value)) {
    return Number.NaN;
  }
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {
    throw new TypeError(
      `${context} contains invalid number ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

function parseNumberList(value: string, context: string): readonly number[] {
  const trimmed = value.trim();
  if (trimmed === '') {
    return Object.freeze([]);
  }
  return Object.freeze(
    trimmed.split(/\s+/u).map((item) => parseFloatValue(item, context)),
  );
}

function parseInteger(
  value: string | undefined,
  fallback: number,
  context: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!/^[+-]?\d+$/u.test(value)) {
    throw new TypeError(`${context} must be an integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new RangeError(`${context} is outside the safe integer range`);
  }
  return parsed;
}

export function parseHistogram(
  body: string,
  context: string,
  queryResult = false,
): FloatNativeHistogram {
  const content =
    body.startsWith('{{') && body.endsWith('}}')
      ? body.slice(2, -2).trim()
      : body.trim();
  const fields: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  const fieldPattern = /([a-z_]+)\s*:\s*(\[[^\]]*\]|[^\s]+)\s*/giy;
  let offset = 0;
  while (offset < content.length) {
    fieldPattern.lastIndex = offset;
    const match = fieldPattern.exec(content);
    if (!match) {
      throw new TypeError(
        `${context}` +
          ' has invalid native histogram syntax ' +
          'near ' +
          `${JSON.stringify(content.slice(offset))}`,
      );
    }
    const key = match[1]!;
    if (Object.hasOwn(fields, key)) {
      throw new TypeError(
        `${context} repeats native histogram field ${JSON.stringify(key)}`,
      );
    }
    fields[key] = match[2]!.replace(/^\[|\]$/gu, '');
    offset = fieldPattern.lastIndex;
  }
  const allowed = new Set([
    'schema',
    'sum',
    'count',
    'z_bucket',
    'z_bucket_w',
    'buckets',
    'offset',
    'n_buckets',
    'n_offset',
    'counter_reset_hint',
    'custom_values',
  ]);
  const unknown = Object.keys(fields).find((field) => !allowed.has(field));
  if (unknown) {
    throw new TypeError(
      `${context}` +
        ' has unsupported native histogram ' +
        'field ' +
        `${JSON.stringify(unknown)}`,
    );
  }
  const positiveCounts = parseNumberList(
    fields.buckets ?? '',
    `${context}.buckets`,
  );
  const negativeCounts = parseNumberList(
    fields.n_buckets ?? '',
    `${context}.n_buckets`,
  );
  const customValues = parseNumberList(
    fields.custom_values ?? '',
    `${context}.custom_values`,
  );
  const schema = parseInteger(fields.schema, 0, `${context}.schema`);
  const positiveOffset = parseInteger(fields.offset, 0, `${context}.offset`);
  const negativeOffset = parseInteger(
    fields.n_offset,
    0,
    `${context}.n_offset`,
  );
  const hintValue = fields.counter_reset_hint ?? 'unknown';
  const counterResetHint = hintValue === 'not_reset' ? 'no-reset' : hintValue;
  if (!['unknown', 'reset', 'no-reset', 'gauge'].includes(counterResetHint)) {
    throw new TypeError(`${context}.counter_reset_hint is invalid`);
  }
  const zeroCount = parseFloatValue(
    fields.z_bucket ?? '0',
    `${context}.z_bucket`,
  );
  const zeroThreshold = parseFloatValue(
    fields.z_bucket_w ?? '0',
    `${context}.z_bucket_w`,
  );
  const positiveSpans: readonly HistogramSpan[] =
    positiveCounts.length > 0
      ? [{ offset: positiveOffset, length: positiveCounts.length }]
      : [];
  const negativeSpans: readonly HistogramSpan[] =
    negativeCounts.length > 0
      ? [{ offset: negativeOffset, length: negativeCounts.length }]
      : [];
  const input = {
    representation: 'float' as const,
    schema,
    count: parseFloatValue(fields.count ?? '0', `${context}.count`),
    sum: parseFloatValue(fields.sum ?? '0', `${context}.sum`),
    zeroCount,
    zeroThreshold,
    negativeSpans,
    positiveSpans,
    negativeCounts,
    positiveCounts,
    customValues,
    counterResetHint: counterResetHint as
      'unknown' | 'reset' | 'no-reset' | 'gauge',
  };
  const create = queryResult
    ? createPromQLNativeHistogram
    : createNativeHistogram;
  return create(input) as FloatNativeHistogram;
}

export function sameSpan(
  left: readonly HistogramSpan[],
  right: readonly HistogramSpan[],
): boolean {
  return (
    left.length === right.length &&
    left.every((span, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        span.offset === other.offset &&
        span.length === other.length
      );
    })
  );
}

function addHistograms(
  left: NativeHistogram,
  right: NativeHistogram,
  sign: 1 | -1,
  context: string,
  queryResult = false,
): NativeHistogram {
  if (
    left.representation !== 'float' ||
    right.representation !== 'float' ||
    left.schema !== right.schema ||
    left.zeroThreshold !== right.zeroThreshold ||
    !sameSpan(left.negativeSpans, right.negativeSpans) ||
    !sameSpan(left.positiveSpans, right.positiveSpans) ||
    left.customValues.length !== right.customValues.length ||
    left.customValues.some(
      (value, index) => value !== right.customValues[index],
    )
  ) {
    throw new TypeError(
      `${context} histogram expansion requires matching bucket layouts`,
    );
  }
  const create = queryResult
    ? createPromQLNativeHistogram
    : createNativeHistogram;
  return create({
    ...left,
    count: left.count + sign * right.count,
    sum: left.sum + sign * right.sum,
    zeroCount: left.zeroCount + sign * right.zeroCount,
    negativeCounts: left.negativeCounts.map(
      (count, index) => count + sign * right.negativeCounts[index]!,
    ),
    positiveCounts: left.positiveCounts.map(
      (count, index) => count + sign * right.positiveCounts[index]!,
    ),
  });
}

type ValueToken =
  | Readonly<{ kind: 'float'; value: number }>
  | Readonly<{ kind: 'stale' }>
  | Readonly<{ kind: 'missing' }>
  | Readonly<{ kind: 'histogram'; histogram: NativeHistogram }>;

function splitValueTokens(source: string, context: string): readonly string[] {
  const tokens: string[] = [];
  let offset = 0;
  while (offset < source.length) {
    while (/\s/u.test(source[offset] ?? '')) {
      offset += 1;
    }
    if (offset >= source.length) {
      break;
    }
    const start = offset;
    if (source.startsWith('{{', offset)) {
      const end = source.indexOf('}}', offset + 2);
      if (end < 0) {
        throw new TypeError(`${context} contains an unclosed native histogram`);
      }
      offset = end + 2;
      if (source[offset] === '+' || source[offset] === '-') {
        offset += 1;
        if (!source.startsWith('{{', offset)) {
          throw new TypeError(
            `${context} histogram deltas must use native histogram notation`,
          );
        }
        const deltaEnd = source.indexOf('}}', offset + 2);
        if (deltaEnd < 0) {
          throw new TypeError(
            `${context} contains an unclosed native histogram delta`,
          );
        }
        offset = deltaEnd + 2;
      }
      if (source[offset] === 'x') {
        offset += 1;
        while (/\d/u.test(source[offset] ?? '')) {
          offset += 1;
        }
      }
      tokens.push(source.slice(start, offset));
      continue;
    }
    while (offset < source.length && !/\s/u.test(source[offset]!)) {
      offset += 1;
    }
    tokens.push(source.slice(start, offset));
  }
  return Object.freeze(tokens);
}

function parseHistogramToken(
  token: string,
  context: string,
  queryResult: boolean,
): readonly NativeHistogram[] {
  const firstEnd = token.indexOf('}}');
  const first = parseHistogram(
    token.slice(0, firstEnd + 2),
    context,
    queryResult,
  );
  let offset = firstEnd + 2;
  let delta: NativeHistogram | undefined;
  let sign: 1 | -1 = 1;
  if (token[offset] === '+' || token[offset] === '-') {
    sign = token[offset] === '+' ? 1 : -1;
    offset += 1;
    const deltaEnd = token.indexOf('}}', offset + 2);
    delta = parseHistogram(
      token.slice(offset, deltaEnd + 2),
      context,
      queryResult,
    );
    offset = deltaEnd + 2;
  }
  let repeats = 0;
  if (token[offset] === 'x') {
    const repeatText = token.slice(offset + 1);
    if (!/^\d+$/u.test(repeatText)) {
      throw new TypeError(
        `${context} expansion count must be a non-negative integer`,
      );
    }
    repeats = Number(repeatText);
    if (
      !Number.isSafeInteger(repeats) ||
      repeats + 1 > maximumInputSamplesPerSeries
    ) {
      throw new RangeError(
        `${context} expands beyond ${maximumInputSamplesPerSeries} samples`,
      );
    }
  }
  const result: NativeHistogram[] = [first];
  for (let index = 0; index < repeats; index += 1) {
    const previous = result[result.length - 1]!;
    result.push(
      delta
        ? addHistograms(previous, delta, sign, context, queryResult)
        : first,
    );
  }
  return Object.freeze(result);
}

function parseNumericToken(
  token: string,
  context: string,
): readonly ValueToken[] {
  if (token === '_') {
    return Object.freeze([{ kind: 'missing' }]);
  }
  if (token === 'stale') {
    return Object.freeze([{ kind: 'stale' }]);
  }
  const xIndex = token.lastIndexOf('x');
  if (xIndex > 0 && /^\d+$/u.test(token.slice(xIndex + 1))) {
    const prefix = token.slice(0, xIndex);
    const repeats = Number(token.slice(xIndex + 1));
    const count = prefix === '_' ? repeats : repeats + 1;
    if (
      !Number.isSafeInteger(repeats) ||
      count > maximumInputSamplesPerSeries
    ) {
      throw new RangeError(
        `${context} expands beyond ${maximumInputSamplesPerSeries} samples`,
      );
    }
    if (prefix === '_') {
      return Object.freeze(
        Array.from({ length: count }, () => ({
          kind: 'missing' as const,
        })),
      );
    }
    const deltaPositions: number[] = [];
    for (let index = 1; index < prefix.length; index += 1) {
      if (prefix[index] === '+' || prefix[index] === '-') {
        deltaPositions.push(index);
      }
    }
    for (const index of deltaPositions) {
      try {
        const start = parseFloatValue(prefix.slice(0, index), context);
        const magnitude = parseFloatValue(prefix.slice(index + 1), context);
        const delta = prefix[index] === '-' ? -magnitude : magnitude;
        const values: ValueToken[] = [];
        let value = start;
        for (let step = 0; step <= repeats; step += 1) {
          values.push({ kind: 'float', value });
          value += delta;
        }
        return Object.freeze(values);
      } catch {
        continue;
      }
    }
    const value = parseFloatValue(prefix, context);
    return Object.freeze(
      Array.from({ length: repeats + 1 }, () => ({
        kind: 'float' as const,
        value,
      })),
    );
  }
  return Object.freeze([
    { kind: 'float', value: parseFloatValue(token, context) },
  ]);
}

export function parseValues(
  source: string,
  context: string,
  queryResult = false,
): readonly ValueToken[] {
  const tokens = splitValueTokens(source, context);
  const values = tokens.flatMap((token) =>
    token.startsWith('{{')
      ? parseHistogramToken(token, context, queryResult).map((histogram) => ({
          kind: 'histogram' as const,
          histogram,
        }))
      : parseNumericToken(token, context),
  );
  if (values.length > maximumInputSamplesPerSeries) {
    throw new RangeError(
      `${context} expands beyond ${maximumInputSamplesPerSeries} samples`,
    );
  }
  return Object.freeze(values);
}
