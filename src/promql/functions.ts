export type PromQLValueType = 'scalar' | 'vector' | 'matrix' | 'string';

export type PromQLFunctionDefinition = Readonly<{
  name: string;
  argTypes: readonly PromQLValueType[];
  variadic: number;
  returnType: PromQLValueType;
  experimental: boolean;
}>;

export type PromQLFunctionArity = Readonly<{
  minimum: number;
  maximum: number;
}>;

const functionDefinitions = new Map<string, PromQLFunctionDefinition>();
const functionArities = new Map<string, PromQLFunctionArity>();

function defineFunctions(
  names: string,
  argTypes: readonly PromQLValueType[],
  returnType: PromQLValueType,
  options: Readonly<{ variadic?: number; experimental?: boolean }> = {},
): void {
  for (const name of names.split(/\s+/u).filter(Boolean)) {
    const variadic = options.variadic ?? 0;
    const minimum = variadic === 0 ? argTypes.length : Math.max(0, argTypes.length - 1);
    const maximum = variadic < 0 ? Number.POSITIVE_INFINITY : minimum + variadic;
    functionDefinitions.set(name, Object.freeze({
      name,
      argTypes: Object.freeze([...argTypes]),
      variadic,
      returnType,
      experimental: options.experimental ?? false,
    }));
    functionArities.set(name, Object.freeze({ minimum, maximum }));
  }
}

defineFunctions(
  'abs absent acos acosh asin asinh atan atanh ceil cos cosh deg exp floor histogram_avg histogram_count histogram_sum histogram_stddev histogram_stdvar ln log10 log2 rad sgn sin sinh sort sort_desc sqrt tan tanh',
  ['vector'],
  'vector',
);
defineFunctions(
  'days_in_month day_of_month day_of_week day_of_year hour minute month year',
  ['vector'],
  'vector',
  { variadic: 1 },
);
defineFunctions(
  'absent_over_time avg_over_time changes count_over_time delta deriv first_over_time idelta increase irate last_over_time max_over_time min_over_time present_over_time resets stddev_over_time stdvar_over_time sum_over_time',
  ['matrix'],
  'vector',
);
defineFunctions('ts_of_first_over_time ts_of_max_over_time ts_of_min_over_time ts_of_last_over_time mad_over_time', ['matrix'], 'vector', { experimental: true });
defineFunctions('end range start step', [], 'scalar', { experimental: true });
defineFunctions('pi time', [], 'scalar');
defineFunctions('scalar', ['vector'], 'scalar');
defineFunctions('vector', ['scalar'], 'vector');
defineFunctions('clamp', ['vector', 'scalar', 'scalar'], 'vector');
defineFunctions('clamp_max clamp_min', ['vector', 'scalar'], 'vector');
defineFunctions('histogram_fraction', ['scalar', 'scalar', 'vector'], 'vector');
defineFunctions('histogram_quantile', ['scalar', 'vector'], 'vector');
defineFunctions('histogram_quantiles', ['vector', 'string', 'scalar', 'scalar'], 'vector', { variadic: 9, experimental: true });
defineFunctions('double_exponential_smoothing', ['matrix', 'scalar', 'scalar'], 'vector', { experimental: true });
defineFunctions('info', ['vector', 'vector'], 'vector', { variadic: 1, experimental: true });
defineFunctions('integral', ['matrix', 'scalar'], 'vector', { variadic: 1, experimental: true });
defineFunctions('label_replace', ['vector', 'string', 'string', 'string', 'string'], 'vector');
defineFunctions('label_join', ['vector', 'string', 'string', 'string'], 'vector', { variadic: -1 });
defineFunctions('max_of min_of', ['scalar', 'scalar'], 'scalar', { experimental: true });
defineFunctions('predict_linear', ['matrix', 'scalar'], 'vector');
defineFunctions('quantile_over_time', ['scalar', 'matrix'], 'vector');
defineFunctions('rate', ['matrix'], 'vector');
defineFunctions('round', ['vector', 'scalar'], 'vector', { variadic: 1 });
defineFunctions('sort_by_label sort_by_label_desc', ['vector', 'string'], 'vector', { variadic: -1, experimental: true });
defineFunctions('start_timestamp', ['vector'], 'vector', { experimental: true });
defineFunctions('timestamp', ['vector'], 'vector');

export function getPromQLFunctionDefinition(name: string): PromQLFunctionDefinition | undefined {
  return functionDefinitions.get(name);
}

export function getPromQLFunctionArity(name: string): PromQLFunctionArity | undefined {
  return functionArities.get(name);
}
