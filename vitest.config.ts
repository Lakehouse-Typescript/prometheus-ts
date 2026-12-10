import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    maxWorkers: 4,
    testTimeout: 30_000,
    alias: {
      zookeeper: fileURLToPath(new URL('./test/mocks/zookeeper.ts', import.meta.url)),
    },
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      thresholds: {
        lines: 96,
      },
      reporter: ['text', 'json-summary'],
    },
  },
});
