// Encode a raw Snappy block as required by the remote write protocol.
export function compressSnappyBlock(input: Buffer): Buffer {
  if (input.length > 0xffff_ffff) {
    throw new RangeError('Snappy input exceeds the block size limit');
  }
  const output = Buffer.allocUnsafe(
    input.length + Math.floor(input.length / 6) + 32,
  );
  const table = new Uint32Array(1 << 15);
  let written = 0;
  let length = input.length;
  while (length >= 128) {
    output[written++] = (length & 127) | 128;
    length = Math.floor(length / 128);
  }
  output[written++] = length;

  const literal = (start: number, end: number): void => {
    const size = end - start;
    if (size === 0) {
      return;
    }
    let encoded = size - 1;
    if (encoded < 60) {
      output[written++] = encoded << 2;
    } else {
      let bytes = 1;
      while (encoded >= 256 ** bytes) {
        bytes += 1;
      }
      output[written++] = (59 + bytes) << 2;
      for (let index = 0; index < bytes; index += 1) {
        output[written++] = encoded & 255;
        encoded = Math.floor(encoded / 256);
      }
    }
    input.copy(output, written, start, end);
    written += size;
  };
  const hash = (word: number): number => Math.imul(word, 0x1e35a7bd) >>> 17;
  let start = 0;
  let position = 0;
  while (position + 4 <= input.length) {
    const word = input.readUInt32LE(position);
    const slot = hash(word);
    const previous = table[slot]! - 1;
    table[slot] = position + 1;
    if (
      previous < 0 ||
      position - previous > 0xffff ||
      input.readUInt32LE(previous) !== word
    ) {
      position += 1;
      continue;
    }
    literal(start, position);
    let matchLength = 4;
    while (
      position + matchLength < input.length &&
      input[previous + matchLength] === input[position + matchLength]
    ) {
      matchLength += 1;
    }
    const distance = position - previous;
    let remaining = matchLength;
    while (remaining > 0) {
      const count = Math.min(64, remaining);
      output[written++] = ((count - 1) << 2) | 2;
      output.writeUInt16LE(distance, written);
      written += 2;
      remaining -= count;
    }
    position += matchLength;
    start = position;
    if (position >= 2 && position + 2 <= input.length) {
      table[hash(input.readUInt32LE(position - 2))] = position - 1;
    }
  }
  literal(start, input.length);
  return Buffer.from(output.subarray(0, written));
}
