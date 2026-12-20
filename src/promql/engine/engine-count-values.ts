import { validateLabelName } from '../../model/labels.js';

const shortEscapes: Readonly<Record<string, string>> = {
  '\x07': 'a', '\b': 'b', '\f': 'f', '\n': 'n',
  '\r': 'r', '\t': 't', '\v': 'v',
};
const printable = /[\p{L}\p{M}\p{N}\p{P}\p{S} ]/u;

function quoteLabelName(name: string): string {
  let quoted = '"';
  for (const character of name) {
    const code = character.codePointAt(0)!;
    const escape = shortEscapes[character];
    if (escape !== undefined) {
      quoted += '\\' + escape;
    } else if (character === '"' || character === '\\') {
      quoted += '\\' + character;
    } else if (code >= 0xdc80 && code <= 0xdcff) {
      quoted += '\\x' + (code - 0xdc00).toString(16).padStart(2, '0');
    } else if (code < 0x20 || code === 0x7f) {
      quoted += '\\x' + code.toString(16).padStart(2, '0');
    } else if (printable.test(character)) {
      quoted += character;
    } else if (code <= 0xffff) {
      quoted += '\\u' + code.toString(16).padStart(4, '0');
    } else {
      quoted += '\\U' + code.toString(16).padStart(8, '0');
    }
  }
  return quoted + '"';
}

export function validateCountValuesLabelName(name: string): string {
  try {
    validateLabelName(name);
  } catch {
    throw new TypeError('invalid label name ' + quoteLabelName(name));
  }
  return name;
}
