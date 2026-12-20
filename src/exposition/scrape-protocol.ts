import type {
  MetricNameEscapingScheme,
  ScrapeProtocol,
} from '../config/index.js';

const protocolContentTypes: Readonly<Record<ScrapeProtocol, string>> =
  Object.freeze({
    PrometheusProto:
      'application/vnd.google.protobuf;proto=' +
      'io.prometheus.client.MetricFamily;enco' +
      'ding=delimited',
    'PrometheusText0.0.4': 'text/plain;version=0.0.4',
    'PrometheusText1.0.0': 'text/plain;version=1.0.0',
    'OpenMetricsText0.0.1': 'application/openmetrics-text;version=0.0.1',
    'OpenMetricsText1.0.0': 'application/openmetrics-text;version=1.0.0',
    'OpenMetricsText2.0.0': 'application/openmetrics-text;version=2.0.0',
    'OpenMetricsText2.0.0-rc': 'application/openmetrics-text;version=2.0.0-rc',
  });

export function createScrapeAcceptHeader(
  protocols: readonly ScrapeProtocol[],
  escapingScheme: MetricNameEscapingScheme,
): string {
  if (protocols.length === 0) {
    throw new TypeError('At least one scrape protocol is required');
  }
  const fields = protocols.map((protocol, index) => {
    let value = protocolContentTypes[protocol];
    if (
      protocol === 'PrometheusText1.0.0' ||
      protocol === 'OpenMetricsText1.0.0'
    ) {
      value += `;escaping=${escapingScheme}`;
    }
    return `${value};q=0.${protocols.length + 1 - index}`;
  });
  fields.push(`*/*;q=0.1`);
  return fields.join(',');
}

function parseContentType(
  value: string,
):
  | Readonly<{ mediaType: string; parameters: ReadonlyMap<string, string> }>
  | undefined {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
    } else if (quoted && character === '\\') {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && character === ';') {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  if (quoted || escaped) {return undefined;}
  parts.push(value.slice(start));
  const mediaType = parts.shift()?.trim().toLowerCase();
  if (
    !mediaType ||
    !/^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/u.test(mediaType)
  ) {
    return undefined;
  }
  const parameters = new Map<string, string>();
  for (const part of parts) {
    const separator = part.indexOf('=');
    if (separator <= 0) {
      return undefined;
    }
    const name = part.slice(0, separator).trim().toLowerCase();
    let parameter = part.slice(separator + 1).trim();
    if (
      !/^[!#$%&'*+.^_`|~0-9a-z-]+$/u.test(name) ||
      !parameter ||
      parameters.has(name)
    ) {
      return undefined;
    }
    if (
      parameter.startsWith('"') &&
      parameter.endsWith('"') &&
      parameter.length >= 2
    ) {
      parameter = parameter.slice(1, -1).replace(/\\(.)/gu, '$1');
    } else if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/iu.test(parameter)) {
      return undefined;
    }
    parameters.set(name, parameter);
  }
  return Object.freeze({ mediaType, parameters });
}

function validEscapingScheme(
  value: string | undefined,
): value is MetricNameEscapingScheme {
  return (
    value === 'allow-utf-8' ||
    value === 'underscores' ||
    value === 'dots' ||
    value === 'values'
  );
}

export function resolveScrapeProtocol(
  contentType: string | null,
  fallback?: ScrapeProtocol,
  enableOpenMetrics2 = false,
): ScrapeProtocol {
  const parsed =
    contentType === null ? undefined : parseContentType(contentType);
  if (!parsed) {
    return fallback ?? 'PrometheusText0.0.4';
  }
  const openMetrics2 = openMetrics2Protocol(
    parsed,
    enableOpenMetrics2,
    fallback,
  );
  if (openMetrics2) {
    return openMetrics2;
  }
  return recognizedProtocol(parsed) ?? fallback ?? 'PrometheusText0.0.4';
}

function openMetrics2Protocol(
  parsed: Readonly<{
    mediaType: string;
    parameters: ReadonlyMap<string, string>;
  }>,
  enabled: boolean,
  fallback: ScrapeProtocol | undefined,
): ScrapeProtocol | undefined {
  if (parsed.mediaType !== 'application/openmetrics-text') {
    return undefined;
  }
  const version = parsed.parameters.get('version');
  if (version !== '2.0.0' && version !== '2.0.0-rc') {
    return undefined;
  }
  if (!enabled) {
    if (fallback) {
      return fallback;
    }
    throw new TypeError(
      'OpenMetrics 2.0 scraping requires --enable-feature=openmetrics2',
    );
  }
  return version === '2.0.0'
    ? 'OpenMetricsText2.0.0'
    : 'OpenMetricsText2.0.0-rc';
}

function recognizedProtocol(
  parsed: Readonly<{
    mediaType: string;
    parameters: ReadonlyMap<string, string>;
  }>,
): ScrapeProtocol | undefined {
  const version = parsed.parameters.get('version');
  if (
    parsed.mediaType === 'application/vnd.google.protobuf' &&
    parsed.parameters.get('proto') === 'io.prometheus.client.MetricFamily' &&
    parsed.parameters.get('encoding') === 'delimited'
  ) {
    return 'PrometheusProto';
  }
  if (parsed.mediaType === 'text/plain' && version !== '1.0.0') {
    return 'PrometheusText0.0.4';
  }
  if (parsed.mediaType === 'text/plain' && version === '1.0.0') {
    return 'PrometheusText1.0.0';
  }
  if (
    parsed.mediaType === 'application/openmetrics-text' &&
    version === '0.0.1'
  ) {
    return 'OpenMetricsText0.0.1';
  }
  if (parsed.mediaType === 'application/openmetrics-text') {
    return 'OpenMetricsText1.0.0';
  }
  return undefined;
}

export function resolveScrapeMetricNameEscapingScheme(
  contentType: string | null,
  fallback: MetricNameEscapingScheme = 'underscores',
): MetricNameEscapingScheme {
  const parsed =
    contentType === null ? undefined : parseContentType(contentType);
  const escaping = parsed?.parameters.get('escaping');
  return validEscapingScheme(escaping) ? escaping : fallback;
}
