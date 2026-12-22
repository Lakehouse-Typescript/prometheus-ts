import { describe, expect, test } from 'vitest';
import type { PromQLQueryEngine } from '../src/promql/engine.js';
import { expandAlertTemplate } from '../src/rules/templates.js';
import {
  formatGoGeneral,
  formatTemplatePrintf,
  formatValueActions,
} from '../src/rules/template-number-format.js';

describe('alert number formatting', () => {
  test('formats general floating-point values and precision like Go', () => {
    expect(formatGoGeneral(1_000_000)).toBe('1e+06');
    expect(formatGoGeneral(0.00001)).toBe('1e-05');
    expect(formatGoGeneral(0.0001)).toBe('0.0001');
    expect(formatGoGeneral(-0)).toBe('-0');
    expect(formatGoGeneral(Number.POSITIVE_INFINITY)).toBe('+Inf');
    expect(formatGoGeneral(Number.NaN)).toBe('NaN');
    expect(formatGoGeneral(Number.NaN, '+')).toBe('+NaN');
    expect(formatGoGeneral(Number.POSITIVE_INFINITY, ' ')).toBe(' Inf');
    expect(formatGoGeneral(1.25, '', 2)).toBe('1.2');
    expect(formatGoGeneral(1.75, '', 2)).toBe('1.8');
    expect(formatGoGeneral(999999.5, '#')).toBe('999999.5');
    expect(formatGoGeneral(1.2, '#')).toBe('1.20000');
    expect(formatGoGeneral(-1.2, '0', 3, false, 8)).toBe('-00001.2');
  });

  test('formats mixed directives and leaves quoted actions intact', () => {
    expect(formatTemplatePrintf('%s: %.3g / %G %%', 'rate', 12.345, 0.00001))
      .toBe('rate: 12.3 / 1E-05 %');
    expect(formatTemplatePrintf('%#.0f / %.2e / %+.1f', 2.5, 0.00001, 1.25))
      .toBe('2. / 1.00e-05 / +1.2');
    expect(formatValueActions('{{ print "{{ $value }}" }} {{- $value -}}'))
      .toBe('{{ print "{{ $value }}" }} {{- formatAlertValue $value -}}');
  });

  test('renders alert values and printf in complete templates', async () => {
    const engine = {} as PromQLQueryEngine;
    const data = {
      Labels: {}, ExternalLabels: {}, ExternalURL: '', Value: 1_000_000,
    };
    await expect(expandAlertTemplate(
      '{{ $value }} / {{ .Value }} / {{ printf "%.3g" $value }}',
      data, 0, engine,
    )).resolves.toBe('1e+06 / 1e+06 / 1e+06');
    await expect(expandAlertTemplate(
      '{{ if gt $value 2.0 }}{{ printf "%g" $value }}{{ end }}',
      data, 0, engine,
    )).resolves.toBe('1e+06');
  });
});
