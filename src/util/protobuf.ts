export type ProtobufCursor = { offset: number };

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function readVarint(bytes: Buffer, cursor: ProtobufCursor, context: string): bigint {
  let value = 0n;
  let index = 0;
  while (true) {
    if (cursor.offset >= bytes.length) {throw new TypeError(`Truncated ${context} varint`);}
    const byte = bytes[cursor.offset]!;
    cursor.offset += 1;
    if (index === 9 && ((byte & 0x80) !== 0 || byte > 1)) {throw new TypeError(`Invalid ${context} varint`);}
    value |= BigInt(byte & 0x7f) << BigInt(index * 7);
    if ((byte & 0x80) === 0) {return value;}
    index += 1;
  }
}

export function readLengthDelimited(bytes: Buffer, cursor: ProtobufCursor, context: string): Buffer {
  const length = readVarint(bytes, cursor, context);
  const remaining = bytes.length - cursor.offset;
  if (length > BigInt(remaining)) {throw new TypeError(`Truncated ${context} field`);}
  const size = Number(length);
  const value = bytes.subarray(cursor.offset, cursor.offset + size);
  cursor.offset += size;
  return value;
}

export function readField(bytes: Buffer, cursor: ProtobufCursor): Readonly<{ number: number; wireType: number }> {
  const tag = readVarint(bytes, cursor, 'protobuf tag');
  if (tag === 0n || tag > 0xffff_ffffn) {throw new TypeError('Invalid protobuf tag');}
  const number = Number(tag >> 3n);
  const wireType = Number(tag & 7n);
  if (number === 0) {throw new TypeError('Invalid protobuf field number');}
  return { number, wireType };
}

export function requireWireType(field: Readonly<{ number: number; wireType: number }>, expected: number): void {
  if (field.wireType !== expected) {
    throw new TypeError(`Protobuf field ${field.number} has wire type ${field.wireType}; expected ${expected}`);
  }
}

export function skipField(bytes: Buffer, cursor: ProtobufCursor, wireType: number): void {
  switch (wireType) {
    case 0:
      readVarint(bytes, cursor, 'unknown protobuf field');
      return;
    case 1:
      cursor.offset += 8;
      break;
    case 2:
      readLengthDelimited(bytes, cursor, 'unknown protobuf field');
      return;
    case 5:
      cursor.offset += 4;
      break;
    default:
      throw new TypeError(`Unsupported protobuf wire type ${wireType}`);
  }
  if (cursor.offset > bytes.length) {throw new TypeError('Truncated unknown protobuf field');}
}

export function readString(bytes: Buffer, cursor: ProtobufCursor, context: string): string {
  return utf8Decoder.decode(readLengthDelimited(bytes, cursor, context));
}

export function readSafeInt64(bytes: Buffer, cursor: ProtobufCursor, context: string): number {
  const value = BigInt.asIntN(64, readVarint(bytes, cursor, context));
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp)) {throw new RangeError(`${context} exceeds safe integer millisecond precision`);}
  return timestamp;
}
