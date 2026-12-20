export type HeadSampleChunk = Readonly<{
  flags: Uint8Array<ArrayBuffer>;
  timestamps: Float64Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  timestampBase?: number;
  values: Float64Array<ArrayBuffer> | Uint32Array<ArrayBuffer> |
    Uint16Array<ArrayBuffer> | Uint8Array<ArrayBuffer>;
  valueBase?: number;
  startTimestamps?: Float64Array<ArrayBuffer>;
  seriesIds:
    | Uint32Array<ArrayBuffer>
    | Uint16Array<ArrayBuffer>
    | Uint8Array<ArrayBuffer>;
  seriesBase?: number;
}>;

export function chunkTimestampAt(
  chunk: HeadSampleChunk,
  index: number,
): number {
  return (chunk.timestampBase ?? 0) + (chunk.timestamps[index] ?? 0);
}

export function chunkSeriesIdAt(chunk: HeadSampleChunk, index: number): number {
  return (chunk.seriesBase ?? 0) + (chunk.seriesIds[index] ?? 0);
}

export function chunkValueAt(chunk: HeadSampleChunk, index: number): number {
  if (chunk.valueBase === undefined) {
    return chunk.values[index]!;
  }
  return chunk.values.length === 0 ? chunk.valueBase :
    chunk.valueBase + chunk.values[index]!;
}

export function compactHeadChunk(
  flags: Uint8Array<ArrayBuffer>,
  timestamps: Float64Array<ArrayBuffer>,
  values: Float64Array<ArrayBuffer>,
  seriesIds: Uint32Array<ArrayBuffer>,
  startTimestamps: Float64Array<ArrayBuffer> | undefined,
): HeadSampleChunk {
  let minTime = Infinity;
  let maxTime = -Infinity;
  let minSeries = 0xffff_ffff;
  let maxSeries = 0;
  let integerTimes = true;
  let constantValue = true;
  let integerValues = true;
  let minValue = Infinity;
  let maxValue = -Infinity;
  const firstValue = values[0]!;
  for (let index = 0; index < timestamps.length; index += 1) {
    const time = timestamps[index]!;
    integerTimes &&= Number.isSafeInteger(time);
    minTime = Math.min(minTime, time);
    maxTime = Math.max(maxTime, time);
    minSeries = Math.min(minSeries, seriesIds[index]!);
    maxSeries = Math.max(maxSeries, seriesIds[index]!);
    constantValue &&= Object.is(firstValue, values[index]);
    const value = values[index]!;
    integerValues &&= Number.isSafeInteger(value) && !Object.is(value, -0);
    minValue = Math.min(minValue, value);
    maxValue = Math.max(maxValue, value);
  }
  let packedTimes: HeadSampleChunk['timestamps'] = timestamps;
  let timestampBase: number | undefined;
  if (integerTimes && maxTime - minTime <= 0xffff_ffff) {
    timestampBase = minTime;
    packedTimes =
      maxTime === minTime
        ? new Uint32Array(0)
        : Uint32Array.from(timestamps, (time) => time - minTime);
  }
  let packedSeries: HeadSampleChunk['seriesIds'] = seriesIds;
  let seriesBase: number | undefined;
  const seriesRange = maxSeries - minSeries;
  if (seriesRange <= 0xffff) {
    seriesBase = minSeries;
    if (seriesRange === 0) {
      packedSeries = new Uint8Array(0);
    } else if (seriesRange <= 0xff) {
      packedSeries = Uint8Array.from(seriesIds, (id) => id - minSeries);
    } else {
      packedSeries = Uint16Array.from(seriesIds, (id) => id - minSeries);
    }
  }
  let packedValues: HeadSampleChunk['values'] = values;
  let valueBase: number | undefined;
  const valueRange = maxValue - minValue;
  if (constantValue) {
    packedValues = new Float64Array(0);
    valueBase = firstValue;
  } else if (
    integerValues && Number.isSafeInteger(valueRange) &&
    valueRange <= 0xffff_ffff
  ) {
    valueBase = minValue;
    const offset = (value: number) => value - minValue;
    if (valueRange <= 0xff) {
      packedValues = Uint8Array.from(values, offset);
    } else if (valueRange <= 0xffff) {
      packedValues = Uint16Array.from(values, offset);
    } else {
      packedValues = Uint32Array.from(values, offset);
    }
  }
  return Object.freeze({
    flags,
    timestamps: packedTimes,
    ...(timestampBase === undefined ? {} : { timestampBase }),
    values: packedValues,
    ...(valueBase === undefined ? {} : { valueBase }),
    seriesIds: packedSeries,
    ...(seriesBase === undefined ? {} : { seriesBase }),
    ...(startTimestamps === undefined ? {} : { startTimestamps }),
  });
}
