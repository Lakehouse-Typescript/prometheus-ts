import type { OpenStackSdConfig } from '../config/index.js';

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {return String(value);}
  return '';
}

export function serviceEndpoint(
  catalog: readonly JsonRecord[],
  serviceType: string,
  region: string,
  availability: OpenStackSdConfig['availability'],
): string {
  for (const service of catalog) {
    if (text(service.type) !== serviceType) {continue;}
    const endpoints = array(service.endpoints).map((value) => record(value));
    const hasAvailability = (endpoint: JsonRecord): boolean => {
      if (text(endpoint.interface).length > 0) {
        return text(endpoint.interface) === availability && text(endpoint.url).length > 0;
      }
      return text(endpoint[availability + 'URL']).length > 0;
    };
    const matches = endpoints.filter((endpoint) => {
      const endpointRegion = text(endpoint.region_id) || text(endpoint.region);
      return endpointRegion === region && hasAvailability(endpoint);
    });
    const fallback = endpoints.filter((endpoint) =>
      text(endpoint.region_id).length === 0 && text(endpoint.region).length === 0 && hasAvailability(endpoint));
    const selected = [...matches, ...fallback][0];
    if (!selected) {continue;}
    const url = text(selected.interface).length === 0
      ? text(selected[availability + 'URL'])
      : text(selected.url);
    if (url.length > 0) {return url;}
  }
  throw new Error('OpenStack service catalog has no ' + availability + ' ' + serviceType + ' endpoint for region ' + region);
}
