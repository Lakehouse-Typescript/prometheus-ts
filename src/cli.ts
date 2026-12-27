#!/usr/bin/env node
import { CliUsageError, describeCliError } from './cli-error.js';
import { cliName } from './cli-name.js';
import { pathToFileURL } from 'node:url';
import { parseCliArguments } from './cli-options.js';
import { printCliHelp, printCliVersion } from './cli-info.js';
import { createCliRuntime, initializeCliRuntime } from './cli-runtime-setup.js';
import { configureCliReload } from './cli-runtime-reload.js';
import { runCliLifetime } from './cli-runtime-lifecycle.js';
import { log, setLogLevel } from './util/logger.js';

export { parseCliArguments, resolveExternalUrlForTls } from './cli-options.js';

export async function runCli(
  args: readonly string[] = process.argv.slice(2),
): Promise<void> {
  let options: ReturnType<typeof parseCliArguments>;
  try {
    options = parseCliArguments(args);
  } catch (error) {
    if (!(error instanceof TypeError)) {throw error;}
    throw new CliUsageError(error.message, { cause: error });
  }
  setLogLevel(options.logLevel);
  if (options.help) {printCliHelp(); return;}
  if (options.version) {printCliVersion(); return;}
  log('debug', `Starting ${cliName} in ${options.agent ? 'agent' : 'server'} mode with configuration ${JSON.stringify(options.configFile)}`);
  const runtime = await createCliRuntime(options);
  await initializeCliRuntime(runtime);
  configureCliReload(runtime);
  await runCliLifetime(runtime);
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (entry === import.meta.url) {
  runCli().catch((error: unknown) => {
    log('error', describeCliError(error));
    process.exitCode = 1;
  });
}
