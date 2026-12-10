import { sampleReadUnits, type Sample } from '../../model/sample.js';

const maxDecodedChunkSampleCacheBytes = 64 * 1024 * 1024;
const decodedChunkSampleCache = new Map<string, Readonly<{ samples: readonly Sample[]; bytes: number }>>();
let decodedChunkSampleCacheBytes = 0;

export function cachedDecodedChunkSamples(key: string): readonly Sample[] | undefined {
  const cached = decodedChunkSampleCache.get(key);
  if (!cached) {return undefined;}
  decodedChunkSampleCache.delete(key);
  decodedChunkSampleCache.set(key, cached);
  return cached.samples;
}

export function rememberDecodedChunkSamples(key: string, samples: readonly Sample[]): void {
  let bytes = 128 + Buffer.byteLength(key);
  for (const sample of samples) {bytes += 96 + sampleReadUnits(sample) * 16;}
  if (bytes > maxDecodedChunkSampleCacheBytes) {return;}
  const previous = decodedChunkSampleCache.get(key);
  if (previous) {
    decodedChunkSampleCacheBytes -= previous.bytes;
    decodedChunkSampleCache.delete(key);
  }
  while (decodedChunkSampleCacheBytes + bytes > maxDecodedChunkSampleCacheBytes) {
    const oldestKey = decodedChunkSampleCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) {break;}
    const oldest = decodedChunkSampleCache.get(oldestKey)!;
    decodedChunkSampleCacheBytes -= oldest.bytes;
    decodedChunkSampleCache.delete(oldestKey);
  }
  decodedChunkSampleCache.set(key, Object.freeze({ samples, bytes }));
  decodedChunkSampleCacheBytes += bytes;
}
