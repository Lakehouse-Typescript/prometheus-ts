export const logLevels = Object.freeze(['error', 'warn', 'info', 'debug'] as const);

export type LogLevel = typeof logLevels[number];

const logLevelRank: Readonly<Record<LogLevel, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
});

let configuredLogLevel: LogLevel = 'info';

export function isLogLevel(value: string): value is LogLevel {
  return logLevels.some((level) => level === value);
}

export function setLogLevel(level: LogLevel): void {
  configuredLogLevel = level;
}

export function log(level: LogLevel, message: string): void {
  if (logLevelRank[level] > logLevelRank[configuredLogLevel]) {return;}
  const line = message
    .replaceAll(/\r\n?/gu, '\n')
    .replaceAll(/[\u2028\u2029]/gu, '\n')
    .replace(/\n+$/u, '')
    .replaceAll('\n', ' | ')
    // oxlint-disable-next-line no-control-regex -- Logs replace controls before terminal output.
    .replaceAll(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .trimEnd();
  process.stderr.write(`${level.toUpperCase()}: ${line}\n`);
}
