import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { describe, expect, test } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { PrometheusTracingManager } from '../src/tracing/manager.js';

describe('tracing with a host context manager', () => {
  test('keeps an existing global context manager when enabling tracing', async () => {
    const existingManager = new AsyncLocalStorageContextManager().enable();
    expect(context.setGlobalContextManager(existingManager)).toBe(true);
    const manager = new PrometheusTracingManager();

    await manager.configure(parsePrometheusConfig({ tracing: {
      client_type: 'http', endpoint: 'http://127.0.0.1:4318', insecure: true, sampling_fraction: 0,
    } }).tracing);

    expect(manager.enabled).toBe(true);
    await manager.shutdown();
    existingManager.disable();
  });
});
