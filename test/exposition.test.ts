import { describe, expect, test } from 'vitest';
import {
  convertClassicHistogramsToNHCB,
  convertClassicHistogramsToNHCBAsync,
  createScrapeAcceptHeader,
  encodeOpenMetrics2,
  parseFederationMatcherSets,
  parseOpenMetrics2,
  parsePrometheusProto,
  parsePrometheusText,
  parsePrometheusTextWithMetadata,
  renderFederationResponse,
  resolveScrapeMetricNameEscapingScheme,
  resolveScrapeProtocol,
} from '../src/exposition/index.js';
import { labelsFingerprint, normalizeLabels } from '../src/model/labels.js';
import { createExemplar } from '../src/model/exemplar.js';
import { createMetricMetadata } from '../src/model/metadata.js';
import {
  CUSTOM_BUCKET_SCHEMA,
  createNativeHistogramSample,
} from '../src/model/histogram.js';
import { createSample, type Sample } from '../src/model/sample.js';
import { collectFederationExemplars } from '../src/exposition/federation.js';

const timestamp = 10_000;

function float(
  metric: string,
  value: number,
  labels: Record<string, string> = {},
  time = timestamp,
): Sample {
  return createSample({
    labels: normalizeLabels([
      { name: '__name__', value: metric },
      ...Object.entries(labels).map(([name, labelValue]) => ({
        name,
        value: labelValue,
      })),
    ]),
    timestamp: time,
    value,
  });
}

const histogram = createNativeHistogramSample({
  labels: normalizeLabels([
    { name: '__name__', value: 'latency' },
    { name: 'job', value: 'api' },
  ]),
  timestamp,
  histogram: {
    representation: 'integer',
    schema: 0,
    count: 6n,
    sum: 6,
    zeroCount: 1n,
    zeroThreshold: 0.5,
    negativeSpans: [],
    positiveSpans: [{ offset: 0, length: 2 }],
    positiveDeltas: [2n, 1n],
    negativeDeltas: [],
    customValues: [],
    counterResetHint: 'unknown',
  },
});

describe('Prometheus text exposition', () => {
  test('parses metadata, timestamps, exemplars, escaped help and created timestamps', () => {
    const parsed = parsePrometheusTextWithMetadata(
      [
        '# HELP requests unknown \\q escape',
        '# TYPE requests counter',
        '# UNIT requests requests',
        'requests_total{job="api"} 3 1.234 # ' +
          '{trace_id="abc",span_id="def"} 2 1.235',
        'requests_created{job="api"} 0.5',
      ].join('\n'),
      {
        timestamp,
        timestampUnit: 'seconds',
        parseStartTimestamps: true,
      },
    );

    expect(parsed.metadata).toEqual([
      {
        metricFamilyName: 'requests',
        type: 'counter',
        help: 'unknown \\q escape',
        unit: 'requests',
      },
    ]);
    expect(parsed.samples[0]).toMatchObject({
      timestamp: 1_234,
      startTimestamp: 500,
      value: 3,
    });
    expect(parsed.samples).toHaveLength(1);
    expect(parsed.exemplars[0]).toMatchObject({ timestamp: 1_235, value: 2 });
    expect(parsed.explicitTimestampSeries).toHaveLength(1);
    expect(parsePrometheusText('metric 1', { timestamp })).toHaveLength(1);
  });

  test('accepts repeated type directives and preserves HELP backslashes Prometheus permits', () => {
    const parsed = parsePrometheusTextWithMetadata(
      [
        '  # HELP escaped line one\\nline two and unknown \\q plus slash \\',
        '# TYPE escaped counter',
        '# TYPE escaped gauge',
        'escaped 1',
      ].join('\n'),
      { timestamp },
    );

    expect(parsed.metadata).toEqual([
      {
        metricFamilyName: 'escaped',
        type: 'gauge',
        help: 'line one\nline two and unknown \\q plus slash \\',
        unit: '',
      },
    ]);
    expect(parsed.samples[0]).toMatchObject({ value: 1, timestamp });
  });

  test('honors scrape defaults, timestamp requirements and name escaping', () => {
    const parsed = parsePrometheusTextWithMetadata(
      ['U__caf_E9___total{region="eu"} 1 2'].join('\n'),
      {
        timestamp,
        timestampUnit: 'seconds',
        honorTimestamps: false,
        metricNameEscapingScheme: 'values',
      },
    );
    expect(parsed.samples[0]?.labels).toEqual(
      normalizeLabels([
        { name: '__name__', value: 'café_total' },
        { name: 'region', value: 'eu' },
      ]),
    );
    const dotted = parsePrometheusText(
      'metric_dot_value{label_dot_zone="west"} 2',
      {
        timestamp,
        metricNameEscapingScheme: 'dots',
      },
    );
    expect(dotted[0]?.labels).toEqual(
      normalizeLabels([
        { name: '__name__', value: 'metric.value' },
        { name: 'label.zone', value: 'west' },
      ]),
    );
    expect(parsed.samples[0]?.timestamp).toBe(timestamp);
    expect(parsed.explicitTimestampSeries).toHaveLength(1);
    expect(() =>
      parsePrometheusText('metric 1', {
        timestamp,
        requireSampleTimestamps: true,
      }),
    ).toThrow('timestamp is required');
    expect(() =>
      parsePrometheusText('U__bad_FFFFFFFF_total 1', {
        timestamp,
        metricNameEscapingScheme: 'values',
      }),
    ).toThrow('Invalid values-escaped code point');
  });

  test('validates metadata directives and OpenMetrics framing with line context', () => {
    expect(() =>
      parsePrometheusTextWithMetadata('# TYPE metric unsupported', {
        timestamp,
      }),
    ).toThrow('Line 1: Unsupported metric type');
    expect(() =>
      parsePrometheusTextWithMetadata('metric 1\n# EOF\nmetric 2', {
        timestamp,
        requireEndMarker: true,
      }),
    ).toThrow('Line 3: No exposition data may follow # EOF');
    expect(() =>
      parsePrometheusTextWithMetadata('metric 1', {
        timestamp,
        requireEndMarker: true,
      }),
    ).toThrow('OpenMetrics exposition must end with # EOF');
    expect(() =>
      parsePrometheusTextWithMetadata('# UNIT', { timestamp }),
    ).toThrow('requires a metric family name');
    expect(() =>
      parsePrometheusTextWithMetadata('# TYPE metric gauge extra', {
        timestamp,
      }),
    ).toThrow('TYPE requires one metric type');
    expect(() =>
      parsePrometheusTextWithMetadata('metric bad', { timestamp }),
    ).toThrow('Line 1: Invalid sample value');
    expect(() =>
      parsePrometheusTextWithMetadata('metric 1 999999999999999999999', {
        timestamp,
      }),
    ).toThrow('outside the safe millisecond range');
  });

  test('rejects malformed labels and exemplars and validates created timestamp ownership', () => {
    expect(() =>
      parsePrometheusTextWithMetadata('metric{bad="line\nbreak"} 1', {
        timestamp,
      }),
    ).toThrow('Line 1: Unterminated quoted string');
    expect(parsePrometheusTextWithMetadata('metric 1 # {} 2', { timestamp })
      .exemplars[0]).toMatchObject({ labels: [], value: 2 });
    expect(() =>
      parsePrometheusTextWithMetadata(
        [
          '# TYPE requests counter',
          'requests_total{job="api"} 1',
          'requests_created{job="api"} 0.5',
          'requests_created{job="api"} 0.6',
        ].join('\n'),
        { timestamp, parseStartTimestamps: true },
      ),
    ).toThrow('more than one created timestamp');
    expect(() =>
      parsePrometheusTextWithMetadata(
        [
          '# TYPE requests counter',
          'requests_created{job="api"} 0.5 # {trace_id="x"} 1',
        ].join('\n'),
        { timestamp, parseStartTimestamps: true },
      ),
    ).toThrow('not allowed on created timestamp samples');
    expect(() =>
      parsePrometheusTextWithMetadata(
        'metric 1 1 # {trace_id="x"} 2 not-a-time',
        {
          timestamp,
          timestampUnit: 'seconds',
        },
      ),
    ).toThrow('Invalid timestamp');
  });

  test('covers malformed text boundaries and default metadata fields', () => {
    const invalid: Array<{
      text: string;
      message: string;
      options?: {
        metricNameEscapingScheme?: 'values';
        timestampUnit?: 'seconds';
      };
    }> = [
      {
        text: 'U__name_D800 1',
        options: { metricNameEscapingScheme: 'values' },
        message: 'Invalid values-escaped name',
      },
      { text: 'metric{label=bare} 1', message: 'Expected a quoted string' },
      { text: 'metric{label="bad\\', message: 'Unsupported escape sequence' },
      { text: 'metric', message: 'Expected a sample value' },
      { text: '{=} 1', message: 'Expected a name' },
      { text: 'metric{label "value"} 1', message: "Expected '=' after label" },
      { text: 'metric{label="value" extra} 1', message: "Expected ',' or '}'" },
      {
        text: '{label="value"} 1',
        message: 'A quoted metric name is required inside braces',
      },
      {
        text: 'metric{"other",foo="x"} 1',
        message: 'Metric name cannot be repeated inside labels',
      },
      { text: 'metric 1 1.5', message: 'Invalid timestamp' },
      {
        text: 'metric 1 1e300',
        options: { timestampUnit: 'seconds' },
        message: 'outside the safe millisecond range',
      },
      { text: 'metric 1 # trace_id=x', message: 'Expected exemplar labels' },
      {
        text: 'metric 1 # {trace_id="x"}',
        message: 'Expected an exemplar value',
      },
      {
        text: 'metric 1 # {trace_id="x"} 2 1 extra',
        message: 'Unexpected text after the exemplar timestamp',
      },
      {
        text: 'metric 1 10 extra',
        message: 'Unexpected text after the sample timestamp',
      },
      {
        text: '# HELP "" empty name',
        message: 'Metric metadata requires a metric family name',
      },
      {
        text: '# UNIT metric seconds extra',
        message: 'UNIT requires one unit name',
      },
    ];
    for (const { text, message, options = {} } of invalid) {
      expect(
        () => parsePrometheusTextWithMetadata(text, { timestamp, ...options }),
        text,
      ).toThrow(message);
    }

    const parsed = parsePrometheusTextWithMetadata(
      [
        String.raw`metric{newline="line\nnext",quote="a\"b"} 1`,
        String.raw`# HELP metric help\\tail`,
        '{metric} 2',
      ].join('\r\n'),
      { timestamp },
    );
    expect(parsed.samples.map(({ labels }) => labels[0]?.value)).toEqual([
      'metric',
      'metric',
    ]);
    expect(parsed.samples[0]?.labels).toContainEqual({
      name: 'newline',
      value: 'line\nnext',
    });
    expect(parsed.samples[0]?.labels).toContainEqual({
      name: 'quote',
      value: 'a"b',
    });
    expect(parsed.metadata).toEqual([
      {
        metricFamilyName: 'metric',
        type: 'unknown',
        help: 'help\\tail',
        unit: '',
      },
    ]);

    const extendedValues = parsePrometheusTextWithMetadata(
      [
        'positive +Inf',
        'infinity Inf',
        'negative -Inf',
        '# A free-form comment',
        '# TYPE untyped_metric untyped',
        'untyped_metric 1',
        '# TYPE no_created counter',
        'no_created_total 2',
      ].join('\n'),
      { timestamp, parseStartTimestamps: true },
    );
    expect(extendedValues.samples.map(({ value }) => value)).toEqual([
      Infinity,
      Infinity,
      -Infinity,
      1,
      2,
    ]);
    expect(
      extendedValues.metadata.find(
        ({ metricFamilyName }) => metricFamilyName === 'untyped_metric',
      )?.type,
    ).toBe('unknown');
    expect(
      parsePrometheusTextWithMetadata('', { timestamp }).samples,
    ).toHaveLength(0);
    expect(() =>
      parsePrometheusTextWithMetadata('', { timestamp: Number.NaN }),
    ).toThrow('safe integer milliseconds');
  });

  test('parses quoted metric names, escaped label names, and accepted whitespace forms', () => {
    const parsed = parsePrometheusTextWithMetadata(
      [
        '{"quoted.metric",region="west",,zone="1",} 1',
        'metric__name_dot_value{label__zone_dot_id="eu"} 2',
        'plain_metric 3',
      ].join('\n'),
      {
        timestamp,
        metricNameEscapingScheme: 'dots',
      },
    );

    expect(parsed.samples.map((sample) => sample.labels)).toEqual([
      normalizeLabels([
        { name: '__name__', value: 'quoted.metric' },
        { name: 'region', value: 'west' },
        { name: 'zone', value: '1' },
      ]),
      normalizeLabels([
        { name: '__name__', value: 'metric_name.value' },
        { name: 'label_zone.id', value: 'eu' },
      ]),
      normalizeLabels([{ name: '__name__', value: 'plain_metric' }]),
    ]);

    expect(
      parsePrometheusText('U__caf_E9___total 3', {
        timestamp,
        metricNameEscapingScheme: 'values',
      })[0]?.labels,
    ).toEqual(normalizeLabels([{ name: '__name__', value: 'café_total' }]));
    expect(
      parsePrometheusText('{"quoted.metric"} 4', { timestamp })[0]?.labels,
    ).toEqual(normalizeLabels([{ name: '__name__', value: 'quoted.metric' }]));
    expect(
      parsePrometheusText('escaped{value="a\\\\b"} 5', { timestamp })[0]
        ?.labels,
    ).toEqual(
      normalizeLabels([
        { name: '__name__', value: 'escaped' },
        { name: 'value', value: 'a\\b' },
      ]),
    );
  });

  test('rejects invalid escaped names, reserved labels, and exemplar labels with source lines', () => {
    expect(() =>
      parsePrometheusText('U__name_D800_ 1', {
        timestamp,
        metricNameEscapingScheme: 'values',
      }),
    ).toThrow('Invalid Unicode code point');
    expect(() =>
      parsePrometheusText('metric{__name__="other"} 1', { timestamp }),
    ).toThrow('The __name__ label is supplied by the metric name');
    expect(parsePrometheusText('metric{label="bad\\x"} 1',
      { timestamp })[0]?.labels)
      .toContainEqual({ name: 'label', value: 'bad\\x' });
    expect(() =>
      parsePrometheusTextWithMetadata('metric 1 # {bad-name="x"} 2', {
        timestamp,
        metricNameValidationScheme: 'legacy',
      }),
    ).toThrow('Line 1: Invalid label name');
    expect(() =>
      parsePrometheusTextWithMetadata('# HELP bad-name invalid family', {
        timestamp,
        metricNameValidationScheme: 'legacy',
      }),
    ).toThrow('Line 1: Invalid metric name');
  });

  test('attaches created timestamps to counters, summaries, histograms, and gauge histograms', () => {
    const parsed = parsePrometheusTextWithMetadata(
      [
        '# TYPE requests counter',
        'requests_created{job="api"} -1.25',
        'requests_total{job="api"} 4',
        '# TYPE response summary',
        'response_created{job="api"} 0.5',
        'response{job="api",quantile="0.5"} 2',
        '# TYPE payload histogram',
        'payload_created{job="api"} 1.25',
        'payload_bucket{job="api",le="1"} 2',
        '# TYPE queue gaugehistogram',
        'queue_created{job="api"} 2.5',
        'queue_bucket{job="api",le="1"} 2',
        'queue_gsum{job="api"} 3',
        'queue_gcount{job="api"} 2',
        '# TYPE gauge gauge',
        'gauge_created{job="api"} 3',
      ].join('\n'),
      { timestamp, parseStartTimestamps: true },
    );

    expect(
      parsed.samples.filter((sample) => sample.labels[0]?.name !== '__name__'),
    ).toHaveLength(0);
    const byName = new Map(
      parsed.samples.map((sample) => [
        sample.labels.find(({ name }) => name === '__name__')?.value,
        sample,
      ]),
    );
    expect(byName.get('requests_total')?.startTimestamp).toBe(-1_250);
    expect(byName.get('response')?.startTimestamp).toBe(500);
    expect(byName.get('payload_bucket')?.startTimestamp).toBe(1_250);
    expect(byName.get('queue_gsum')?.startTimestamp).toBe(2_500);
    expect(byName.get('queue_gcount')?.startTimestamp).toBe(2_500);
    expect(byName.get('gauge_created')?.startTimestamp).toBeUndefined();
  });

  test('rejects non-finite and unsafe created timestamps', () => {
    expect(() =>
      parsePrometheusTextWithMetadata(
        ['# TYPE requests counter', 'requests_created NaN'].join('\n'),
        { timestamp, parseStartTimestamps: true },
      ),
    ).toThrow('Created timestamp must be finite');
    expect(() =>
      parsePrometheusTextWithMetadata(
        ['# TYPE requests counter', 'requests_created 1e20'].join('\n'),
        { timestamp, parseStartTimestamps: true },
      ),
    ).toThrow('outside the safe millisecond range');
  });
});

describe('scrape protocol negotiation', () => {
  test('builds weighted Accept values and chooses compatible content types', () => {
    const accept = createScrapeAcceptHeader(
      ['PrometheusText1.0.0', 'PrometheusText0.0.4'],
      'underscores',
    );
    expect(accept).toBe(
      'text/plain;version=1.0.0;escaping=unde' +
        'rscores;q=0.3,text/plain;version=0.0.4' +
        ';q=0.2,*/*;q=0.1',
    );
    expect(
      resolveScrapeProtocol('TEXT/PLAIN; version="1.0.0"; escaping=dots'),
    ).toBe('PrometheusText1.0.0');
    expect(
      resolveScrapeProtocol(
        'application/openmetrics-text;version=2.0.0',
        'PrometheusText0.0.4',
      ),
    ).toBe('PrometheusText0.0.4');
    expect(() =>
      resolveScrapeProtocol('application/openmetrics-text;version=2.0.0'),
    ).toThrow('requires --enable-feature');
    expect(
      resolveScrapeProtocol(
        'application/openmetrics-text;version=2.0.0',
        undefined,
        true,
      ),
    ).toBe('OpenMetricsText2.0.0');
    expect(
      resolveScrapeProtocol(
        'application/openmetrics-text;version=2.0.0-rc',
        undefined,
        true,
      ),
    ).toBe('OpenMetricsText2.0.0-rc');
    expect(
      resolveScrapeProtocol('application/openmetrics-text;version=0.0.1'),
    ).toBe('OpenMetricsText0.0.1');
    expect(
      resolveScrapeProtocol('application/openmetrics-text;version=1.0.0'),
    ).toBe('OpenMetricsText1.0.0');
    expect(
      resolveScrapeProtocol(
        'application/openmetrics-text;version=1.0.0;escaping=values',
      ),
    ).toBe('OpenMetricsText1.0.0');
    expect(
      resolveScrapeProtocol(
        'application/vnd.google.protobuf;proto=' +
          'io.prometheus.client.MetricFamily;enco' +
          'ding=delimited',
      ),
    ).toBe('PrometheusProto');
    expect(
      resolveScrapeProtocol(
        'text/plain;version=1.0.0;escaping=unknown',
        'OpenMetricsText0.0.1',
      ),
    ).toBe('PrometheusText1.0.0');
    expect(resolveScrapeProtocol('invalid', undefined)).toBe(
      'PrometheusText0.0.4',
    );
    expect(resolveScrapeProtocol(null, 'PrometheusText1.0.0')).toBe(
      'PrometheusText1.0.0',
    );
    expect(
      resolveScrapeProtocol('application/json', 'OpenMetricsText0.0.1'),
    ).toBe('OpenMetricsText0.0.1');
    expect(
      resolveScrapeProtocol(
        'text/plain;version=0.0.4;bad',
        'OpenMetricsText0.0.1',
      ),
    ).toBe('OpenMetricsText0.0.1');
    expect(
      resolveScrapeProtocol('text/plain; =bad', 'OpenMetricsText0.0.1'),
    ).toBe('OpenMetricsText0.0.1');
    expect(
      resolveScrapeProtocol('text/plain;version=', 'OpenMetricsText0.0.1'),
    ).toBe('OpenMetricsText0.0.1');
    expect(
      resolveScrapeProtocol('text/plain;version=0.0.4;version=1.0.0'),
    ).toBe('PrometheusText0.0.4');
    expect(resolveScrapeProtocol('text/plain;version="0.0.4"')).toBe(
      'PrometheusText0.0.4',
    );
    expect(
      resolveScrapeProtocol('text/plain;version=1.0.0;escaping=allow-utf-8'),
    ).toBe('PrometheusText1.0.0');
    expect(
      resolveScrapeMetricNameEscapingScheme('text/plain;escaping=values'),
    ).toBe('values');
    expect(
      resolveScrapeMetricNameEscapingScheme('text/plain;escaping=allow-utf-8'),
    ).toBe('allow-utf-8');
    expect(resolveScrapeMetricNameEscapingScheme(null)).toBe('underscores');
    expect(
      resolveScrapeMetricNameEscapingScheme(
        'text/plain;escaping=unknown',
        'dots',
      ),
    ).toBe('dots');
    expect(() => createScrapeAcceptHeader([], 'underscores')).toThrow(
      'At least one scrape protocol',
    );
  });
});

describe('OpenMetrics 2 exposition', () => {
  test('round trips scalar samples, metadata and nearest exemplars', () => {
    const sample = float('requests_total', 4, { job: 'api' }, 10_000);
    const metadata = createMetricMetadata({
      metricFamilyName: 'requests',
      type: 'counter',
      help: 'Requests',
      unit: 'requests',
    });
    const exemplar = createExemplar({
      seriesLabels: sample.labels,
      labels: [{ name: 'trace_id', value: 'abc' }],
      value: 2,
      timestamp: 10_001,
    });
    const encoded = encodeOpenMetrics2({
      samples: [
        sample,
        float('requests_total', 5, { job: 'api' }, 12_000),
        createSample({
          labels: normalizeLabels([{ name: '__name__', value: 'stale' }]),
          timestamp,
          value: NaN,
          stale: true,
        }),
      ],
      exemplars: [exemplar],
      metadata: [metadata],
      externalLabels: { cluster: 'prod' },
    });
    expect(encoded).toContain('# TYPE requests_total counter');
    expect(encoded).toContain('# UNIT requests_total requests');
    expect(encoded).toContain('cluster="prod"');
    expect(encoded).toContain('# EOF');
    const parsed = parseOpenMetrics2(encoded, { timestamp });
    expect(parsed.samples.map((entry) => entry.value)).toEqual([4, 5]);
    expect(parsed.samples[0]?.labels).toContainEqual({
      name: 'instance',
      value: '',
    });
    expect(parsed.exemplars).toHaveLength(1);
    expect(parsed.metadata[0]).toMatchObject({
      type: 'counter',
      help: 'Requests',
      unit: 'requests',
    });
    expect(() =>
      parseOpenMetrics2(`${encoded}\nmetric 1`, { timestamp }),
    ).toThrow('No exposition data may follow # EOF');
  });

  test('encodes scalar metadata, start timestamps, instance labels, and exemplar boundaries', () => {
    const first = float('assigned', 1, { job: 'api' }, 10_000);
    const second = float('assigned', 2, { job: 'api' }, 12_000);
    const unknownStart = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'unknown_start' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      startTimestamp: 6_000,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 0n,
        sum: 0,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [],
        positiveDeltas: [],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const exemplar = (
      seriesLabels: Sample['labels'],
      traceId: string,
      time: number,
    ) =>
      createExemplar({
        seriesLabels,
        labels: [{ name: 'trace_id', value: traceId }],
        value: 0.5,
        timestamp: time,
      });
    const output = encodeOpenMetrics2({
      samples: [
        first,
        second,
        unknownStart,
        float('unknown_start', 1, { job: 'api' }),
        float('plain_total', 1),
        float('series_instance', 1, { instance: 'series-instance' }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'started_total' },
          ]),
          timestamp,
          startTimestamp: 5_000,
          value: 3,
        }),
        float('ready', 1, { ready: 'true' }),
        float('service_info', 1),
        createSample({
          labels: normalizeLabels([{ name: '__name__', value: 'counter_nan' }]),
          timestamp,
          value: NaN,
        }),
        float('info_invalid', 0),
        createSample({ labels: [], timestamp, value: 1 }),
      ],
      exemplars: [
        exemplar(first.labels, 'before-first', 9_000),
        exemplar(first.labels, 'equidistant', 11_000),
        exemplar(first.labels, 'closer-after', 11_500),
        exemplar(first.labels, 'after-last', 13_000),
        exemplar(
          normalizeLabels([{ name: '__name__', value: 'missing_series' }]),
          'unmatched',
          10_000,
        ),
      ],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'started',
          type: 'counter',
          help: 'Started work',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'ready',
          type: 'stateset',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'service_info',
          type: 'info',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'counter_nan',
          type: 'counter',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'info_invalid',
          type: 'info',
          help: '',
          unit: '',
        }),
      ],
      externalLabels: { cluster: 'prod', instance: 'global-instance' },
    });

    expect(output).toContain('# TYPE started_total counter');
    expect(output).toContain(
      'started_total{cluster="prod",instance=' +
        '"global-instance"} 3 10.000 st@5.000',
    );
    expect(output).toContain('# TYPE ready stateset');
    expect(output).toContain('# TYPE service_info info');
    expect(output).toContain('# TYPE counter_nan unknown');
    expect(output).toContain('# TYPE info_invalid unknown');
    expect(output).toContain('# TYPE unknown_start unknown');
    expect(output).toContain(
      'unknown_start{cluster="prod",instance="global-instance",job="api"}',
    );
    expect(output).toContain('st@6.000');
    expect(output).toContain(
      'series_instance{cluster="prod",instance="series-instance"} 1',
    );
    expect(output.match(/# \{trace_id=/gu)).toHaveLength(4);
    expect(output).not.toContain('unmatched');

    const withoutMetadata = encodeOpenMetrics2({
      samples: [float('metadata_default', 1)],
    });
    expect(withoutMetadata).toContain('# TYPE metadata_default unknown');
  });

  test('encodes reconstructed summaries and histograms, quoted names, and conflicting metadata', () => {
    const summary = [
      float('response_time_seconds_count', 2, { route: '/health' }),
      float('response_time_seconds_sum', 3.5, { route: '/health' }),
      float('response_time_seconds', 1, { route: '/health', quantile: '0.5' }),
      float('response_time_seconds', 3, { route: '/health', quantile: '0.9' }),
    ];
    const histogramParts = [
      float('payload_size_bytes_count', 2, { route: '/upload' }),
      float('payload_size_bytes_sum', 7, { route: '/upload' }),
      float('payload_size_bytes_bucket', 1, { route: '/upload', le: '5' }),
      float('payload_size_bytes_bucket', 2, { route: '/upload', le: '+Inf' }),
    ];
    const quoted = createSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'metric with spaces' },
        { name: 'zone name', value: 'east "wing"\\core\nsecond line' },
      ]),
      timestamp: -1_250,
      value: Number.POSITIVE_INFINITY,
    });
    const customGauge = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'custom_latency' },
        { name: 'job', value: 'edge' },
      ]),
      timestamp: 2_500,
      histogram: {
        representation: 'integer',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 3n,
        sum: 2,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 3 }],
        negativeDeltas: [],
        positiveDeltas: [1n, 0n, 0n],
        customValues: [0.5, 1],
        counterResetHint: 'gauge',
      },
    });
    const customMatched = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'custom_matched' }]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 2n,
        sum: 3,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 2 }],
        negativeDeltas: [],
        positiveDeltas: [1n, 0n],
        customValues: [0.5, 1],
        counterResetHint: 'unknown',
      },
    });
    const customGaugeFallback = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'custom_gauge_fallback' },
      ]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 1n,
        sum: 1,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        negativeDeltas: [],
        positiveDeltas: [1n],
        customValues: [0.5],
        counterResetHint: 'gauge',
      },
    });
    const typeMismatch = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'type_mismatch' }]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 0n,
        sum: 0,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [],
        negativeDeltas: [],
        positiveDeltas: [],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const overlappingSummary = [
      float('summary_overlap_count', 2),
      float('summary_overlap_sum', 3),
      float('summary_overlap', 1, { quantile: '0.5' }),
    ];
    const conflicting = [
      float('conflicted_metric', 1),
      float('conflicted_metric', 2, { replica: 'b' }),
      float('conflicted_metric', 3, { replica: 'c' }),
    ];
    const output = encodeOpenMetrics2({
      samples: [
        ...summary,
        ...histogramParts,
        quoted,
        customGauge,
        float('custom_latency_gcount', 3, { job: 'edge' }, 2_500),
        float('custom_latency_gsum', 2, { job: 'edge' }, 2_500),
        float('custom_latency_bucket', 2, { job: 'edge', le: '1' }, 2_500),
        float('custom_latency_bucket', 3, { job: 'edge', le: '+Inf' }, 2_500),
        customMatched,
        float('custom_matched_count', 2),
        float('custom_matched_sum', 3),
        float('custom_matched_bucket', 2, { le: '+Inf' }),
        customGaugeFallback,
        ...overlappingSummary,
        typeMismatch,
        float('type_mismatch', 1, { replica: 'valid-info' }),
        float('type_mismatch', 0, { replica: 'invalid-info' }),
        ...conflicting,
      ],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'response_time_seconds',
          type: 'summary',
          help: 'Response time',
          unit: 'seconds',
        }),
        createMetricMetadata({
          metricFamilyName: 'payload_size_bytes',
          type: 'histogram',
          help: 'Upload size',
          unit: 'bytes',
        }),
        createMetricMetadata({
          metricFamilyName: 'custom_latency',
          type: 'gaugehistogram',
          help: '',
          unit: 'seconds',
        }),
        createMetricMetadata({
          metricFamilyName: 'custom_matched',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'custom_gauge_fallback',
          type: 'gaugehistogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'summary_overlap',
          type: 'summary',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'summary_overlap_count',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'type_mismatch',
          type: 'info',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'conflicted_metric',
          type: 'gauge',
          help: 'one',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'conflicted_metric',
          type: 'counter',
          help: 'two',
          unit: '',
        }),
      ],
      externalLabels: {
        cluster: 'west',
        'zone name': 'external',
        __name__: 'ignored',
      },
    });
    expect(output).toContain('# TYPE response_time_seconds summary');
    expect(output).toContain('{count:2,sum:3.5,quantile:[0.5:1,0.9:3]}');
    expect(output).toContain('# TYPE payload_size_bytes histogram');
    expect(output).toContain('{count:2,sum:7,bucket:[5:1,+Inf:2]}');
    expect(output).toContain('# TYPE custom_latency gaugehistogram');
    expect(output).toContain('{gcount:3,gsum:2,bucket:[1:2,+Inf:3]}');
    expect(output).toContain('# TYPE custom_matched histogram');
    expect(output).toContain('{count:2,sum:3,bucket:[+Inf:2]}');
    expect(output).toContain('{gcount:1,gsum:1,bucket:[0.5:1,+Inf:1]}');
    expect(output).toContain('# TYPE summary_overlap unknown');
    expect(output).toContain('# TYPE conflicted_metric unknown');
    expect(output).toContain('# TYPE type_mismatch unknown');
    expect(output).toContain(
      '{"metric with spaces",cluster="west",i' +
        'nstance="","zone name"="east ' +
        '\\"wing\\"\\\\core\\nsecond line"} +Inf ' +
        '-1.250',
    );
    expect(output).not.toContain('ignored');
    const parsed = parseOpenMetrics2(output, {
      timestamp,
      scrapeNativeHistograms: true,
    });
    expect(
      parsed.samples.some(
        ({ labels }) => labels[0]?.value === 'response_time_seconds_count',
      ),
    ).toBe(true);
  });

  test('encodes float and sparse custom histograms and rejects malformed classic bucket sets', () => {
    const floatNative = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'float_native' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      startTimestamp: 5_000,
      histogram: {
        representation: 'float',
        schema: 0,
        count: 2.5,
        sum: 1.25,
        zeroCount: 0.5,
        zeroThreshold: 0.25,
        negativeSpans: [
          { offset: -2, length: 1 },
          { offset: 2, length: 1 },
        ],
        negativeCounts: [0.25, 0.25],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveCounts: [1.5],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const floatCustom = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'float_custom' }]),
      timestamp,
      histogram: {
        representation: 'float',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 1.5,
        sum: 1,
        zeroCount: 0,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        negativeCounts: [],
        positiveCounts: [1.5],
        customValues: [0.5, 1],
        counterResetHint: 'unknown',
      },
    });
    const malformedSparseSpans = {
      kind: 'histogram' as const,
      labels: normalizeLabels([{ name: '__name__', value: 'sparse_spans' }]),
      timestamp,
      histogram: {
        representation: 'integer' as const,
        schema: 0,
        count: 0n,
        sum: 0,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: new Array(1),
        negativeDeltas: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveDeltas: [],
        customValues: [],
        counterResetHint: 'unknown' as const,
      },
    } as unknown as Sample;
    const malformedFloatCounts = {
      kind: 'histogram' as const,
      labels: normalizeLabels([
        { name: '__name__', value: 'sparse_float_counts' },
      ]),
      timestamp,
      histogram: {
        representation: 'float' as const,
        schema: 0,
        count: 0,
        sum: 0,
        zeroCount: 0,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveCounts: [],
        customValues: [],
        counterResetHint: 'unknown' as const,
      },
    } as unknown as Sample;
    const malformedIntegerCounts = {
      kind: 'histogram' as const,
      labels: normalizeLabels([
        { name: '__name__', value: 'sparse_integer_counts' },
      ]),
      timestamp,
      histogram: {
        representation: 'integer' as const,
        schema: 0,
        count: 2n,
        sum: 0,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [{ offset: 0, length: 2 }],
        positiveDeltas: [1n],
        customValues: [],
        counterResetHint: 'unknown' as const,
      },
    } as unknown as Sample;
    const floatMatched = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'float_matched' }]),
      timestamp,
      histogram: {
        representation: 'float',
        schema: 0,
        count: 2,
        sum: 1.25,
        zeroCount: 0.5,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveCounts: [1.5],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const nativeMismatch = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'native_mismatch' }]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 4n,
        sum: 4,
        zeroCount: 4n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [],
        positiveDeltas: [],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const nativeBucket = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'classic_native_bucket_bucket' },
        { name: 'le', value: '+Inf' },
      ]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 0n,
        sum: 0,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [],
        positiveDeltas: [],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const sparseCustom = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'sparse_custom' }]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 1n,
        sum: 1,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        negativeDeltas: [],
        positiveDeltas: [1n],
        customValues: [0.5, 1],
        counterResetHint: 'unknown',
      },
    });
    const classicFamily = (name: string, buckets: readonly Sample[]) => [
      float(`${name}_count`, 2),
      float(`${name}_sum`, 3),
      ...buckets,
    ];
    const output = encodeOpenMetrics2({
      samples: [
        floatNative,
        sparseCustom,
        floatCustom,
        malformedSparseSpans,
        malformedFloatCounts,
        malformedIntegerCounts,
        floatMatched,
        float('float_matched_count', 2),
        float('float_matched_sum', 1.25),
        float('float_matched_bucket', 2, { le: '+Inf' }),
        nativeMismatch,
        float('native_mismatch_count', 2),
        float('native_mismatch_sum', 4),
        float('native_mismatch_bucket', 2, { le: '+Inf' }),
        ...classicFamily('classic_valid', [
          float('classic_valid_bucket', 0, { le: '-Inf' }),
          float('classic_valid_bucket', 1, { le: '1' }),
          float('classic_valid_bucket', 2, { le: '+Inf' }),
        ]),
        ...classicFamily('classic_missing_inf', [
          float('classic_missing_inf_bucket', 1, { le: '1' }),
        ]),
        ...classicFamily('classic_bad_bound', [
          float('classic_bad_bound_bucket', 1, { le: 'not-a-number' }),
        ]),
        ...classicFamily('classic_nan_bound', [
          float('classic_nan_bound_bucket', 1, { le: 'NaN' }),
        ]),
        ...classicFamily('classic_native_bucket', [nativeBucket]),
        ...classicFamily('classic_decreasing', [
          float('classic_decreasing_bucket', 2, { le: '1' }),
          float('classic_decreasing_bucket', 1, { le: '2' }),
          float('classic_decreasing_bucket', 2, { le: '+Inf' }),
        ]),
        ...classicFamily('classic_wrong_inf', [
          float('classic_wrong_inf_bucket', 1, { le: '+Inf' }),
        ]),
        ...classicFamily('classic_negative', [
          float('classic_negative_bucket', -1, { le: '+Inf' }),
        ]),
        ...classicFamily('classic_fractional', [
          float('classic_fractional_bucket', 1.5, { le: '+Inf' }),
        ]),
        ...classicFamily('classic_no_bound', [
          float('classic_no_bound_bucket', 2),
        ]),
        ...classicFamily('classic_duplicate', [
          float('classic_duplicate_bucket', 1, { le: '1' }),
          float('classic_duplicate_bucket', 1, { le: '1' }),
          float('classic_duplicate_bucket', 2, { le: '+Inf' }),
        ]),
      ],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'float_native',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'sparse_custom',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'float_custom',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'sparse_spans',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'sparse_float_counts',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'sparse_integer_counts',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'float_matched',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'native_mismatch',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'classic_collision',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'classic_collision_count',
          type: 'gauge',
          help: '',
          unit: '',
        }),
        ...[
          'classic_valid',
          'classic_missing_inf',
          'classic_bad_bound',
          'classic_nan_bound',
          'classic_native_bucket',
          'classic_decreasing',
          'classic_wrong_inf',
          'classic_negative',
          'classic_fractional',
          'classic_no_bound',
          'classic_duplicate',
        ].map((metricFamilyName) =>
          createMetricMetadata({
            metricFamilyName,
            type: 'histogram',
            help: '',
            unit: '',
          }),
        ),
      ],
    });

    expect(output).toContain(
      'negative_spans:[-2:1,2:1],negative_buckets:[0.25,0.5]',
    );
    expect(output).toContain('positive_spans:[0:2],positive_buckets:[1,1]');
    expect(output).toContain('positive_spans:[0:1],positive_buckets:[1.5]');
    expect(output).toContain('st@5.000');
    expect(output).toContain('{count:1,sum:1,bucket:[0.5:1,1:1,+Inf:1]}');
    expect(output).toContain('bucket:[-Inf:0,1:1,+Inf:2]');
    expect(output).toContain(
      '{count:1.5,sum:1,bucket:[0.5:1.5,1:1.5,+Inf:1.5]}',
    );
  });

  test('reconstructs valid summaries and retains incomplete or invalid summary components', () => {
    const count = (name: string, value = 2) =>
      createSample({
        labels: normalizeLabels([
          { name: '__name__', value: `${name}_count` },
          { name: 'job', value: 'api' },
        ]),
        timestamp,
        startTimestamp: 5_000,
        value,
      });
    const sum = (name: string, value = 3) =>
      float(`${name}_sum`, value, { job: 'api' });
    const quantile = (name: string, value: number, quantileValue: string) =>
      float(name, value, {
        job: 'api',
        quantile: quantileValue,
      });
    const nativeCount = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'native_count_count' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 0n,
        sum: 0,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [],
        positiveDeltas: [],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const nativeQuantile = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'native_quantile' },
        { name: 'job', value: 'api' },
        { name: 'quantile', value: '0.5' },
      ]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 0n,
        sum: 0,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [],
        positiveDeltas: [],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const output = encodeOpenMetrics2({
      samples: [
        count('composed'),
        sum('composed'),
        quantile('composed', 1, '0.5'),
        quantile('composed', 2, '0.9'),
        float('composed', 1, { job: 'api' }),
        quantile('missing_parts', 1, '0.5'),
        count('duplicate_quantile'),
        sum('duplicate_quantile'),
        quantile('duplicate_quantile', 1, '0.5'),
        quantile('duplicate_quantile', 2, '0.5'),
        count('low_quantile'),
        sum('low_quantile'),
        quantile('low_quantile', 1, '-0.1'),
        count('high_quantile'),
        sum('high_quantile'),
        quantile('high_quantile', 1, '1.1'),
        count('bad_sum'),
        sum('bad_sum', NaN),
        quantile('bad_sum', 1, '0.5'),
        count('negative_count', -1),
        sum('negative_count', 0),
        quantile('negative_count', 1, '0.5'),
        count('infinite_count', Infinity),
        sum('infinite_count'),
        quantile('infinite_count', 1, '0.5'),
        nativeCount,
        sum('native_count'),
        quantile('native_count', 1, '0.5'),
        count('native_quantile'),
        sum('native_quantile'),
        nativeQuantile,
      ],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'composed',
          type: 'summary',
          help: 'first help',
          unit: 'seconds',
        }),
        createMetricMetadata({
          metricFamilyName: 'composed',
          type: 'summary',
          help: 'second help',
          unit: 'milliseconds',
        }),
        ...[
          'missing_parts',
          'duplicate_quantile',
          'low_quantile',
          'high_quantile',
          'bad_sum',
          'negative_count',
          'infinite_count',
          'native_count',
          'native_quantile',
        ].map((metricFamilyName) =>
          createMetricMetadata({
            metricFamilyName,
            type: 'summary',
            help: '',
            unit: '',
          }),
        ),
      ],
    });

    expect(output).toContain('# TYPE composed unknown');
    expect(output).toContain('quantile:[0.5:1,0.9:2]');
    expect(output).toContain('st@5.000');
    expect(output).toContain('# TYPE native_quantile summary');
    expect(output).toContain('quantile:[0.5:NaN]');
    expect(output).toContain('missing_parts');
    expect(output).toContain('duplicate_quantile');
    expect(output).toContain('high_quantile');
  });

  test('retains malformed composites and reconstructs native and gauge histogram families', () => {
    const native = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'latency' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 2n,
        sum: 3,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveDeltas: [2n],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const duplicateExemplar = createExemplar({
      seriesLabels: native.labels,
      labels: [{ name: 'trace_id', value: 'same' }],
      value: 1,
      timestamp,
    });
    const output = encodeOpenMetrics2({
      samples: [
        native,
        float('latency_count', 2, { job: 'api' }),
        float('latency_sum', 3, { job: 'api' }),
        float('latency_bucket', 2, { job: 'api', le: '+Inf' }),
        float('queue_gcount', 2, { job: 'api' }),
        float('queue_gsum', 3, { job: 'api' }),
        float('queue_bucket', 2, { job: 'api', le: '+Inf' }),
        float('queue', 1, { job: 'api' }),
        float('broken_summary_count', 1.5, { job: 'api' }),
        float('broken_summary_sum', 1, { job: 'api' }),
        float('bad_quantile_count', 2, { job: 'api' }),
        float('bad_quantile_sum', 1, { job: 'api' }),
        float('bad_quantile', 1, { job: 'api', quantile: 'NaN' }),
        float('bad_quantile', 1, { job: 'api' }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'service_state' },
            { name: 'state', value: 'ready' },
          ]),
          timestamp,
          value: 2,
        }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'missing_state' },
          ]),
          timestamp,
          value: 1,
        }),
      ],
      exemplars: [duplicateExemplar, duplicateExemplar],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'latency',
          type: 'histogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'queue',
          type: 'gaugehistogram',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'broken_summary',
          type: 'summary',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'bad_quantile',
          type: 'summary',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'service_state',
          type: 'stateset',
          help: '',
          unit: '',
        }),
        createMetricMetadata({
          metricFamilyName: 'missing_state',
          type: 'stateset',
          help: '',
          unit: '',
        }),
      ],
    });

    expect(output).toContain('# TYPE latency histogram');
    expect(output).toContain(
      '{count:2,sum:3,schema:0,zero_threshold' +
        ':0,zero_count:0,positive_spans:[0:1],p' +
        'ositive_buckets:[2],bucket:[+Inf:2]}',
    );
    expect(output).toContain('# TYPE queue unknown');
    expect(output).toContain('{gcount:2,gsum:3,bucket:[+Inf:2]}');
    expect(output).toContain('# TYPE broken_summary_count unknown');
    expect(output).toContain('# TYPE bad_quantile unknown');
    expect(output).toContain('# TYPE service_state unknown');
    expect(output).toContain('# TYPE missing_state unknown');
    expect(output.match(/# \{trace_id="same"\}/gu)).toHaveLength(1);
  });

  test('reconstructs custom native gauge histograms alongside classic buckets', () => {
    const native = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'queue' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 2n,
        sum: 3,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        positiveSpans: [{ offset: 0, length: 1 }],
        negativeDeltas: [],
        positiveDeltas: [2n],
        customValues: [],
        counterResetHint: 'gauge',
      },
    });
    const output = encodeOpenMetrics2({
      samples: [
        native,
        float('queue_gcount', 2, { job: 'api' }),
        float('queue_gsum', 3, { job: 'api' }),
        float('queue_bucket', 2, { job: 'api', le: '+Inf' }),
      ],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'queue',
          type: 'gaugehistogram',
          help: '',
          unit: '',
        }),
      ],
    });

    expect(output).toContain('# TYPE queue gaugehistogram');
    expect(output).toContain('{gcount:2,gsum:3,bucket:[+Inf:2]}');
  });

  test('parses summary, classic histogram, native histogram and exemplar forms', () => {
    const parsed = parseOpenMetrics2(
      [
        '# HELP summary Summary',
        '# TYPE summary summary',
        'summary{job="api"} {count:2,sum:3,quantile:[0.5:1,0.9:2]} 1.5',
        '# TYPE buckets histogram',
        'buckets{job="api"} {count:2,sum:1,buck' +
          'et:[0.5:1,+Inf:2]} # {trace_id="xyz"} ' +
          '0.25 1.5',
        '# EOF',
      ].join('\n'),
      { timestamp },
    );
    expect(
      parsed.samples.map(
        (sample) =>
          sample.labels.find(({ name }) => name === '__name__')?.value,
      ),
    ).toEqual([
      'summary_count',
      'summary_sum',
      'summary',
      'summary',
      'buckets_count',
      'buckets_sum',
      'buckets_bucket',
      'buckets_bucket',
    ]);
    expect(parsed.exemplars).toHaveLength(1);
    expect(parsed.exemplars[0]?.seriesLabels).toContainEqual({
      name: 'le',
      value: '0.5',
    });

    const nativeText = encodeOpenMetrics2({
      samples: [histogram],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'latency',
          type: 'histogram',
          help: '',
          unit: '',
        }),
      ],
    });
    const nativeParsed = parseOpenMetrics2(nativeText, {
      timestamp,
      scrapeNativeHistograms: true,
    });
    expect(nativeParsed.samples).toHaveLength(1);
    expect(nativeParsed.samples[0]).toMatchObject({ kind: 'histogram' });
  });

  test('rejects malformed framing, duplicate families and invalid scalar or composite values', () => {
    expect(() =>
      parseOpenMetrics2('\uFEFFmetric 1\n# EOF', { timestamp }),
    ).toThrow('Byte order marks');
    expect(() => parseOpenMetrics2('metric 1\n\n# EOF', { timestamp })).toThrow(
      'Blank lines',
    );
    expect(() => parseOpenMetrics2('metric 1\r\n# EOF', { timestamp })).toThrow(
      'Carriage return',
    );
    expect(() => parseOpenMetrics2('metric 1', { timestamp })).toThrow(
      'must end with # EOF',
    );
    expect(() =>
      parseOpenMetrics2(
        '# TYPE metric gauge\nmetric 1\n# HELP metric doc\n# EOF',
        { timestamp },
      ),
    ).toThrow('metadata must precede its samples');
    expect(() =>
      parseOpenMetrics2('# TYPE metric gauge\n# TYPE metric gauge\n# EOF', {
        timestamp,
      }),
    ).toThrow('declares type more than once');
    expect(() =>
      parseOpenMetrics2('metric NaN\n# EOF', { timestamp }),
    ).not.toThrow();
    expect(() =>
      parseOpenMetrics2('# TYPE counter counter\ncounter NaN\n# EOF', {
        timestamp,
      }),
    ).toThrow('must not be NaN');
    expect(() =>
      parseOpenMetrics2('# TYPE service_info info\nservice_info 0\n# EOF', {
        timestamp,
      }),
    ).toThrow('must be 1');
    expect(() =>
      parseOpenMetrics2('# TYPE histogram histogram\nhistogram 1\n# EOF', {
        timestamp,
      }),
    ).toThrow('A composite value is required');
    expect(() =>
      parseOpenMetrics2('metric{job="api",job="worker"} 1\n# EOF', {
        timestamp,
      }),
    ).toThrow();
    expect(() =>
      parseOpenMetrics2('metric {count:1,sum:0,unknown:1}\n# EOF', {
        timestamp,
      }),
    ).toThrow('Unknown composite field');
  });

  test('covers OpenMetrics 2 syntax, metadata ordering, timestamps, and histogram validation', () => {
    const invalid = [
      '# COMMENT free-form comments are unsupported\n# EOF',
      '# TYPE metric unknown_type\n# EOF',
      '# TYPE requests info\n# EOF',
      '# UNIT metric bad-unit\n# EOF',
      '# HELP metric dangling\\\n# EOF',
      '"quoted metric" 1\n# EOF',
      '{metric,job="api"} 1\n# EOF',
      '{"metric",__name__="other"} 1\n# EOF',
      'metric{label="unterminated} 1\n# EOF',
      'metric{label="x",} 1\n# EOF',
      'metric{label="x"}1\n# EOF',
      'metric\n# EOF',
      'metric 1 not-a-timestamp\n# EOF',
      'metric 1 1 2\n# EOF',
      'metric 1 #{} 2 1\n# EOF',
      'metric_a 1\nmetric_b 1\nmetric_a 2\n# EOF',
      '# TYPE metric gauge\n# HELP metric help\n# HELP metric again\n# EOF',
      '# TYPE metric gauge\n# UNIT metric unit\n# UNIT metric other\n# EOF',
      '# TYPE histogram histogram\nhistogram {count:2,sum:1,bucket:[]}\n# EOF',
      '# TYPE histogram histogram\nhistogram ' +
        '{count:2,sum:1,bucket:[1:2,0:2,+Inf:2]' +
        '}\n# EOF',
      '# TYPE histogram histogram\nhistogram ' +
        '{count:2,sum:1,bucket:[1:1,+Inf:3]}\n# ' +
        'EOF',
      '# TYPE histogram histogram\nhistogram ' +
        '{count:2,sum:1,schema:9,zero_threshold' +
        ':0,zero_count:0}\n# EOF',
      '# TYPE histogram histogram\nhistogram ' +
        '{count:2,sum:1,schema:0,zero_threshold' +
        ':0,zero_count:0,positive_spans:[0:1]}\n' +
        '# EOF',
      '# TYPE histogram histogram\nhistogram ' +
        '{count:2,sum:1,schema:0,zero_threshold' +
        ':0,zero_count:0,positive_spans:[0:1],p' +
        'ositive_buckets:[-1]}\n# EOF',
      '# TYPE summary summary\nsummary ' +
        '{count:2,sum:1,quantile:[0.9:1,0.5:2]}\n' +
        '# EOF',
      '# TYPE summary summary\nsummary ' +
        '{count:2,sum:1,quantile:[0.5:1:2]}\n# ' +
        'EOF',
      '# TYPE states stateset\nstates{states=""} 2\n# EOF',
      '# TYPE info_info info\ninfo_info 0\n# EOF',
    ];
    for (const text of invalid) {
      expect(
        () =>
          parseOpenMetrics2(text, { timestamp, scrapeNativeHistograms: true }),
        text,
      ).toThrow();
    }
    expect(() =>
      parseOpenMetrics2('metric 1\n# EOF', { timestamp: Number.NaN }),
    ).toThrow('safe integer milliseconds');
    expect(() =>
      parseOpenMetrics2('metric 1\n# EOF', {
        timestamp,
        requireSampleTimestamps: true,
      }),
    ).toThrow('timestamp is required');

    const honored = parseOpenMetrics2(
      [
        '# TYPE "quoted.metric" counter',
        '# HELP "quoted.metric" A\\nquoted family',
        '{"quoted.metric","quoted ' +
          'label"="line\\nvalue"} 1.5 1.25 st@1.0 ' +
          '# {trace_id="trace"} 2 1.5',
        '# EOF',
      ].join('\n'),
      { timestamp, parseStartTimestamps: true },
    );
    expect(honored.samples[0]).toMatchObject({
      timestamp: 1_250,
      startTimestamp: 1_000,
      value: 1.5,
    });
    expect(honored.samples[0]?.labels).toContainEqual({
      name: 'quoted label',
      value: 'line\nvalue',
    });
    expect(honored.exemplars[0]?.timestamp).toBe(1_500);
    const ignored = parseOpenMetrics2('metric 1 1\n# EOF', {
      timestamp,
      honorTimestamps: false,
    });
    expect(ignored.samples[0]?.timestamp).toBe(timestamp);
    const gaugeHistogram = parseOpenMetrics2(
      [
        '# TYPE gauge_latency gaugehistogram',
        'gauge_latency {gcount:2.5,gsum:3.5,bucket:[1:1.5,+Inf:2.5]}',
        '# EOF',
      ].join('\n'),
      { timestamp },
    );
    expect(
      gaugeHistogram.samples.map(({ labels }) => labels[0]?.value),
    ).toEqual([
      'gauge_latency_gcount',
      'gauge_latency_gsum',
      'gauge_latency_bucket',
      'gauge_latency_bucket',
    ]);
    const nativeHistogram = parseOpenMetrics2(
      [
        '# TYPE native_latency histogram',
        'native_latency {count:3,sum:4,schema:0' +
          ',zero_threshold:0.1,zero_count:1,posit' +
          'ive_spans:[0:1],positive_buckets:[2]}',
        '# EOF',
      ].join('\n'),
      { timestamp, scrapeNativeHistograms: true },
    );
    expect(nativeHistogram.samples[0]).toMatchObject({
      kind: 'histogram',
      histogram: { representation: 'integer', count: 3n },
    });
    const fractionalHistogram = parseOpenMetrics2(
      [
        '# TYPE float_latency histogram',
        'float_latency {count:3,sum:4,schema:0,' +
          'zero_threshold:0.1,zero_count:1.5,posi' +
          'tive_spans:[0:1],positive_buckets:[1.5' +
          ']}',
        '# EOF',
      ].join('\n'),
      { timestamp, scrapeNativeHistograms: true },
    );
    expect(fractionalHistogram.samples[0]).toMatchObject({
      kind: 'histogram',
      histogram: { representation: 'float' },
    });
  });

  test('validates histogram edge fields and scalar type constraints', () => {
    const invalid = [
      '{} 1\n# EOF',
      'metric{job="api" 1\n# EOF',
      '# TYPE classic histogram\nclassic ' +
        '{count:1,sum:0,bucket:[+Inf:1.5]}\n# ' +
        'EOF',
      '# TYPE classic histogram\nclassic {count:1,sum:0,bucket:[1:1]}\n# EOF',
      '# TYPE native histogram\nnative ' +
        '{count:1,sum:0,schema:0,zero_threshold' +
        ':0,zero_count:0,positive_spans:[x:1],p' +
        'ositive_buckets:[1]}\n# EOF',
      '# TYPE native histogram\nnative ' +
        '{count:1.5,sum:0,schema:0,zero_thresho' +
        'ld:0,zero_count:0}\n# EOF',
      '# TYPE native histogram\nnative ' +
        '{count:1,sum:0,schema:0,zero_threshold' +
        ':0,zero_count:0,negative_spans:[0:1]}\n' +
        '# EOF',
      '# UNIT info_family unit\n# TYPE info_family info\n# EOF',
      '# UNIT states unit\n# TYPE states stateset\n# EOF',
      '# TYPE gauge gauge\ngauge 1 1 st@0.5\n# EOF',
      '# TYPE summary summary\n' +
        'summary{quantile="0.5"} ' +
        '{count:1,sum:1,quantile:[0.5:1]}\n# EOF',
      '# TYPE gauge gauge\ngauge {count:1,sum:0}\n# EOF',
      'unknown {count:1,sum:0}\n# EOF',
      '# TYPE histogram histogram\n' +
        'histogram{le="1"} {count:1,sum:0,schem' +
        'a:0,zero_threshold:0,zero_count:1}\n# ' +
        'EOF',
      '# TYPE histogram histogram\nhistogram {count:1,sum:0}\n# EOF',
      'unknown 1 1 st@0.5\n# EOF',
      '# TYPE states stateset\nstates{other="active"} 1\n# EOF',
    ];
    for (const text of invalid) {
      expect(
        () =>
          parseOpenMetrics2(text, { timestamp, scrapeNativeHistograms: true }),
        text,
      ).toThrow();
    }

    const fallback = parseOpenMetrics2(
      [
        '# TYPE fallback histogram',
        'fallback {count:2,sum:3,schema:0,zero_' +
          'threshold:0,zero_count:1,positive_span' +
          's:[0:1],positive_buckets:[1]}',
        '# EOF',
      ].join('\n'),
      { timestamp },
    );
    expect(fallback.samples.map(({ labels }) => labels[0]?.value)).toEqual([
      'fallback_count',
      'fallback_sum',
      'fallback_bucket',
    ]);
  });

  test('covers empty and unterminated label sets plus native histogram validation boundaries', () => {
    expect(
      parseOpenMetrics2('metric{} 1\n# EOF', { timestamp }).samples,
    ).toHaveLength(1);
    expect(() =>
      parseOpenMetrics2('metric{job="api",\n# EOF', { timestamp }),
    ).toThrow('Unterminated label set');
    expect(() =>
      parseOpenMetrics2(
        [
          '# TYPE native histogram',
          'native {count:1,sum:0,schema:0,zero_th' +
            'reshold:0,zero_count:1,positive_spans:' +
            '[0:1,-1:1],positive_buckets:[1,1]}',
          '# EOF',
        ].join('\n'),
        { timestamp, scrapeNativeHistograms: true },
      ),
    ).toThrow('Invalid positive_spans span');
    const negativeNative = parseOpenMetrics2(
      [
        '# TYPE negative_native histogram',
        'negative_native {count:2,sum:-1,schema' +
          ':0,zero_threshold:0,zero_count:0,negat' +
          'ive_spans:[0:1],negative_buckets:[2]}',
        '# EOF',
      ].join('\n'),
      { timestamp, scrapeNativeHistograms: true },
    );
    expect(negativeNative.samples[0]).toMatchObject({
      kind: 'histogram',
      histogram: { negativeDeltas: [2n] },
    });
    expect(() =>
      parseOpenMetrics2(
        [
          '# TYPE native histogram',
          'native {count:1.5,sum:0,schema:0,zero_threshold:0,zero_count:0}',
          '# EOF',
        ].join('\n'),
        { timestamp, scrapeNativeHistograms: true },
      ),
    ).toThrow('count must be a finite non-negative integer');
    expect(() =>
      parseOpenMetrics2(
        ['# TYPE info_info info', '# UNIT info_info seconds', '# EOF'].join(
          '\n',
        ),
        { timestamp },
      ),
    ).toThrow('info metrics must not declare a unit');
  });

  test('covers malformed scalar, label, metadata, and composite boundaries', () => {
    const danglingEscape = 'metric{label="dangling\\' + '\n# EOF';
    const danglingHelp = '# HELP metric dangling\\' + '\n# EOF';
    const invalid = [
      'metric{label=bare} 1\n# EOF',
      danglingEscape,
      '"" 1\n# EOF',
      '9metric 1\n# EOF',
      'metric{""="x"} 1\n# EOF',
      'metric{9bad="x"} 1\n# EOF',
      'metric{bad-name="x"} 1\n# EOF',
      'metric{label "value"} 1\n# EOF',
      '{job="api"} 1\n# EOF',
      'metric \n# EOF',
      'metric {count:1,sum:2\n# EOF',
      'metric # {trace_id="x"} 1 1\n# EOF',
      'metric not-a-number\n# EOF',
      'metric 1 1e300\n# EOF',
      'metric 1 # not-labels 2 1\n# EOF',
      'metric 1 # {trace_id="x"}\n# EOF',
      'metric 1 # {trace_id="x"} 2 \n# EOF',
      '# TYPE metric\n# EOF',
      danglingHelp,
      String.raw`metric {count: 1,sum:0}` + '\n# EOF',
      'metric {count}\n# EOF',
      'metric {count:1,count:2}\n# EOF',
      'metric {sum:1,count:1}\n# EOF',
      'metric {quantile:[0.5:1}\n# EOF',
      'metric {count:,sum:0}\n# EOF',
      'metric {count:1,quantile:[0.5:1]x}\n# EOF',
      'metric {count:1,quantile:[0.5:1],}\n# EOF',
      'metric {count:1,sum:1,quantile:0.5:1}\n# EOF',
      '# TYPE summary summary\nsummary {sum:1,quantile:[0.5:1]}\n# EOF',
      '# TYPE summary summary\nsummary {count:1.5,sum:1,quantile:[]}\n# EOF',
      '# TYPE summary summary\nsummary {count:1,sum:NaN,quantile:[]}\n# EOF',
      '# TYPE classic histogram\nclassic ' +
        '{count:2,sum:1,bucket:[1:2,+Inf:1]}\n# ' +
        'EOF',
      '# TYPE native histogram\nnative ' +
        '{count:1,sum:0,schema:no,zero_threshol' +
        'd:0,zero_count:0}\n# EOF',
      '# TYPE native histogram\nnative ' +
        '{count:1,sum:0,schema:0,zero_threshold' +
        ':-1,zero_count:0}\n# EOF',
      '# TYPE native histogram\nnative ' +
        '{count:1,sum:0,schema:0,zero_threshold' +
        ':0,zero_count:-1}\n# EOF',
      '# TYPE native histogram\nnative ' +
        '{count:1,sum:0,schema:0,zero_threshold' +
        ':0,zero_count:0,positive_spans:[0:1],p' +
        'ositive_buckets:1}\n# EOF',
      '# TYPE native histogram\nnative ' +
        '{count:18446744073709551615,sum:0,sche' +
        'ma:0,zero_threshold:0,zero_count:0,pos' +
        'itive_spans:[0:1],positive_buckets:[18' +
        '446744073709551615]}\n# EOF',
      '# TYPE summary summary\nsummary {count:1,sum:1,quantile:0.5:1}\n# EOF',
      'metric 1 # {__name__="bad"} 2 1\n# EOF',
      '# TYPE gauge gaugehistogram\ngauge ' +
        '{gcount:1,gsum:0,bucket:[+Inf:1]} ' +
        'st@0.5\n# EOF',
      'unknown_gauge {gcount:1,gsum:0,bucket:[+Inf:1]} st@0.5\n# EOF',
      '# TYPE gauge gaugehistogram\ngauge ' +
        '{gcount:-1,gsum:0,bucket:[+Inf:0]}\n# ' +
        'EOF',
      'metric 1 # {__name__="bad"} 2 1\n# EOF',
      '# TYPE counter counter\ncounter {count:1,sum:1}\n# EOF',
      'unknown {count:1,sum:0}\n# EOF',
    ];
    for (const text of invalid) {
      expect(
        () =>
          parseOpenMetrics2(text, { timestamp, scrapeNativeHistograms: true }),
        text,
      ).toThrow();
    }
  });

  test('covers quoted metric labels, histogram modes, exemplars, and metadata defaults', () => {
    expect(
      parseOpenMetrics2('{"quoted_metric"} 1\n# EOF', { timestamp }).samples,
    ).toHaveLength(1);
    expect(
      parseOpenMetrics2('negative -Inf\n# EOF', { timestamp }).samples[0]
        ?.value,
    ).toBe(Number.NEGATIVE_INFINITY);
    expect(
      parseOpenMetrics2('# HELP metric text\\q\n# EOF', { timestamp })
        .metadata[0]?.help,
    ).toBe('textq');
    expect(
      parseOpenMetrics2('# HELP metric help\n# EOF', { timestamp }).metadata[0]
        ?.type,
    ).toBe('unknown');
    expect(parseOpenMetrics2('# EOF\n', { timestamp }).samples).toHaveLength(0);
    expect(() => parseOpenMetrics2('# EOF\n\n', { timestamp })).toThrow(
      'No exposition data may follow # EOF',
    );

    const classic = parseOpenMetrics2(
      [
        '# TYPE buckets histogram',
        'buckets {count:2,sum:1,bucket:[0.5:1,+' +
          'Inf:2]} # {trace_id="middle"} 0.75 1 # ' +
          '{trace_id="nan"} NaN 2',
        '# EOF',
      ].join('\n'),
      { timestamp },
    );
    expect(classic.exemplars).toHaveLength(2);
    expect(
      classic.exemplars.map(
        ({ seriesLabels }) =>
          seriesLabels.find(({ name }) => name === 'le')?.value,
      ),
    ).toEqual(['+Inf', '+Inf']);

    const summaryExemplar = parseOpenMetrics2(
      [
        '# TYPE response_summary summary',
        'response_summary {count:1,sum:2,quanti' +
          'le:[0.5:2]} # {trace_id="summary"} 2 1',
        '# EOF',
      ].join('\n'),
      { timestamp },
    );
    expect(summaryExemplar.exemplars).toMatchObject([
      { labels: [{ name: 'trace_id', value: 'summary' }] },
    ]);

    const nativeFallbackExemplar = parseOpenMetrics2(
      [
        '# TYPE native_fallback histogram',
        'native_fallback {count:1,sum:1,schema:' +
          '0,zero_threshold:0,zero_count:1} # ' +
          '{trace_id="fallback"} 1 1',
        '# EOF',
      ].join('\n'),
      { timestamp },
    );
    expect(nativeFallbackExemplar.exemplars).toMatchObject([
      {
        seriesLabels: expect.arrayContaining([
          { name: '__name__', value: 'native_fallback_bucket' },
          { name: 'le', value: '+Inf' },
        ]),
      },
    ]);

    const nativeWithClassic = parseOpenMetrics2(
      [
        '# TYPE mixed histogram',
        'mixed {count:1,sum:1,schema:0,zero_thr' +
          'eshold:0,zero_count:1,bucket:[+Inf:1]} ' +
          'st@0.5 # {trace_id="native"} 1 1',
        '# EOF',
      ].join('\n'),
      {
        timestamp,
        scrapeNativeHistograms: true,
        alwaysScrapeClassicHistograms: true,
        parseStartTimestamps: true,
      },
    );
    expect(nativeWithClassic.samples).toHaveLength(4);
    expect(
      nativeWithClassic.samples.every(
        (sample) => sample.startTimestamp === 500,
      ),
    ).toBe(true);
    expect(nativeWithClassic.exemplars).toHaveLength(2);

    const nativeOnly = parseOpenMetrics2(
      [
        '# TYPE native_only histogram',
        'native_only {count:1,sum:1,schema:0,ze' +
          'ro_threshold:0,zero_count:1,bucket:[+I' +
          'nf:1]}',
        '# EOF',
      ].join('\n'),
      { timestamp, scrapeNativeHistograms: true },
    );
    expect(nativeOnly.samples).toHaveLength(1);

    const emptyNative = parseOpenMetrics2(
      [
        '# TYPE empty_native histogram',
        'empty_native {count:0,sum:0,schema:0,z' +
          'ero_threshold:0,zero_count:0,positive_' +
          'spans:[],positive_buckets:[]}',
        '# EOF',
      ].join('\n'),
      { timestamp, scrapeNativeHistograms: true },
    );
    expect(emptyNative.samples[0]).toMatchObject({
      kind: 'histogram',
      histogram: { count: 0n },
    });

    const gaugeFallback = parseOpenMetrics2(
      [
        '# TYPE gauge_fallback gaugehistogram',
        'gauge_fallback {gcount:1,gsum:1,schema' +
          ':0,zero_threshold:0,zero_count:1}',
        '# EOF',
      ].join('\n'),
      { timestamp },
    );
    expect(gaugeFallback.samples.map(({ labels }) => labels[0]?.value)).toEqual(
      ['gauge_fallback_gcount', 'gauge_fallback_gsum', 'gauge_fallback_bucket'],
    );

    const gauge = parseOpenMetrics2(
      [
        '# TYPE gauge_native gaugehistogram',
        'gauge_native {gcount:2,gsum:1,schema:0,zero_threshold:0,zero_count:0}',
        '# EOF',
      ].join('\n'),
      { timestamp, scrapeNativeHistograms: true },
    );
    expect(gauge.samples[0]).toMatchObject({
      kind: 'histogram',
      histogram: { representation: 'integer', counterResetHint: 'gauge' },
    });

    const floatGauge = parseOpenMetrics2(
      [
        '# TYPE float_gauge gaugehistogram',
        'float_gauge {gcount:2.5,gsum:1,schema:' +
          '0,zero_threshold:0,zero_count:0.5}',
        '# EOF',
      ].join('\n'),
      { timestamp, scrapeNativeHistograms: true },
    );
    expect(floatGauge.samples[0]).toMatchObject({
      kind: 'histogram',
      histogram: { representation: 'float', counterResetHint: 'gauge' },
    });

    const stateSet = parseOpenMetrics2(
      ['# TYPE active stateset', 'active{active="true"} 1', '# EOF'].join('\n'),
      { timestamp },
    );
    expect(stateSet.samples[0]?.value).toBe(1);
    expect(() =>
      parseOpenMetrics2(
        ['# TYPE inactive stateset', 'inactive{inactive=""} 0', '# EOF'].join(
          '\n',
        ),
        { timestamp },
      ),
    ).toThrow('label matching the metric family name');
  });
});

describe('histogram conversion and federation', () => {
  test('quotes UTF-8 federation names and escapes label values', () => {
    const sample = createSample({
      labels: normalizeLabels([
        { name: '__name__', value: '温度.metric' },
        { name: 'zone name', value: 'east "wing"\\core\nnext' },
      ]),
      timestamp: 1_000, value: 2,
    });
    const body = renderFederationResponse([sample], [], {}, undefined)
      .body.toString();
    expect(body).toContain('# TYPE "温度.metric" untyped');
    expect(body).toContain(
      String.raw`{"温度.metric",instance="",` +
        String.raw`"zone name"="east \"wing\"\\core\nnext"} 2 1000`,
    );
  });

  test('converts classic histogram groups cooperatively and updates related series references', async () => {
    const parsed = {
      samples: [
        float('duration_bucket', 1, { job: 'api', le: '0.5' }),
        float('duration_bucket', 3, { job: 'api', le: '+Inf' }),
        float('duration_sum', 2, { job: 'api' }),
        float('duration_count', 3, { job: 'api' }),
      ],
      exemplars: [
        createExemplar({
          seriesLabels: normalizeLabels([
            { name: '__name__', value: 'duration_bucket' },
            { name: 'job', value: 'api' },
            { name: 'le', value: '+Inf' },
          ]),
          labels: [{ name: 'trace_id', value: 'classic' }],
          value: 1,
          timestamp,
        }),
      ],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'duration',
          type: 'histogram',
          help: '',
          unit: '',
        }),
      ],
      explicitTimestampSeries: [
        labelsFingerprint(
          normalizeLabels([
            { name: '__name__', value: 'duration_bucket' },
            { name: 'job', value: 'api' },
            { name: 'le', value: '+Inf' },
          ]),
        ),
      ],
    };
    const converted = await convertClassicHistogramsToNHCBAsync(parsed, {
      keepClassicHistograms: false,
    });
    expect(converted.samples).toHaveLength(1);
    expect(converted.samples[0]).toMatchObject({ kind: 'histogram' });
    expect(converted.samples[0]?.labels).toContainEqual({
      name: '__name__',
      value: 'duration',
    });
    expect(converted.exemplars[0]?.seriesLabels).toEqual(
      converted.samples[0]?.labels,
    );
    expect(converted.explicitTimestampSeries).toContain(
      labelsFingerprint(converted.samples[0]!.labels),
    );

    const kept = await convertClassicHistogramsToNHCBAsync(parsed, {
      keepClassicHistograms: true,
    });
    expect(kept.samples).toHaveLength(parsed.samples.length + 1);
    expect(kept.samples).toContain(parsed.samples[0]);

    const nativeDuplicate = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'duration' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      histogram: histogram.histogram,
    });
    const duplicate = await convertClassicHistogramsToNHCBAsync(
      {
        ...parsed,
        samples: [...parsed.samples, nativeDuplicate],
      },
      { keepClassicHistograms: false },
    );
    expect(duplicate.samples).toEqual([...parsed.samples, nativeDuplicate]);
  });

  test('keeps unrelated samples and checks cancellation at cooperative checkpoints', async () => {
    const samples = [float('unrelated_metric', 1)];
    const parsed = {
      samples,
      exemplars: [],
      metadata: [] as ReturnType<typeof createMetricMetadata>[],
    };
    const unchanged = await convertClassicHistogramsToNHCBAsync(parsed, {
      keepClassicHistograms: false,
    });
    expect(unchanged.samples).toBe(samples);

    const controller = new AbortController();
    controller.abort(new Error('conversion cancelled'));
    await expect(
      convertClassicHistogramsToNHCBAsync(
        parsed,
        { keepClassicHistograms: false },
        controller.signal,
      ),
    ).rejects.toThrow('conversion cancelled');

    const explicitTimestampSeries = Array.from(
      { length: 1_024 },
      (_, index) => `series-${index}`,
    );
    const pending = convertClassicHistogramsToNHCBAsync(
      {
        samples: [],
        exemplars: [],
        metadata: [],
        explicitTimestampSeries,
      },
      { keepClassicHistograms: false },
    );
    const checkpointAbort = new AbortController();
    const aborting = convertClassicHistogramsToNHCBAsync(
      {
        samples: [],
        exemplars: [],
        metadata: [],
        explicitTimestampSeries,
      },
      { keepClassicHistograms: false },
      checkpointAbort.signal,
    );
    setImmediate(() =>
      checkpointAbort.abort(new Error('checkpoint cancelled')),
    );
    await expect(aborting).rejects.toThrow('checkpoint cancelled');
    await expect(pending).resolves.toMatchObject({ explicitTimestampSeries });
  });

  test('converts classic histogram components into native custom buckets', () => {
    const parsed = {
      samples: [
        float('duration_bucket', 1, { job: 'api', le: '0.5' }),
        float('duration_bucket', 3, { job: 'api', le: '+Inf' }),
        float('duration_sum', 2, { job: 'api' }),
        float('duration_count', 3, { job: 'api' }),
      ],
      exemplars: [],
      metadata: [
        createMetricMetadata({
          metricFamilyName: 'duration',
          type: 'histogram',
          help: '',
          unit: '',
        }),
      ],
      explicitTimestampSeries: [],
    };
    const converted = convertClassicHistogramsToNHCB(parsed, {
      keepClassicHistograms: false,
    });
    expect(converted.samples).toHaveLength(1);
    expect(converted.samples[0]).toMatchObject({
      kind: 'histogram',
      timestamp,
    });
    expect(converted.samples[0]?.labels).toContainEqual({
      name: '__name__',
      value: 'duration',
    });
    expect(
      convertClassicHistogramsToNHCB(
        { samples: [], exemplars: [], metadata: [] },
        { keepClassicHistograms: true },
      ),
    ).toMatchObject({
      samples: [],
      exemplars: [],
      explicitTimestampSeries: [],
    });
    expect(() =>
      convertClassicHistogramsToNHCB(
        { ...parsed, samples: [float('duration_bucket', 1)] },
        {
          keepClassicHistograms: true,
        },
      ),
    ).toThrow('without an le label');
    expect(() =>
      convertClassicHistogramsToNHCB(
        {
          ...parsed,
          samples: [
            float('duration_bucket', 2, { le: '1' }),
            float('duration_bucket', 1, { le: '2' }),
          ],
        },
        { keepClassicHistograms: true },
      ),
    ).toThrow('non-cumulative');

    const convert = (samples: readonly Sample[]) =>
      convertClassicHistogramsToNHCB(
        {
          samples,
          exemplars: [],
          metadata: parsed.metadata,
        },
        { keepClassicHistograms: true },
      );
    expect(() =>
      convert([float('duration_bucket', 1, { le: 'invalid' })]),
    ).toThrow('invalid le bound');
    expect(() =>
      convert([float('duration_bucket', -1, { le: '+Inf' })]),
    ).toThrow('invalid bucket count');
    expect(() =>
      convert([
        float('duration_bucket', 2, { le: '+Inf' }),
        float('duration_count', 1),
      ]),
    ).toThrow('overflow bucket larger than its count');
    expect(() => convert([float('duration_sum', 1)])).toThrow(
      'no count or bucket data',
    );
    expect(() =>
      convert([
        float('duration_bucket', 2, { le: '1' }),
        float('duration_count', 1),
      ]),
    ).toThrow('larger than its overflow bucket');
    expect(() =>
      convert([
        float('duration_bucket', 1, { le: '+Inf' }),
        float('duration_bucket', 2, { le: '+Inf' }),
      ]),
    ).toThrow('duplicate bucket bounds');
    expect(() =>
      convert([
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'duration_count' },
          ]),
          timestamp,
          value: 1,
          startTimestamp: 1,
        }),
        createSample({
          labels: normalizeLabels([
            { name: '__name__', value: 'duration_sum' },
          ]),
          timestamp,
          value: 1,
          startTimestamp: 2,
        }),
      ]),
    ).toThrow('inconsistent start timestamps');

    const bucketLabels = normalizeLabels([
      { name: '__name__', value: 'duration_bucket' },
      { name: 'job', value: 'api' },
      { name: 'le', value: '+Inf' },
    ]);
    const exemplar = createExemplar({
      seriesLabels: bucketLabels,
      labels: [{ name: 'trace_id', value: 'classic' }],
      value: 1,
      timestamp,
    });
    const withExemplar = convertClassicHistogramsToNHCB(
      {
        ...parsed,
        samples: parsed.samples,
        exemplars: [exemplar],
        explicitTimestampSeries: [labelsFingerprint(bucketLabels)],
      },
      { keepClassicHistograms: false },
    );
    expect(withExemplar.exemplars[0]?.seriesLabels).toEqual(
      withExemplar.samples[0]?.labels,
    );
    expect(withExemplar.explicitTimestampSeries).toContain(
      labelsFingerprint(withExemplar.samples[0]!.labels),
    );

    const nativeDuplicate = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'duration' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      histogram: histogram.histogram,
    });
    const keptNative = convertClassicHistogramsToNHCB(
      {
        ...parsed,
        samples: [...parsed.samples, nativeDuplicate],
      },
      { keepClassicHistograms: false },
    );
    expect(keptNative.samples).toContain(nativeDuplicate);
    expect(keptNative.samples).toHaveLength(parsed.samples.length + 1);
  });

  test('covers sparse, floating, incomplete, and unmatched classic histogram groups', () => {
    const metadata = [
      createMetricMetadata({
        metricFamilyName: 'duration',
        type: 'histogram',
        help: '',
        unit: '',
      }),
      createMetricMetadata({
        metricFamilyName: 'other',
        type: 'summary',
        help: '',
        unit: '',
      }),
    ];
    const convert = (samples: readonly Sample[]) =>
      convertClassicHistogramsToNHCB(
        {
          samples,
          exemplars: [],
          metadata,
        },
        { keepClassicHistograms: true },
      );

    const negativeInfinity = convert([
      float('duration_bucket', 0, { le: '-Inf' }),
      float('duration_bucket', 1, { le: '+Inf' }),
    ]).samples[0];
    expect(negativeInfinity).toMatchObject({
      kind: 'histogram',
      histogram: {
        schema: CUSTOM_BUCKET_SCHEMA,
        customValues: [Number.NEGATIVE_INFINITY],
      },
    });
    expect(() =>
      convert([
        float('duration_bucket', 0, { le: '-Inf' }),
        float('duration_bucket', 0, { le: '-Infinity' }),
      ]),
    ).toThrow('duplicate bucket bounds');

    const sparse = convert([
      float('duration_bucket', 1, { le: '0.5' }),
      float('duration_bucket', 1, { le: '1' }),
      float('duration_bucket', 3, { le: '+Inf' }),
    ]).samples[0];
    expect(sparse).toMatchObject({
      kind: 'histogram',
      histogram: {
        positiveSpans: [
          { offset: 0, length: 1 },
          { offset: 1, length: 1 },
        ],
      },
    });

    const countOnly = convert([float('duration_count', 2)]).samples[0];
    expect(countOnly).toMatchObject({
      kind: 'histogram',
      histogram: { count: 2n, sum: 0, customValues: [] },
    });
    const highestBucketAsCount = convert([
      float('duration_bucket', 3, { le: '1' }),
    ]).samples[0];
    expect(highestBucketAsCount).toMatchObject({
      kind: 'histogram',
      histogram: { count: 3n },
    });
    const fractional = convert([
      float('duration_bucket', 0.5, { le: '0.5' }),
      float('duration_bucket', 0.5, { le: '1' }),
      float('duration_bucket', 1.5, { le: '+Inf' }),
      float('duration_sum', 0.25),
    ]).samples[0];
    expect(fractional).toMatchObject({
      kind: 'histogram',
      histogram: {
        representation: 'float',
        count: 1.5,
        sum: 0.25,
        positiveCounts: [0.5, 1],
      },
    });
    const fractionalWithoutSum = convert([
      float('duration_count', 1.5, { job: 'batch' }),
    ]).samples[0];
    expect(fractionalWithoutSum).toMatchObject({
      kind: 'histogram',
      histogram: {
        representation: 'float',
        count: 1.5,
        sum: 0,
      },
    });

    const started = createSample({
      labels: normalizeLabels([{ name: '__name__', value: 'duration_count' }]),
      timestamp,
      startTimestamp: timestamp - 10,
      value: 2,
    });
    expect(convert([started]).samples[0]).toMatchObject({
      kind: 'histogram',
      startTimestamp: timestamp - 10,
    });
    expect(() =>
      convert([float('duration_count', Number.POSITIVE_INFINITY)]),
    ).toThrow('invalid count');
    expect(() =>
      convert([float('duration_count', 1), float('duration_count', 2)]),
    ).toThrow('duplicate count samples');
    expect(() =>
      convert([float('duration_sum', 1), float('duration_sum', 2)]),
    ).toThrow('duplicate sum samples');

    const nativeWithoutName = createNativeHistogramSample({
      labels: normalizeLabels([{ name: 'job', value: 'api' }]),
      timestamp,
      histogram: histogram.histogram,
    });
    const unmatchedNative = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'other' }]),
      timestamp,
      histogram: histogram.histogram,
    });
    const withoutName = createSample({
      labels: normalizeLabels([{ name: 'job', value: 'api' }]),
      timestamp,
      value: 1,
    });
    const unmatched = [
      withoutName,
      float('duration_gauge', 1),
      float('other_count', 1),
      nativeWithoutName,
      unmatchedNative,
    ];
    expect(convert(unmatched).samples).toEqual(unmatched);

    const orphanExemplar = createExemplar({
      seriesLabels: histogram.labels,
      labels: [{ name: 'trace_id', value: 'orphan' }],
      value: 1,
      timestamp,
    });
    const orphanResult = convertClassicHistogramsToNHCB(
      {
        samples: [float('duration_count', 1)],
        exemplars: [orphanExemplar],
        metadata,
      },
      { keepClassicHistograms: true },
    );
    expect(orphanResult.exemplars[0]).toBe(orphanExemplar);
  });

  test('federates float NHCB counts that round below their bucket total', () => {
    // 0.1 + 0.2 exceeds 0.3, so the count alone would make +Inf decrease.
    const nhcb = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'rounded' }]),
      timestamp,
      histogram: {
        representation: 'float',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 0.3,
        sum: 1,
        zeroCount: 0,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeCounts: [],
        positiveSpans: [{ offset: 0, length: 2 }],
        positiveCounts: [0.1, 0.2],
        customValues: [1],
      },
    });
    const text = renderFederationResponse([nhcb], [], {}, undefined)
      .body.toString();
    expect(text).toMatch(
      /rounded_bucket\{[^}]*le="\+Inf"\} 0\.30000000000000004 /u,
    );
    expect(text).toMatch(/rounded_count\{[^}]*\} 0\.30000000000000004 /u);
    const parsed = parsePrometheusProto(
      renderFederationResponse(
        [nhcb],
        [],
        {},
        'application/vnd.google.protobuf;proto=' +
          'io.prometheus.client.MetricFamily;encoding=delimited',
      ).body,
      { timestamp },
    );
    expect(JSON.stringify(parsed.samples)).toContain('0.30000000000000004');
  });

  test('negotiates federation formats, renders protocol payloads and parses selectors', () => {
    const sample = float('requests_total', 2, { job: 'api' });
    const exemplar = createExemplar({
      seriesLabels: histogram.labels,
      labels: [{ name: 'trace_id', value: 'abc' }],
      value: 1,
      timestamp,
    });
    const text = renderFederationResponse(
      [sample],
      [],
      { cluster: 'prod' },
      undefined,
    );
    expect(text.contentType).toContain('text/plain');
    expect(text.body.toString()).toContain('requests_total');
    const delimited = renderFederationResponse(
      [sample],
      [],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=delimited',
    );
    expect(delimited.contentType).toContain('encoding=delimited');
    expect(
      parsePrometheusProto(delimited.body, { timestamp }).samples[0],
    ).toMatchObject({ value: 2 });
    const protoText = renderFederationResponse(
      [sample],
      [],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=text',
    );
    expect(protoText.body.toString()).toContain('name: "requests_total"');
    const compact = renderFederationResponse(
      [sample],
      [],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=compact-text',
    );
    expect(compact.body.toString()).toContain('name: "requests_total"');
    const om2 = renderFederationResponse(
      [histogram],
      [exemplar],
      {},
      'application/openmetrics-text;version=2.0.0;q=1',
      true,
      [
        createMetricMetadata({
          metricFamilyName: 'latency',
          type: 'histogram',
          help: 'Latency',
          unit: 'seconds',
        }),
      ],
    );
    expect(om2.contentType).toContain('version=2.0.0');
    expect(om2.body.toString()).toContain('latency');
    expect(
      parseFederationMatcherSets(
        new URLSearchParams('match%5B%5D=%7Bjob%3D%22api%22%7D'),
      ),
    ).toEqual([[{ name: 'job', operator: '=', value: 'api' }]]);
    expect(() => parseFederationMatcherSets(new URLSearchParams()))
      .toThrow('At least one match[] parameter');
    expect(() =>
      parseFederationMatcherSets(new URLSearchParams('match%5B%5D=up%5B5m%5D')),
    ).toThrow('Expected a label selector');
  });

  test('negotiates federation media ranges, parameters, and quality values', () => {
    const contentType = (
      accept: string | undefined,
      enableOpenMetrics2 = false,
    ) =>
      renderFederationResponse([], [], {}, accept, enableOpenMetrics2)
        .contentType;
    const delimited =
      'proto=io.prometheus.client.MetricFamily;encoding=delimited';

    expect(contentType('  ')).toContain('text/plain');
    expect(
      contentType('text/plain; ignored; version="0.0.4"; q="0.8"'),
    ).toContain('text/plain');
    expect(contentType('text/plain; version=0.0.3')).toContain('text/plain');
    expect(contentType('text/plain; version="')).toContain('text/plain');
    expect(contentType('text/plain; q=1.001')).toContain('text/plain');
    expect(contentType('text/plain; version=0.0.4; version=0.0.3')).toContain(
      'text/plain',
    );

    expect(contentType(`*/*;${delimited}`)).toContain('encoding=delimited');
    expect(contentType(`application/*;${delimited}`)).toContain(
      'encoding=delimited',
    );
    expect(
      contentType(`application/vnd.google.protobuf;${delimited}`),
    ).toContain('encoding=delimited');
    expect(
      contentType(
        'application/vnd.google.protobuf; proto=other; encoding=delimited',
      ),
    ).toContain('text/plain');
    expect(
      contentType(
        'application/vnd.google.protobuf; ' +
          'proto=io.prometheus.client.MetricFamil' +
          'y; encoding=other',
      ),
    ).toContain('text/plain');

    expect(
      contentType(
        [
          `application/vnd.google.protobuf;${delimited};q=0.4`,
          `application/vnd.google.protobuf;${delimited};q=0.8`,
          `application/vnd.google.protobuf;${delimited};q=0.7`,
          'text/plain;q=0.6',
        ].join(','),
      ),
    ).toContain('encoding=delimited');
    expect(
      contentType(
        [
          `application/vnd.google.protobuf;${delimited};q=0.2`,
          `application/*;${delimited};q=0.8`,
          'text/plain;q=0.3',
        ].join(','),
      ),
    ).toContain('text/plain');

    expect(
      contentType(
        'application/openmetrics-text; version=2.0.0; charset="UTF-8"',
        true,
      ),
    ).toContain('version=2.0.0');
    expect(
      contentType(
        'application/openmetrics-text; version=2.0.0; charset=latin-1',
        true,
      ),
    ).toContain('text/plain');
    expect(
      contentType(
        'application/openmetrics-text; ' +
          'version=2.0.0; charset=utf-8; ' +
          'charset=latin-1',
        true,
      ),
    ).toContain('version=2.0.0');
    expect(
      contentType('application/openmetrics-text; version=2.0.0-rc', true),
    ).toContain('version=2.0.0-rc');
  });

  test('renders sparse floating custom histograms and federation edge samples', () => {
    const customLabels = normalizeLabels([
      { name: '__name__', value: 'fractional_custom' },
    ]);
    const custom = createNativeHistogramSample({
      labels: customLabels,
      timestamp,
      histogram: {
        representation: 'float',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 3,
        sum: 0.5,
        zeroCount: 0,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeCounts: [],
        positiveSpans: [
          { offset: 0, length: 1 },
          { offset: 1, length: 2 },
        ],
        positiveCounts: [1.25, 0.75, 0.5],
        customValues: [0.5, 1, 2],
      },
    });
    const specialExemplars = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
    ].map((value, index) =>
      createExemplar({
        seriesLabels: histogram.labels,
        labels: [{ name: 'trace_id', value: `special-${index}` }],
        value,
        timestamp,
      }),
    );

    const protoText = renderFederationResponse(
      [custom],
      [],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=text',
    );
    expect(protoText.body.toString()).toContain('sample_count_float: 3');
    expect(protoText.body.toString()).toContain('cumulative_count_float: 1.25');
    expect(protoText.body.toString()).toContain('cumulative_count_float: 2');
    const protoTextSpecialValues = renderFederationResponse(
      [histogram],
      specialExemplars,
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=text',
    ).body.toString();
    expect(protoTextSpecialValues).toContain('value: nan');
    expect(protoTextSpecialValues).toContain('value: inf');
    expect(protoTextSpecialValues).toContain('value: -inf');
    expect(protoTextSpecialValues).toContain('value: -0');

    const proto = renderFederationResponse(
      [custom],
      [],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=delimited',
    );
    expect(proto.body.length).toBeGreaterThan(0);

    const text = renderFederationResponse(
      [custom],
      [],
      { instance: 'global' },
      undefined,
    );
    expect(text.body.toString()).toContain('instance="global"');
    expect(text.body.toString()).toContain(
      'fractional_custom_bucket{instance="global",le="1"} 1.25',
    );
    expect(text.body.toString()).toContain(
      'fractional_custom_bucket{instance="global",le="2"} 2',
    );
    expect(text.body.toString()).toContain(
      'fractional_custom_bucket{instance="global",le="+Inf"} 3',
    );

    const unnamed = createSample({
      labels: normalizeLabels([{ name: 'job', value: 'api' }]),
      timestamp,
      value: 1,
    });
    expect(
      renderFederationResponse([unnamed], [], {}, undefined).body.toString(),
    ).toBe('');
    expect(
      renderFederationResponse([], [], {}, undefined).body.toString(),
    ).toBe('');

    const sameNameHistogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'shared' }]),
      timestamp,
      histogram: histogram.histogram,
    });
    const sameName = renderFederationResponse(
      [float('shared', 1), sameNameHistogram],
      [],
      {},
      undefined,
    ).body.toString();
    expect(sameName.indexOf('# TYPE shared histogram')).toBeLessThan(
      sameName.indexOf('# TYPE shared untyped'),
    );

    const sortedMetrics = renderFederationResponse(
      [
        float('sorted_metric', 1, { job: 'z' }),
        float('sorted_metric', 2, { job: 'a' }),
      ],
      [],
      {},
      undefined,
    ).body.toString();
    expect(sortedMetrics.indexOf('job="a"')).toBeLessThan(
      sortedMetrics.indexOf('job="z"'),
    );

    const negativeTimestamp = renderFederationResponse(
      [float('negative_timestamp', 1, {}, -1)],
      [],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=delimited',
    );
    expect(negativeTimestamp.body.length).toBeGreaterThan(0);
  });

  test('renders integer, floating, custom, gauge, and exemplared histograms in federation formats', () => {
    const labels = normalizeLabels([
      { name: '__name__', value: 'native_latency' },
      { name: 'job', value: 'api' },
    ]);
    const integerHistogram = createNativeHistogramSample({
      labels,
      timestamp,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 5n,
        sum: 3,
        zeroCount: 1n,
        zeroThreshold: 0.1,
        negativeSpans: [{ offset: -1, length: 1 }],
        negativeDeltas: [1n],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveDeltas: [3n],
        customValues: [],
        counterResetHint: 'unknown',
      },
    });
    const floatHistogram = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'floating_latency' },
      ]),
      timestamp,
      histogram: {
        representation: 'float',
        schema: 0,
        count: 3.5,
        sum: 4.5,
        zeroCount: 0.5,
        zeroThreshold: 0,
        negativeSpans: [{ offset: -1, length: 1 }],
        negativeCounts: [1],
        positiveSpans: [{ offset: 0, length: 1 }],
        positiveCounts: [2],
        customValues: [],
      },
    });
    const customHistogram = createNativeHistogramSample({
      labels: normalizeLabels([
        { name: '__name__', value: 'custom_latency' },
        { name: 'job', value: 'api' },
      ]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: CUSTOM_BUCKET_SCHEMA,
        count: 6n,
        sum: 6,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [{ offset: 0, length: 3 }],
        positiveDeltas: [1n, 1n, 1n],
        customValues: [0.5, 1],
      },
    });
    const gaugeHistogram = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'gauge_latency' }]),
      timestamp,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 1n,
        sum: 1,
        zeroCount: 1n,
        zeroThreshold: 1,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [],
        positiveDeltas: [],
        customValues: [],
        counterResetHint: 'gauge',
      },
    });
    const stale = createNativeHistogramSample({
      labels: normalizeLabels([{ name: '__name__', value: 'stale_histogram' }]),
      timestamp,
      stale: true,
      histogram: {
        representation: 'integer',
        schema: 0,
        count: 0n,
        sum: Number.NaN,
        zeroCount: 0n,
        zeroThreshold: 0,
        negativeSpans: [],
        negativeDeltas: [],
        positiveSpans: [],
        positiveDeltas: [],
        customValues: [],
      },
    });
    const exemplar = createExemplar({
      seriesLabels: integerHistogram.labels,
      labels: [{ name: 'trace_id', value: 'trace' }],
      timestamp,
      value: 0.25,
    });
    const futureExemplar = createExemplar({
      seriesLabels: integerHistogram.labels,
      labels: [{ name: 'trace_id', value: 'future' }],
      timestamp: timestamp + 1,
      value: 1,
    });
    const samples = [
      integerHistogram,
      floatHistogram,
      customHistogram,
      gaugeHistogram,
      stale,
    ];

    const proto = renderFederationResponse(
      samples,
      [exemplar, futureExemplar],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=delimited',
    );
    expect(proto.contentType).toContain('encoding=delimited');
    expect(proto.body.length).toBeGreaterThan(100);

    const protoText = renderFederationResponse(
      samples,
      [exemplar],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=text',
    );
    expect(protoText.body.toString()).toContain('sample_count: 5');
    expect(protoText.body.toString()).toContain('sample_count_float: 3.5');
    expect(protoText.body.toString()).toContain('negative_span {');
    expect(protoText.body.toString()).toContain('negative_count: 1');
    expect(protoText.body.toString()).toContain('trace_id');

    const compact = renderFederationResponse(
      samples,
      [exemplar],
      {},
      'application/vnd.google.protobuf;proto=' +
        'io.prometheus.client.MetricFamily;enco' +
        'ding=compact-text',
    );
    expect(compact.body.toString()).toContain('histogram { sample_count: 5');
    expect(compact.body.toString()).toContain('sample_count_float: 3.5');

    const text = renderFederationResponse(
      samples,
      [],
      { job: 'global', cluster: 'west' },
      undefined,
    );
    expect(text.body.toString()).toContain(
      '# TYPE gauge_latency gaugehistogram',
    );
    expect(text.body.toString()).toContain(
      'custom_latency_bucket{cluster="west",instance="",job="api",le="0.5"} 1',
    );
    expect(text.body.toString()).toContain(
      'custom_latency_bucket{cluster="west",instance="",job="api",le="+Inf"} 6',
    );
    expect(text.body.toString()).not.toContain('native_latency{');
    expect(text.body.toString()).not.toContain('stale_histogram');

    const openMetrics2Rc = renderFederationResponse(
      samples,
      [],
      {},
      'application/openmetrics-text;version=2.0.0-rc',
      true,
    );
    expect(openMetrics2Rc.contentType).toContain('version=2.0.0-rc');
    expect(openMetrics2Rc.body.toString()).toContain('native_latency');

    const emptyAccept = renderFederationResponse(
      [float('requests_total', 1)],
      [],
      {},
      'not-a-media-type',
    );
    expect(emptyAccept.contentType).toContain('text/plain');
    const disabledOpenMetrics2 = renderFederationResponse(
      [float('requests_total', 1)],
      [],
      {},
      'application/openmetrics-text;version=2.0.0',
      false,
    );
    expect(disabledOpenMetrics2.contentType).toContain('text/plain');

    const duplicate = createExemplar({
      seriesLabels: integerHistogram.labels,
      labels: [{ name: 'trace_id', value: 'trace' }],
      timestamp,
      value: 0.25,
    });
    expect(
      collectFederationExemplars([exemplar, duplicate, futureExemplar]),
    ).toEqual([duplicate, futureExemplar]);
    expect(
      parseFederationMatcherSets(
        new URLSearchParams('match%5B%5D=%7Bm%C3%A9tric%3D%22s%C3%AD%22%7D'),
        true,
      ),
    ).toEqual([[{ name: 'métric', operator: '=', value: 'sí' }]]);
    expect(() =>
      parseFederationMatcherSets(
        new URLSearchParams('match%5B%5D=up%20offset%201s'),
      ),
    ).toThrow('Expected a label selector');
  });
});
