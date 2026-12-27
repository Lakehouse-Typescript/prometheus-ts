import {
  getLabel, labelsFingerprint, replaceLabel, validateLabelName, type Label,
} from '../../model/labels.js';
import type { AggregateExpression, PromQLValue } from '../ast.js';
import { formatPromQLNumber } from '../format.js';
import {
  asString, isMetadataLabel, stringValue,
} from './engine-label-matching.js';
import { aggregateLabels } from './engine-statistics.js';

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

type CountSample = {
  labels: readonly Label[];
  timestamp: number;
  value: number;
};

export class CountValues {
  private readonly labelName: string;
  private readonly includeValue: boolean;
  private readonly groups = new Map<number | string, CountSample>();
  readonly samples: CountSample[] = [];

  constructor(
    private readonly grouping: AggregateExpression['grouping'],
    parameter: PromQLValue | undefined,
    private readonly timestamp: number,
  ) {
    this.labelName = validateCountValuesLabelName(
      asString(parameter ?? stringValue(''), 'count_values'),
    );
    // Prometheus sets the value label before applying "without".
    this.includeValue = grouping?.mode !== 'without' ||
      (!grouping.labels.includes(this.labelName) &&
        !isMetadataLabel(this.labelName));
  }

  add(input: readonly Label[], value: number | string): void {
    const labels = aggregateLabels(input, this.grouping);
    // The old value of a replaced label cannot distinguish groups.
    const base = getLabel(labels, this.labelName) === undefined
      ? labels : labels.filter(({ name }) => name !== this.labelName);
    // Map treats both zeros as equal. Histogram strings always start with "{".
    const distinct = Object.is(value, -0) ? '-0' : value;
    let key = this.includeValue ? distinct : '';
    if (base.length !== 0) {
      // JSON fingerprints never contain a literal NUL.
      key = labelsFingerprint(base) + '\0' + key;
    }
    const group = this.groups.get(key);
    if (group) {
      group.value += 1;
      return;
    }

    let output = base;
    if (this.includeValue) {
      const text = typeof value === 'number'
        ? formatPromQLNumber(value) : value;
      output = replaceLabel(labels, this.labelName, text);
    }
    const sample = { labels: output, timestamp: this.timestamp, value: 1 };
    this.groups.set(key, sample);
    this.samples.push(sample);
  }
}
