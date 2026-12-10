export type NativeHistogramChunkEncoding = 2 | 3 | 5 | 6;

export type EncodedNativeHistogramChunk = Readonly<{
  encoding: NativeHistogramChunkEncoding;
  data: Buffer;
}>;

