const defaultInFlightBytes = 256 * 1024 * 1024;

export class RemoteWriteDecodeBudget {
  private reservedBytes = 0;

  constructor(private readonly limit = defaultInFlightBytes) {}

  reserve(bytes: number): (() => void) | undefined {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError('Remote write size must be a non-negative integer');
    }
    if (bytes > this.limit - this.reservedBytes) {return undefined;}
    this.reservedBytes += bytes;
    let released = false;
    return () => {
      if (released) {return;}
      released = true;
      this.reservedBytes -= bytes;
    };
  }
}

export const remoteWriteDecodeBudget = new RemoteWriteDecodeBudget();
