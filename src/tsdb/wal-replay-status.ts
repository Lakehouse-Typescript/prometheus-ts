export type WalReplayStatusSnapshot = Readonly<{
  min: number;
  max: number;
  current: number;
}>;

export class WalReplayStatus {
  private status: WalReplayStatusSnapshot = Object.freeze({ min: 0, max: 0, current: 0 });
  private corruptionRecoveryCountValue = 0;
  private metadataSourceSidecarRecoveryCountValue = 0;
  private metadataSourceSidecarWriteFailureCountValue = 0;

  get corruptionRecoveryCount(): number {
    return this.corruptionRecoveryCountValue;
  }

  recordCorruptionRecovery(): void {
    this.corruptionRecoveryCountValue += 1;
  }

  get metadataSourceSidecarRecoveryCount(): number {
    return this.metadataSourceSidecarRecoveryCountValue;
  }

  recordMetadataSourceSidecarRecovery(): void {
    this.metadataSourceSidecarRecoveryCountValue += 1;
  }

  get metadataSourceSidecarWriteFailureCount(): number {
    return this.metadataSourceSidecarWriteFailureCountValue;
  }

  recordMetadataSourceSidecarWriteFailure(): void {
    this.metadataSourceSidecarWriteFailureCountValue += 1;
  }

  start(min: number, max: number): void {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || max < min) {
      throw new RangeError('WAL replay segment range must contain non-negative safe integers');
    }
    this.status = Object.freeze({ min, max, current: min });
  }

  update(current: number): void {
    if (!Number.isSafeInteger(current) || current < this.status.min || current > this.status.max) {
      throw new RangeError('WAL replay segment must be within the current replay range');
    }
    if (current <= this.status.current) {return;}
    this.status = Object.freeze({ ...this.status, current });
  }

  snapshot(): WalReplayStatusSnapshot {
    return this.status;
  }
}
