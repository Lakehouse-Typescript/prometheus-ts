export function retentionCutoff(
  newestTime: number | undefined,
  durationMs: number,
  now = Date.now(),
): number | undefined {
  if (durationMs === 0 || newestTime === undefined
    || newestTime === Number.MIN_SAFE_INTEGER) {
    return undefined;
  }
  return Math.max(Number.MIN_SAFE_INTEGER, Math.min(newestTime,
    now) - durationMs);
}
