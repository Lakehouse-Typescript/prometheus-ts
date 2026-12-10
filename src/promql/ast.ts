import type { LabelMatcher } from '../model/labels.js';
import type { NativeHistogramSample } from '../model/histogram.js';
import type { FloatSample, TimeSeries } from '../model/sample.js';

export type NumberExpression = Readonly<{
  kind: 'number';
  value: number;
}>;

export type StringExpression = Readonly<{
  kind: 'string';
  value: string;
}>;

export type AtModifier = Readonly<
  | { kind: 'timestamp'; timestampMs: number }
  | { kind: 'start' | 'end' }
>;

export type DurationExpression = Readonly<
  | { kind: 'literal'; seconds: number; durationLiteral?: boolean; wrapped?: boolean }
  | { kind: 'unary'; operator: '+' | '-'; expression: DurationExpression; wrapped?: boolean }
  | { kind: 'binary'; operator: '+' | '-' | '*' | '/' | '%' | '^'; left: DurationExpression; right: DurationExpression; wrapped?: boolean }
  | { kind: 'function'; name: 'step' | 'range' | 'min_of' | 'max_of'; arguments: readonly DurationExpression[]; wrapped?: boolean }
>;

export type SelectorExpression = Readonly<{
  kind: 'selector';
  name?: string;
  matchers: readonly LabelMatcher[];
  rangeMs?: number;
  rangeExpression?: DurationExpression;
  rangeModifier?: 'anchored' | 'smoothed';
  offsetMs: number;
  offsetExpression?: DurationExpression;
  at?: AtModifier;
}>;

export type SubqueryExpression = Readonly<{
  kind: 'subquery';
  expression: Expression;
  rangeMs: number;
  rangeExpression?: DurationExpression;
  stepMs?: number;
  stepExpression?: DurationExpression;
  offsetMs: number;
  offsetExpression?: DurationExpression;
  at?: AtModifier;
}>;

export type UnaryExpression = Readonly<{
  kind: 'unary';
  operator: '+' | '-';
  expression: Expression;
}>;

export type VectorMatching = Readonly<{
  mode: 'on' | 'ignoring';
  labels: readonly string[];
  cardinality?: 'many-to-one' | 'one-to-many';
  include: readonly string[];
  fillValues?: Readonly<{ left?: number; right?: number }>;
}>;

export type BinaryExpression = Readonly<{
  kind: 'binary';
  operator: string;
  bool: boolean;
  left: Expression;
  right: Expression;
  vectorMatching?: VectorMatching;
}>;

export type AggregateExpression = Readonly<{
  kind: 'aggregate';
  operator: string;
  grouping?: Readonly<{ mode: 'by' | 'without'; labels: readonly string[] }>;
  parameter?: Expression;
  expression: Expression;
}>;

export type CallExpression = Readonly<{
  kind: 'call';
  name: string;
  arguments: readonly Expression[];
}>;

export type Expression =
  | NumberExpression
  | StringExpression
  | SelectorExpression
  | SubqueryExpression
  | UnaryExpression
  | BinaryExpression
  | AggregateExpression
  | CallExpression;

export type PromQLScalar = Readonly<{
  kind: 'scalar';
  value: number;
}>;

export type PromQLFloatVectorSample = FloatSample;

export type PromQLHistogramVectorSample = NativeHistogramSample;

export type PromQLVectorSample = PromQLFloatVectorSample | PromQLHistogramVectorSample;

export type PromQLVector = Readonly<{
  kind: 'vector';
  samples: readonly PromQLVectorSample[];
}>;

export type PromQLMatrix = Readonly<{
  kind: 'matrix';
  series: readonly TimeSeries[];
}>;

export type PromQLString = Readonly<{
  kind: 'string';
  value: string;
}>;

export type PromQLValue = PromQLScalar | PromQLVector | PromQLMatrix | PromQLString;
