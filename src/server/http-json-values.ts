const prometheusJsonValues = new WeakSet<object>();

export function markPrometheusJsonValue<T extends object>(value: T): T {
  prometheusJsonValues.add(value);
  return value;
}

export function isPrometheusJsonValue(value: unknown): value is object {
  return typeof value === 'object' && value !== null && prometheusJsonValues.has(value);
}
