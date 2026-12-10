#!/usr/bin/env node
import { printCliHelp, printCliVersion } from './cli-info.js';
import { log } from './util/logger.js';

const arguments_ = process.argv.slice(2);

async function main(): Promise<void> {
  if (arguments_.length === 1 && arguments_[0] === '--version') {
    printCliVersion();
    return;
  }
  if (arguments_.length === 1 && arguments_[0] === '--help') {
    printCliHelp();
    return;
  }
  const { runCli } = await import('./cli.js');
  await runCli(arguments_);
}

main().catch((error: unknown) => {
  log('error', error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
