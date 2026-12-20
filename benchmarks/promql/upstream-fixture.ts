import { selectorLabels } from '../../src/promtool/rule-test-parser.js';
import { parseDuration } from '../../src/util/duration.js';
import {
  createSample,
  isNativeHistogramSample,
  type Sample,
} from '../../src/model/sample.js';
import {
  getLabel,
  labelsFingerprint,
  normalizeLabels,
  type Label,
} from '../../src/model/labels.js';
import { createMetricMetadata } from '../../src/model/metadata.js';
import {
  convertClassicHistogramsToNHCB,
} from '../../src/exposition/classic-histograms-to-nhcb.js';
import { upstreamValues } from './upstream-values.js';

export function milliseconds(text: string): number {
  if (text === '0') {
    return 0;
  }
  if (/^[+-]?\d+(?:\.\d+)?$/u.test(text)) {
    return Number(text) * 1_000;
  }
  const sign = text.startsWith('-') ? -1 : 1;
  return sign * parseDuration(text.replace(/^[+-]/u, ''));
}

export function splitSeriesLine(line: string): {
  labels: readonly Label[];
  values: string;
} {
  let quoted = false;
  let escaped = false;
  let depth = 0;
  let index = 0;
  for (; index < line.length; index += 1) {
    const character = line[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && character === '\\') {
      escaped = true;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) {
      continue;
    }
    if (character === '{') {
      depth += 1;
    }
    if (character === '}') {
      depth -= 1;
    }
    if (depth === 0 && /\s/u.test(character)) {
      break;
    }
  }
  const selector = line.slice(0, index);
  const labels =
    selector === '{}' ? [] : selectorLabels(selector, 'upstream series', true);
  return { labels, values: line.slice(index).trim() };
}

function startOffsets(source: string): readonly (number | undefined)[] {
  const result: (number | undefined)[] = [];
  for (const token of source.split(/\s+/u)) {
    const match = /^(.+?)(?:([+-])(\d+(?:ms|[smhdwy])))?(?:x(\d+))?$/u.exec(
      token,
    )!;
    const count = match[1] === '_'
      ? Number(match[4] ?? 1) : Number(match[4] ?? 0) + 1;
    if (match[1] === '_') {
      result.push(...Array.from({ length: count }, () => undefined));
      continue;
    }
    const initial = milliseconds(match[1]!);
    const delta = match[3] ? milliseconds(match[3]) : 0;
    for (let index = 0; index < count; index += 1) {
      result.push(initial + index * delta * (match[2] === '-' ? -1 : 1));
    }
  }
  return result;
}

export function loadSamples(
  lines: readonly string[],
  step: number,
  withNHCB = false,
): readonly Sample[] {
  const samples: Sample[] = [];
  let offsets: readonly (number | undefined)[] | undefined;
  for (const line of lines) {
    const st = /^(\S+?)@st\s+(.+)$/u.exec(line);
    if (st) {
      offsets = startOffsets(st[2]!);
      continue;
    }
    const { labels, values } = splitSeriesLine(line);
    const sequence = upstreamValues(values);
    for (const [index, value] of sequence.entries()) {
      if (value.kind === 'missing') {
        continue;
      }
      const timestamp = index * step;
      const offset = offsets?.[index];
      const common = {
        labels,
        timestamp,
        ...(offset === undefined ? {} : { startTimestamp: timestamp + offset }),
      };
      if (value.kind === 'histogram') {
        samples.push({
          kind: 'histogram',
          ...common,
          histogram: value.histogram,
        });
      } else if (value.kind === 'stale') {
        samples.push(
          createSample({
            ...common,
            value: Number.NaN,
            stale: true,
          }),
        );
      } else {
        samples.push(createSample({ ...common, value: value.value }));
      }
    }
    offsets = undefined;
  }
  if (!withNHCB) {
    return samples;
  }
  const families = new Set<string>();
  for (const sample of samples) {
    const name = getLabel(sample.labels, '__name__');
    if (name?.endsWith('_bucket')) {
      families.add(name.slice(0, -7));
    }
  }
  const metadata = [...families].map((metricFamilyName) =>
    createMetricMetadata({
      metricFamilyName,
      type: 'histogram',
      help: '',
      unit: '',
    }),
  );
  // Upstream fixtures can spell the same numerical bucket bound differently.
  const seen = new Set<string>();
  const conversionSamples = samples
    .filter((sample) => {
      const name = getLabel(sample.labels, '__name__');
      const bound = getLabel(sample.labels, 'le');
      if (!name?.endsWith('_bucket') || bound === undefined) {
        return true;
      }
      const labels = sample.labels.filter((label) => label.name !== 'le');
      const numeric = bound.toLowerCase() === '+inf' ? Infinity : Number(bound);
      const key = JSON.stringify([
        labelsFingerprint(labels),
        sample.timestamp,
        String(numeric),
      ]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .map((sample) => {
      const bound = getLabel(sample.labels, 'le');
      if (bound?.toLowerCase() !== '+inf') {
        return sample;
      }
      const labels = normalizeLabels(
        sample.labels.map((label) =>
          label.name === 'le' ? { ...label, value: '+Inf' } : label,
        ),
      );
      return { ...sample, labels };
    });
  const converted = convertClassicHistogramsToNHCB(
    { samples: conversionSamples, metadata, exemplars: [] },
    { keepClassicHistograms: true },
  ).samples;
  return [...samples, ...converted.filter(isNativeHistogramSample)];
}
