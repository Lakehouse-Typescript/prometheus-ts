import {
  createMetricMetadata,
  metricTypeFromNumber,
  type MetricMetadata,
} from '../model/metadata.js';
import {
  readField,
  readString,
  readVarint,
  requireWireType,
  skipField,
  type ProtobufCursor,
} from '../util/protobuf.js';

export function readMetricMetadata(bytes: Buffer): MetricMetadata {
  const cursor: ProtobufCursor = { offset: 0 };
  let type = 0;
  let metricFamilyName = '';
  let help = '';
  let unit = '';
  while (cursor.offset < bytes.length) {
    const field = readField(bytes, cursor);
    if (field.number === 1) {
      requireWireType(field, 0);
      const value = readVarint(
        bytes,
        cursor,
        'Remote write metric metadata type',
      );
      if (value > 7n) {
        throw new TypeError('Unsupported remote write metric metadata type');
      }
      type = Number(value);
    } else if (field.number === 2) {
      requireWireType(field, 2);
      metricFamilyName = readString(
        bytes,
        cursor,
        'Remote write metric family name',
      );
    } else if (field.number === 4) {
      requireWireType(field, 2);
      help = readString(bytes, cursor, 'Remote write metric help');
    } else if (field.number === 5) {
      requireWireType(field, 2);
      unit = readString(bytes, cursor, 'Remote write metric unit');
    } else {
      skipField(bytes, cursor, field.wireType);
    }
  }
  return createMetricMetadata({
    metricFamilyName,
    type: metricTypeFromNumber(type),
    help,
    unit,
  });
}
