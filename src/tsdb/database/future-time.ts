export const DEFAULT_MAX_FUTURE_TIME_MS = 10 * 60_000;

export function latestAllowedTimestamp(
  maxFutureTimeMs: number,
  now = Date.now(),
): number {
  return Math.min(Number.MAX_SAFE_INTEGER, now + maxFutureTimeMs);
}
