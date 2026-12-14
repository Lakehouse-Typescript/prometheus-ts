import { type LabelMatcher } from "../model/labels.js";
import { type TimeSeries } from "../model/sample.js";

export const MAX_REMOTE_READ_RESPONSE_BYTES = 128 * 1024 * 1024;

export const MAX_REMOTE_READ_REQUEST_BYTES = 32 * 1024 * 1024;

export const maxQueriesPerRequest = 1_000;

export const maxMatchersPerQuery = 10_000;

export const maxMatchersPerRequest = 10_000;

export const maxAcceptedResponseTypesPerRequest = 16;

export const maxChunkSamples = 120;

export const maxChunksPerFrame = 32;

export const maxRemoteReadSeries = 100_000;

export const maxRemoteReadLabelsPerSeries = 10_000;

export const maxRemoteReadLabelsPerResponse = 2_000_000;

export const maxRemoteReadSamples = 1_000_000;

export const maxRemoteReadFrames = 1_000_000;

export const maxRemoteReadFrameBytes = 16 * 1024 * 1024;

export type RemoteReadResponseBudget = {
  remainingSeries: number;
  remainingLabels: number;
  remainingSamples: number;
};

export function createRemoteReadResponseBudget(): RemoteReadResponseBudget {
  return {
    remainingSeries: maxRemoteReadSeries,
    remainingLabels: maxRemoteReadLabelsPerResponse,
    remainingSamples: maxRemoteReadSamples,
  };
}

export const staleNaNBits = 0x7ff0000000000002n;

export type RemoteReadQuery = Readonly<{
  start: number;
  end: number;
  matchers: readonly LabelMatcher[];
}>;

export type RemoteReadRequest = Readonly<{
  queries: readonly RemoteReadQuery[];
  acceptedResponseTypes: readonly number[];
}>;

export type RemoteReadResponseType = 'samples' | 'streamed-xor-chunks';

export type RemoteReadQueryResults = readonly (readonly TimeSeries[])[];

export class RemoteReadUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteReadUnsupportedError';
  }
}

export function selectResponseType(request: RemoteReadRequest): RemoteReadResponseType {
  if (request.acceptedResponseTypes.length === 0) {return 'samples';}
  for (const responseType of request.acceptedResponseTypes) {
    if (responseType === 0) {return 'samples';}
    if (responseType === 1) {return 'streamed-xor-chunks';}
  }
  throw new RemoteReadUnsupportedError('No supported response type was requested');
}
