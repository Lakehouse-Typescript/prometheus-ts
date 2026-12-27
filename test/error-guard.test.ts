import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  PromQLQueryCostLimitError, isPromQLQueryCostLimitError,
} from '../src/error-catalog.js';

test('cost errors narrow the limit name', () => {
  const error: unknown = new PromQLQueryCostLimitError(
    'max_samples_read', 1000,
  );
  assert.ok(isPromQLQueryCostLimitError(error));
  assert.ok(isPromQLQueryCostLimitError(
    error, 'max_series', 'max_samples_read',
  ));
  assert.equal(isPromQLQueryCostLimitError(error, 'max_series'), false);
  const other = { limitName: 'max_samples_read' };
  assert.equal(isPromQLQueryCostLimitError(other), false);
  assert.equal(isPromQLQueryCostLimitError(null), false);
});
