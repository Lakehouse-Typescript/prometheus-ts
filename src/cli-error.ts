import { cliName } from './cli-name.js';

export class CliUsageError extends TypeError {}

export function describeCliError(error: unknown): string {
  if (error instanceof CliUsageError) return `${error.message}\nRun ${cliName} --help for usage.`;
  return error instanceof Error ? error.stack ?? error.message : String(error);
}
