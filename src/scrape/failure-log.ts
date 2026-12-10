import { open, type FileHandle } from 'node:fs/promises';

export type ScrapeFailureLogEntry = Readonly<{
  time: string;
  level: 'ERROR';
  msg: 'Scrape failed';
  job_name: string;
  target: string;
  err: string;
}>;

export class PrometheusScrapeFailureLog {
  private handles = new Map<string, FileHandle>();
  private writeQueue: Promise<void> = Promise.resolve();
  private failures = 0;

  async validate(paths: readonly string[]): Promise<void> {
    for (const path of new Set(paths)) {
      const handle = await open(path, 'a');
      await handle.close();
    }
  }

  async configure(paths: readonly string[]): Promise<void> {
    await this.enqueue(async () => {
      const nextHandles = new Map<string, FileHandle>();
      try {
        for (const path of new Set(paths)) {nextHandles.set(path, await open(path, 'a'));}
      } catch (error) {
        await Promise.allSettled([...nextHandles.values()].map((handle) => handle.close()));
        throw error;
      }
      const previousHandles = this.handles;
      this.handles = nextHandles;
      const closed = await Promise.allSettled([...previousHandles.values()].map((handle) => handle.close()));
      this.failures += closed.filter((result) => result.status === 'rejected').length;
    });
  }

  log(path: string | undefined, entry: ScrapeFailureLogEntry): void {
    if (path === undefined) {return;}
    let line: string;
    try {
      line = `${JSON.stringify(entry)}\n`;
    } catch {
      this.failures += 1;
      return;
    }
    void this.enqueue(async () => {
      const handle = this.handles.get(path);
      if (!handle) {return;}
      try {
        await handle.appendFile(line, 'utf8');
      } catch {
        this.failures += 1;
      }
    });
  }

  getMetrics(): Readonly<{ enabled: boolean; failures: number }> {
    return Object.freeze({ enabled: this.handles.size > 0, failures: this.failures });
  }

  async close(): Promise<void> {
    await this.configure([]);
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.catch(() => undefined);
    return result;
  }
}
