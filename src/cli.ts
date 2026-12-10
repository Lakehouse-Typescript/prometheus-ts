#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { parseCliArguments } from './cli-options.js';
import { printCliHelp, printCliVersion } from './cli-info.js';
import { createCliRuntime, initializeCliRuntime } from './cli-runtime-setup.js';
import { configureCliReload } from './cli-runtime-reload.js';
import { runCliLifetime } from './cli-runtime-lifecycle.js';
import { log, setLogLevel } from './util/logger.js';

export { parseCliArguments, resolveExternalUrlForTls } from './cli-options.js';

export async function runCli(arguments_: readonly string[] = process.argv.slice(2)): Promise<void> {
  const options = parseCliArguments(arguments_);
  setLogLevel(options.logLevel);
  if (options.help) {printCliHelp(); return;}
  if (options.version) {printCliVersion(); return;}
  log('debug', `Starting prometheus-ts in ${options.agent ? 'agent' : 'server'} mode with configuration ${JSON.stringify(options.configFile)}`);
  const runtime = await createCliRuntime(options);
  await initializeCliRuntime(runtime);
  configureCliReload(runtime);
  await runCliLifetime(runtime);
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (entry === import.meta.url) {
  runCli().catch((error: unknown) => {
    log('error', error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
