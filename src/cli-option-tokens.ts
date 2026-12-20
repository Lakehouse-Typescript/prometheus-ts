export type ParsedCliTokens = Readonly<{
  values: Map<string, string>;
  flags: Set<string>;
  listenAddressValues: string[];
}>;

export function parseCliTokens(args: readonly string[]): ParsedCliTokens {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const listenAddressValues: string[] = [];
  const booleanFlags = new Set([
    'agent',
    'web.enable-remote-write-receiver',
    'web.enable-otlp-receiver',
    'web.enable-lifecycle',
    'web.enable-admin-api',
  ]);
  const valueFlags = new Set([
    'config.file',
    'log.level',
    'storage.tsdb.path',
    'storage.agent.path',
    'storage.agent.retention.min-time',
    'storage.agent.retention.max-time',
    'web.listen-address',
    'web.external-url',
    'web.route-prefix',
    'web.config.file',
    'web.console.templates',
    'web.console.libraries',
    'web.user-assets',
    'query.timeout',
    'query.max-samples',
    'query.max-concurrency',
    'query.max-in-flight-samples',
    'rules.max-concurrent-evals',
    'rules.alert.resend-delay',
    'query.convert-classic-histograms-from',
    'web.search.max-limit',
    'web.max-notifications-subscribers',
    'web.remote-read.max-request-bytes',
    'web.otlp.max-request-bytes',
    'web.otlp.max-concurrent-requests',
    'web.cors.origin',
    'storage.tsdb.out-of-order-time-window',
    'storage.tsdb.retention.time',
    'storage.tsdb.retention.size',
    'enable-feature',
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument?.startsWith('--')) {
      throw new TypeError(`Unexpected argument ${JSON.stringify(argument)}`);
    }
    const separator = argument.indexOf('=', 2);
    const name = argument.slice(2, separator === -1 ? undefined : separator);
    const inlineValue =
      separator === -1 ? undefined : argument.slice(separator + 1);
    if (!name) {
      throw new TypeError('Flag name is empty');
    }
    if (name === 'help' || name === 'version') {
      if (inlineValue !== undefined) {
        throw new TypeError(`Flag --${name} does not accept a value`);
      }
      flags.add(name);
      continue;
    }
    if (booleanFlags.has(name)) {
      if (inlineValue === undefined || inlineValue === 'true') {
        flags.add(name);
      } else if (inlineValue === 'false') {
        flags.delete(name);
      } else {
        throw new TypeError(`Flag --${name} must be true or false`);
      }
      continue;
    }
    if (!valueFlags.has(name)) {
      throw new TypeError(`Unknown flag --${name}`);
    }
    const value = inlineValue ?? args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new TypeError(`Flag --${name} needs a value`);
    }
    if (name === 'web.listen-address') {
      listenAddressValues.push(value);
    } else {
      values.set(
        name,
        name === 'enable-feature' && values.has(name)
          ? `${values.get(name)},${value}`
          : value,
      );
    }
    if (inlineValue === undefined) {
      index += 1;
    }
  }
  return { values, flags, listenAddressValues };
}
