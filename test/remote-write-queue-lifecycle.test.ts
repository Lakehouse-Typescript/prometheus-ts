import { expect, test } from 'vitest';
import type { RemoteWriteConfig } from '../src/config/index.js';
import {
  defaultRemoteWriteQueueConfig,
} from '../src/config/config-remote-write-parsers.js';
import { RemoteWriteQueue } from '../src/remote/write-manager-queue.js';

class LifecycleQueue extends RemoteWriteQueue {
  installResources(handle: object, client: object) {
    this.handle = handle as never;
    this.settings = { client } as never;
  }

  setWorker(worker: Promise<void>) {this.worker = worker;}
  read<T>(work: () => Promise<T>) {return this.withJournalRead(work);}
  beginRewrite() {return this.beginJournalRewrite();}
  finishRewrite() {this.endJournalRewrite();}
}

function queue() {
  const config: RemoteWriteConfig = {
    url: 'http://127.0.0.1:1/write', timeoutMs: 1_000,
    protobufMessage: 'prometheus.WriteRequest', mode: 'none',
    sendExemplars: false, sendNativeHistograms: true, sendMetadata: false,
    headers: {}, writeRelabelConfigs: [],
    queueConfig: defaultRemoteWriteQueueConfig,
  };
  return new LifecycleQueue(config, {}, '');
}

test('closes every resource even when shutdown fails', async () => {
  const instance = queue();
  const calls: string[] = [];
  const errors = ['worker', 'sync', 'file', 'client'].map((name) =>
    new Error(name));
  instance.installResources({
    sync: async () => {calls.push('sync'); throw errors[1];},
    close: async () => {calls.push('file'); throw errors[2];},
  }, {
    close: async () => {calls.push('client'); throw errors[3];},
  });
  instance.setWorker(Promise.reject(errors[0]));
  await expect(instance.stop()).rejects.toMatchObject({
    errors: [errors[0], expect.objectContaining({ errors: errors.slice(1) })],
  });
  expect(calls).toEqual(['sync', 'file', 'client']);
  await expect(instance.stop()).resolves.toBeUndefined();
});

test('waits for failed readers before rewriting the journal', async () => {
  const instance = queue();
  await expect(instance.read(async () => 1))
    .rejects.toThrow('not been prepared');
  instance.installResources({ sync: async () => {}, close: async () => {} },
    { close: async () => {} });
  const resume = Promise.withResolvers<void>();
  const failure = new Error('read failed');
  const first = instance.read(async () => {
    await resume.promise;
    throw failure;
  });
  const checked = expect(first).rejects.toBe(failure);
  let rewriting = false;
  const rewrite = instance.beginRewrite().then(() => {rewriting = true;});
  let readAgain = false;
  const second = instance.read(async () => {readAgain = true; return 2;});
  expect(rewriting).toBe(false);
  expect(readAgain).toBe(false);
  resume.resolve();
  await checked;
  await rewrite;
  expect(rewriting).toBe(true);
  expect(readAgain).toBe(false);
  instance.finishRewrite();
  await expect(second).resolves.toBe(2);
  await instance.close();
});
