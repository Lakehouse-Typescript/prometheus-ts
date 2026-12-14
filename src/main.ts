#!/usr/bin/env node
import { printCliHelp, printCliVersion } from './cli-info.js';
import { log } from './util/logger.js';

const args = process.argv.slice(2);

async function main(): Promise<void> {
  if (args.length === 1 && args[0] === '--version') {
    printCliVersion();
    return;
  }
  if (args.length === 1 && args[0] === '--help') {
    printCliHelp();
    return;
  }
  const { runCli } = await import('./cli.js');
  await runCli(args);
}

main().catch((error: unknown) => {
  log('error', error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
