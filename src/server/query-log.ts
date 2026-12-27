import { open, type FileHandle } from 'node:fs/promises';
import type { PromQLQueryLogEntry, PromQLQueryLogger } from '../promql/query-log.js';

export class PrometheusQueryLog implements PromQLQueryLogger {
  private fileHandle: FileHandle | undefined;
  private writeQueue: Promise<void> = Promise.resolve();
  private failures = 0;

  async configure(path: string | undefined): Promise<void> {
    await this.enqueue(async () => {
      const nextHandle = path === undefined ? undefined : await open(path, 'a');
      const previousHandle = this.fileHandle;
      this.fileHandle = nextHandle;
      try {
        await previousHandle?.close();
      } catch (error) {
        this.fileHandle = previousHandle;
        await nextHandle?.close().catch(() => undefined);
        throw error;
      }
    });
  }

  log(entry: PromQLQueryLogEntry): void {
    let line: string;
    try {
      line = `${JSON.stringify(entry)}\n`;
    } catch {
      this.failures += 1;
      return;
    }
    void this.enqueue(async () => {
      const handle = this.fileHandle;
      if (!handle) {return;}
      try {
        await handle.appendFile(line, 'utf8');
      } catch {
        this.failures += 1;
      }
    });
  }

  getMetrics(): Readonly<{ enabled: boolean; failures: number }> {
    return Object.freeze({ enabled: this.fileHandle !== undefined, failures: this.failures });
  }

  /** Calls `close()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async close(): Promise<void> {
    await this.enqueue(async () => {
      const handle = this.fileHandle;
      this.fileHandle = undefined;
      await handle?.close();
    });
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.catch(() => undefined);
    return result;
  }
}
