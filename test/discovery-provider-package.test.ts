import { expect, test } from 'vitest';
import { loadProviderPackage } from '../src/discovery/provider-package.js';

test('loads provider packages and reports missing optional dependencies', async () => {
  const assertModule = await loadProviderPackage<{ strict: unknown }>(
    'node:assert/strict',
    'Node',
  );
  expect(assertModule.strict).toBeDefined();

  const missingPackage = [
    'prometheus-ts-optional-provider',
    process.pid,
    Date.now(),
  ].join('-');
  let failure: unknown;
  try {
    await loadProviderPackage(missingPackage, 'Example provider');
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain(
    `Example provider discovery requires the optional ` +
      `${missingPackage} package`,
  );
  expect((failure as Error).cause).toBeDefined();
});

test('preserves unrelated provider import errors', async () => {
  await expect(
    loadProviderPackage(
      'node:prometheus-ts-unknown-builtin',
      'Example provider',
    ),
  ).rejects.toMatchObject({ code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
});
