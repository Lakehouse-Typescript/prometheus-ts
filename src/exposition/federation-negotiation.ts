export type FederationFormat = 'proto-delimited' | 'proto-text' | 'proto-compact' | 'openmetrics2' | 'openmetrics2-rc' | 'text';

type AcceptRange = Readonly<{
  mediaType: string;
  parameters: ReadonlyMap<string, string>;
  quality: number;
}>;

function openMetricsVersion(format: FederationFormat): string | undefined {
  if (format === 'openmetrics2') {return '2.0.0';}
  if (format === 'openmetrics2-rc') {return '2.0.0-rc';}
  return undefined;
}

function mediaTypeForFormat(format: FederationFormat, version: string | undefined): string {
  if (format === 'text') {return 'text/plain';}
  if (version) {return 'application/openmetrics-text';}
  return 'application/vnd.google.protobuf';
}

function protoEncodingForFormat(format: FederationFormat): string | undefined {
  if (format === 'proto-delimited') {return 'delimited';}
  if (format === 'proto-text') {return 'text';}
  if (format === 'proto-compact') {return 'compact-text';}
  return undefined;
}

function parseAcceptRange(value: string): AcceptRange | undefined {
  const parts = value.split(';');
  const mediaType = parts.shift()?.trim().toLowerCase();
  if (!mediaType || !/^(?:\*|[!#$%&'*+.^_`|~0-9a-z-]+)\/(?:\*|[!#$%&'*+.^_`|~0-9a-z-]+)$/u.test(mediaType)) {return undefined;}
  const parameters = new Map<string, string>();
  let quality = 1;
  for (const part of parts) {
    const separator = part.indexOf('=');
    if (separator <= 0) {continue;}
    const name = part.slice(0, separator).trim().toLowerCase();
    let parameter = part.slice(separator + 1).trim();
    if (parameter.startsWith('"') && parameter.endsWith('"') && parameter.length >= 2) {
      parameter = parameter.slice(1, -1);
    }
    if (name === 'q') {
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.test(parameter)) {return undefined;}
      quality = Number(parameter);
    } else if (name && !parameters.has(name)) {
      parameters.set(name, parameter);
    }
  }
  return Object.freeze({ mediaType, parameters, quality });
}

function acceptedQuality(accept: readonly AcceptRange[], format: FederationFormat): number {
  const openMetricsVersionValue = openMetricsVersion(format);
  const mediaType = mediaTypeForFormat(format, openMetricsVersionValue);
  const protoEncoding = protoEncodingForFormat(format);

  let bestQuality = 0;
  let bestSpecificity = -1;
  for (const candidate of accept) {
    const [candidateType, candidateSubtype] = candidate.mediaType.split('/');
    const [type, subtype] = mediaType.split('/');
    if ((candidateType !== '*' && candidateType !== type)
      || (candidateSubtype !== '*' && candidateSubtype !== subtype)) {continue;}
    if (openMetricsVersionValue) {
      if (candidate.parameters.get('version') !== openMetricsVersionValue) {continue;}
      const charset = candidate.parameters.get('charset');
      if (charset !== undefined && charset.toLowerCase() !== 'utf-8') {continue;}
    } else if (protoEncoding) {
      if (candidate.parameters.get('proto') !== 'io.prometheus.client.MetricFamily'
        || candidate.parameters.get('encoding') !== protoEncoding) {continue;}
    } else {
      const version = candidate.parameters.get('version');
      if (version !== undefined && version !== '0.0.4') {continue;}
    }
    let specificity = 1;
    if (candidate.mediaType === mediaType) {specificity = 2;}
    else if (candidateType === '*') {specificity = 0;}
    if (specificity > bestSpecificity || (specificity === bestSpecificity && candidate.quality > bestQuality)) {
      bestSpecificity = specificity;
      bestQuality = candidate.quality;
    }
  }
  return bestQuality;
}

export function negotiateFederationFormat(header: string | undefined, enableOpenMetrics2: boolean): FederationFormat {
  if (!header?.trim()) {return 'text';}
  const accept = header.split(',').map(parseAcceptRange)
    .filter((candidate): candidate is AcceptRange => candidate !== undefined);
  const formats: readonly FederationFormat[] = enableOpenMetrics2
    ? ['proto-delimited', 'proto-text', 'proto-compact', 'openmetrics2', 'openmetrics2-rc', 'text']
    : ['proto-delimited', 'proto-text', 'proto-compact', 'text'];
  let selected: FederationFormat = 'text';
  let selectedQuality = 0;
  for (const format of formats) {
    const quality = acceptedQuality(accept, format);
    if (quality > selectedQuality) {
      selected = format;
      selectedQuality = quality;
    }
  }
  return selected;
}
