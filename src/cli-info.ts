import { cliName } from './cli-name.js';
import { PROMETHEUS_TS_VERSION } from './version.js';

export function printCliVersion(): void {
  process.stdout.write(`${cliName} ${PROMETHEUS_TS_VERSION}\n`);
}

const cliHelpLines: readonly string[] = [
      `${cliName} ${PROMETHEUS_TS_VERSION}`,
      '',
      `Usage: ${cliName} [options]`,
      '',
      'Options:',
      '  --log.level LEVEL                    ' +
        '       Log level: error, warn, info, ' +
        'or debug (default: info)',
      '  --config.file PATH                   ' +
        '      Prometheus YAML configuration ' +
        '(default: prometheus.yml)',
      '  --storage.tsdb.path PATH             ' +
        '      Local TSDB data directory ' +
        '(default: data)',
      '  --agent                              ' +
        '       Run in Agent mode for scraping ' +
        'and remote write',
      '  --storage.agent.path PATH            ' +
        '      Agent storage directory ' +
        '(default: data-agent)',
      '  --storage.agent.retention.min-time ' +
        'DURATION Minimum Agent retention age ' +
        '(default: 5m)',
      '  --storage.agent.retention.max-time ' +
        'DURATION Maximum Agent retention age ' +
        '(default: 4h)',
      '  --query.timeout DURATION             ' +
        '       Maximum query execution time ' +
        '(default: 2m)',
      '                                       ' +
        '      PromQL duration expressions are ' +
        'enabled by default',
      '  --query.max-samples COUNT            ' +
        '       Maximum samples loaded per ' +
        'query (default: 50000000)',
      '  --query.max-concurrency COUNT        ' +
        '       Maximum simultaneous queries ' +
        '(default: 20)',
      '  --query.max-in-flight-samples COUNT  ' +
        '       Shared in-flight query ' +
        'resource-unit budget (default: auto; 0 ' +
        'selects auto)',
      '  --rules.max-concurrent-evals COUNT   ' +
        '        Global cap for independent ' +
        'rule evaluations (default: 4)',
      '  --rules.alert.resend-delay DURATION  ' +
        '       Minimum alert resend delay (default: 1m)',
      '  --storage.tsdb.out-of-order-time-window DURATION',
      '                                       ' +
        '      Out-of-order sample window ' +
        '(default: 0ms)',
      '  --storage.tsdb.retention.time ' +
        'DURATION     Block retention (default: ' +
        '15d; 0s disables)',
      '  --storage.tsdb.retention.size SIZE   ' +
        '       Maximum persistent block size ' +
        '(default: disabled)',
      '  --web.enable-remote-write-receiver   ' +
        '       Accept Prometheus Remote Write ' +
        'v1 and v2 requests (default: disabled)',
      '  --web.enable-admin-api               ' +
        '        Enable TSDB snapshots and ' +
        'series deletion (default: disabled)',
      '  --web.enable-otlp-receiver           ' +
        '        Accept OTLP/HTTP metric ' +
        'requests (default: disabled)',
      '  --web.remote-read.max-request-bytes BYTES    ' +
        'Maximum compressed and decompressed remote read request ' +
        'size (default: 33554432)',
      '  --web.otlp.max-request-bytes BYTES           ' +
        'Maximum compressed and decompressed OTLP request ' +
        'size (default: 8388608)',
      '  --web.otlp.max-concurrent-requests ' +
        'COUNT     Maximum concurrent OTLP ' +
        'requests (default: 2)',
      '  --web.enable-lifecycle               ' +
        '        Enable HTTP reload and ' +
        'graceful shutdown endpoints (default: ' +
        'disabled)',
      '  --enable-feature=promql-experimental-functions',
      '                                       ' +
        '      Enable experimental PromQL ' +
        'functions and aggregations, including ' +
        'start_timestamp(), limitk(), and ' +
        'limit_ratio()',
      '  --enable-feature=promql-unquoted-utf8-names  ' +
        'Print Unicode and dotted PromQL names as identifiers',
      '  --enable-feature=promql-binop-fill-m' +
        'odifiers  Enable experimental vector ' +
        'fill modifiers',
      '  --enable-feature=promql-delayed-name' +
        '-removal  Defer PromQL metric name ' +
        'removal until final results',
      '  --enable-feature=promql-native-histograms-as-classic',
      '                                       ' +
        '      Project NHCB histograms into ' +
        'classic _bucket, _sum, and _count ' +
        'series in PromQL',
      '  --query.convert-classic-histograms-f' +
        'rom=nhcb  Select the native histogram ' +
        'kind projected into classic series',
      '  --enable-feature=query-cost          ' +
        '         Estimate query cost and ' +
        'enforce configured query limits',
      '  --enable-feature=promql-per-step-sta' +
        'ts        Include per-step PromQL ' +
        'query statistics with stats=all',
      '  --enable-feature=search-api          ' +
        '          Enable fuzzy, streamed ' +
        'metric and label search endpoints',
      '  --enable-feature=openmetrics2        ' +
        '           Enable experimental ' +
        'OpenMetrics 2.0 scraping and ' +
        'federation output',
      '                                       ' +
        '      List OM2 in scrape_protocols; ' +
        'federation negotiates through Accept',
      '  --enable-feature=zstd-scrape         ' +
        '             Advertise Zstandard ' +
        'scrape response support',
      '  --enable-feature=metadata-relabeling ' +
        '             Relabel scraped metric ' +
        'type, unit, and help metadata',
      '  --enable-feature=type-and-unit-label' +
        's              Store metric type and ' +
        'unit as queryable labels',
      '  --enable-feature=auto-recording-meta' +
        'data           Infer type and unit ' +
        'metadata for recording rules',
      '  --enable-feature=use-start-timestamp' +
        's       Use stored start times for ' +
        'PromQL counter functions',
      '  --enable-feature=st-storage          ' +
        '       Store sample start timestamps ' +
        'in the TSDB',
      '  --enable-feature=st-synthesis               ' +
        'Synthesize timestamps for cumulative scrape metrics',
      '  --enable-feature=created-timestamp-zero-ingestion',
      '                                       ' +
        '      Ingest OpenMetrics created ' +
        'timestamps as start times and add zero ' +
        'samples',
      '  --enable-feature=otlp-deltatocumulat' +
        'ive      Convert OTLP delta ' +
        'temporality to cumulative samples',
      '  --enable-feature=otlp-native-delta-i' +
        'ngestion Store OTLP delta samples ' +
        'without conversion',
      '  --enable-feature=concurrent-rule-eva' +
        'l         Evaluate independent rules ' +
        'concurrently',
      '  --enable-feature=exemplar-storage    ' +
        '          Store exemplars in the local ' +
        'TSDB',
      '  --enable-feature=memory-snapshot-on-' +
        'shutdown    Reuse a validated ' +
        'server-mode head snapshot to speed up ' +
        'TSDB recovery',
      '  --web.listen-address HOST:PORT       ' +
        '      HTTP address; repeatable ' +
        '(default: 0.0.0.0:9090)',
      '  --web.external-url URL               ' +
        '       Public URL used for links and ' +
        'route prefix',
      '  --web.route-prefix PATH              ' +
        '       Prefix for HTTP routes ' +
        '(default: external URL path)',
      '  --web.config.file PATH               ' +
        '      TLS, HTTP/2, and authentication ' +
        'settings',
      '  --web.console.templates PATH         ' +
        '      Console template directory ' +
        '(default: consoles)',
      '  --web.console.libraries PATH         ' +
        '      Shared console library directory ' +
        '(default: console_libraries)',
      '  --web.user-assets PATH               ' +
        '      Serve static files at /user/ ' +
        '(disabled by default)',
      '  --web.search.max-limit COUNT         ' +
        '       Maximum search results per ' +
        'request (default: 10000; 0 disables ' +
        'the cap)',
      '  --web.max-notifications-subscribers ' +
        'COUNT   Maximum live notification ' +
        'streams (default: 16; 0 disables ' +
        'streams)',
      '  --web.cors.origin REGEX              ' +
        '        Fully anchored RE2 expression ' +
        'for allowed API origins (default: .*)',
      '  --version                                  Print the installed version',
      '  -h, --help                                 Show this help',
      '',
      'Example:',
      `  ${cliName} --config.file=prometheus.yml --storage.tsdb.path=./data`,
      '',
    ];

export function printCliHelp(): void {
  process.stdout.write(cliHelpLines.join('\n'));
}
