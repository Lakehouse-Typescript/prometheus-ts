import { isMap, isScalar, parseDocument, visit, type Scalar } from 'yaml';

const stringMaps = new Set([
  'labels', 'annotations', 'external_labels', 'required_matchers',
]);
const stringFields = new Set(['regex', 'separator', 'replacement']);

function preserveScalarText(scalar: Scalar, nullAsEmpty: boolean): void {
  if (scalar.value === null) {
    if (nullAsEmpty) {scalar.value = '';}
  } else if (typeof scalar.value !== 'string') {
    scalar.value = scalar.source ?? String(scalar.value);
  }
}

export function parsePrometheusYaml(source: string): unknown {
  const document = parseDocument(source);
  const error = document.errors[0];
  if (error) {
    const position = error.linePos?.[0];
    const location = position
      ? ` at line ${position.line}, column ${position.col}` : '';
    throw new SyntaxError(`Invalid YAML (${error.code})${location}`);
  }
  visit(document, {
    Pair(_key, pair) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {return;}
      const name = pair.key.value;
      if (stringFields.has(name) && isScalar(pair.value)) {
        preserveScalarText(pair.value, false);
      }
      if (stringMaps.has(name) && isMap(pair.value)) {
        for (const entry of pair.value.items) {
          if (isScalar(entry.value)) {preserveScalarText(entry.value, true);}
        }
      }
    },
  });
  return document.toJS();
}
