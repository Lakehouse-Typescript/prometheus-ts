export function formatConfigDuration(milliseconds: number): string {
  for (const [unit, factor] of [
    ['y', 31_536_000_000], ['w', 604_800_000], ['d', 86_400_000],
    ['h', 3_600_000], ['m', 60_000], ['s', 1_000], ['ms', 1],
  ] as const) {
    if (milliseconds % factor === 0) {return `${milliseconds / factor}${unit}`;}
  }
  return `${milliseconds}ms`;
}

export function formatConfigBytes(bytes: number): string {
  if (bytes === 0) {return '0B';}
  for (const [unit, factor] of [
    ['EB', 1_024 ** 6], ['PB', 1_024 ** 5], ['TB', 1_024 ** 4],
    ['GB', 1_024 ** 3], ['MB', 1_024 ** 2], ['KB', 1_024], ['B', 1],
  ] as const) {
    if (bytes % factor === 0) {return `${bytes / factor}${unit}`;}
  }
  return `${bytes}B`;
}
