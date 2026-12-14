import { createRequire } from 'node:module';

const packageManifest = createRequire(import.meta.url)('../package.json') as {
  version: string;
};

export const PROMETHEUS_TS_VERSION: string = packageManifest.version;
