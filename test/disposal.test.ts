import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  PrometheusQueryLog,
  PrometheusTracingManager,
  RemoteReadManager,
  RemoteWriteManager,
} from '../src/index.js';

test('PrometheusQueryLog forwards close failures on disposal', async () => {
  const resource = Object.create(PrometheusQueryLog.prototype);
  const failure = new Error('Cleanup failed');
  let calls = 0;
  resource.close = async () => {
    calls++;
    throw failure;
  };
  await assert.rejects(
    resource[Symbol.asyncDispose](), error => error === failure,
  );
  assert.equal(calls, 1);
});

test('PrometheusTracingManager forwards shutdown failures', async () => {
  const resource = Object.create(PrometheusTracingManager.prototype);
  const failure = new Error('Cleanup failed');
  let calls = 0;
  resource.shutdown = async () => {
    calls++;
    throw failure;
  };
  await assert.rejects(
    resource[Symbol.asyncDispose](), error => error === failure,
  );
  assert.equal(calls, 1);
});

for (const Resource of [RemoteReadManager, RemoteWriteManager]) {
  test(`${Resource.name} forwards stop failures on disposal`, async () => {
    const resource = Object.create(Resource.prototype);
    const failure = new Error('Cleanup failed');
    let calls = 0;
    resource.stop = async () => {
      calls++;
      throw failure;
    };
    await assert.rejects(
      resource[Symbol.asyncDispose](), error => error === failure,
    );
    assert.equal(calls, 1);
  });
}
