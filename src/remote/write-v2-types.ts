import type { Sample } from '../model/sample.js';
import type { Exemplar } from '../model/exemplar.js';
import type { MetricMetadata } from '../model/metadata.js';
import type { NativeHistogramInput } from '../model/histogram.js';

export { maxLabelsPerSeries } from './write-limits.js';

export const maxSeriesPerRequest = 100_000;
export const maxSamplesPerRequest = 1_000_000;
export const maxSymbolsPerRequest = 1_000_000;
export const maxBucketsPerHistogramSide = 1_000_000;
export const uint32Max = 0xffff_ffffn;
export const staleNaNBits = 0x7ff0000000000002n;

export type RemoteWriteV2Mode = 'none' | 'stateless' | 'stateless-st';

export type DecodedRemoteWriteV2 = Readonly<{
  samples: readonly Sample[];
  exemplars: readonly Exemplar[];
  metadata: readonly MetricMetadata[];
  floatSamplesWritten: number;
  histogramsWritten: number;
  exemplarsWritten: number;
}>;

export class RemoteWriteUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteWriteUnsupportedError';
  }
}

export type RawSample = Readonly<{
  timestamp: number;
  startTimestamp: number;
  value: number;
  stale: boolean;
}>;

export type RawHistogram = Readonly<{
  timestamp: number;
  startTimestamp: number;
  input: NativeHistogramInput;
  stale: boolean;
}>;

export type RawExemplar = Readonly<{
  labelRefs: readonly number[];
  timestamp: number;
  value: number;
}>;

export type RawMetadata = Readonly<{
  type?: number;
  helpRef: number;
  unitRef: number;
}>;

export type RawTimeSeries = Readonly<{
  labelRefs: readonly number[];
  samples: readonly Buffer[];
  histograms: readonly Buffer[];
  exemplars: readonly Buffer[];
  labelCount: number;
  metadata?: RawMetadata;
}>;
