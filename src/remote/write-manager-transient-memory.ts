type TransientMemoryWaiter = {
  bytes: number;
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  abort: () => void;
};

export class RemoteWriteTransientMemory {
  private readonly transientMemoryWaiters: TransientMemoryWaiter[] = [];
  private transientMemoryBytesReserved = 0;

  constructor(private readonly maximumBytes: () => number) {}

  acquire(bytes: number, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve(() => undefined);
        return;
      }
      let waiter: TransientMemoryWaiter;
      const abort = (): void => {
        const index = this.transientMemoryWaiters.indexOf(waiter);
        if (index < 0) {
          return;
        }
        this.transientMemoryWaiters.splice(index, 1);
        signal.removeEventListener('abort', abort);
        resolve(() => undefined);
        this.grantTransientMemoryWaiters();
      };
      waiter = { bytes, signal, resolve, abort };
      this.transientMemoryWaiters.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      this.grantTransientMemoryWaiters();
    });
  }

  private grantTransientMemoryWaiters(): void {
    const maximumBytes = this.maximumBytes();
    while (this.transientMemoryWaiters.length > 0) {
      const waiter = this.transientMemoryWaiters[0]!;
      if (waiter.signal.aborted) {
        this.transientMemoryWaiters.shift();
        waiter.signal.removeEventListener('abort', waiter.abort);
        waiter.resolve(() => undefined);
        continue;
      }
      const mayExceedLimitAlone =
        this.transientMemoryBytesReserved === 0 && waiter.bytes > maximumBytes;
      if (
        !mayExceedLimitAlone &&
        this.transientMemoryBytesReserved + waiter.bytes > maximumBytes
      ) {
        return;
      }
      this.transientMemoryWaiters.shift();
      waiter.signal.removeEventListener('abort', waiter.abort);
      this.transientMemoryBytesReserved += waiter.bytes;
      let released = false;
      waiter.resolve(() => {
        if (released) {
          return;
        }
        released = true;
        this.transientMemoryBytesReserved = Math.max(
          0,
          this.transientMemoryBytesReserved - waiter.bytes,
        );
        this.grantTransientMemoryWaiters();
      });
    }
  }
}
