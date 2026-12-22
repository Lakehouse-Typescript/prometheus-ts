import { describe, expect, test } from 'vitest';
import { parsePrometheusConfig } from '../src/config/index.js';
import { createTargetList, createTargetLists, inspectTargetRelabeling, targetUrl } from '../src/scrape/targets.js';
import type { DiscoveredGroup } from '../src/scrape/targets.js';

describe('scrape target construction', () => {
  test('combines static and discovered groups, labels, relabeling and request parameters', () => {
    const config = parsePrometheusConfig({
      scrape_configs: [{
        job_name: 'api',
        scheme: 'https',
        metrics_path: '/metrics',
        params: { module: ['http', 'tcp'], format: ['text'] },
        static_configs: [{ targets: ['api.example:9443'], labels: { region: 'eu', __param_module: 'grpc' } }],
        relabel_configs: [{ source_labels: ['__address__'], target_label: 'instance', replacement: '$1' }],
      }],
    });
    const discovered: DiscoveredGroup[] = [{
      jobName: 'api',
      filePath: '/etc/prometheus/targets.yml',
      group: { targets: ['worker.example:9443'], labels: { cluster: 'prod' } },
    }];
    const lists = createTargetLists(config, discovered);
    expect(lists.activeTargets).toHaveLength(2);
    expect(lists.droppedTargets).toEqual([]);
    const staticTarget = lists.activeTargets[0];
    expect(staticTarget).toMatchObject({ address: 'api.example:9443', scheme: 'https', metricsPath: '/metrics' });
    expect(staticTarget?.labels).toEqual(expect.arrayContaining([
      { name: 'instance', value: 'api.example:9443' }, { name: 'job', value: 'api' }, { name: 'region', value: 'eu' },
    ]));
    expect(targetUrl(staticTarget as NonNullable<typeof staticTarget>).toString())
      .toBe('https://api.example:9443/metrics?format=text&module=grpc&module=tcp');
    expect(lists.activeTargets[1]?.discoveredLabels).toContainEqual({
      name: '__meta_filepath', value: '/etc/prometheus/targets.yml',
    });
    expect(createTargetList(config, discovered)).toHaveLength(2);
    expect(inspectTargetRelabeling(config, 'api', discovered)).toHaveLength(2);
    expect(() => inspectTargetRelabeling(config, 'missing', discovered)).toThrow('does not exist');
  });

  test('records dropped targets and reports invalid addresses and target overrides', () => {
    const droppedConfig = parsePrometheusConfig({
      scrape_configs: [{
        job_name: 'drop',
        static_configs: [{ targets: ['drop.example:9090', 'broken.example:9090'] }],
        relabel_configs: [
          { source_labels: ['__address__'], regex: 'drop\\..*', action: 'drop' },
          { source_labels: ['__address__'], target_label: '__scheme__', replacement: 'ftp' },
        ],
      }],
    });
    const lists = createTargetLists(droppedConfig);
    expect(lists.activeTargets).toEqual([]);
    expect(lists.droppedTargets).toHaveLength(2);
    expect(lists.droppedTargets[0]).not.toHaveProperty('error');
    expect(lists.droppedTargets[1]?.error).toContain('unsupported scheme');

    const relativePath = parsePrometheusConfig({
      scrape_configs: [{
        job_name: 'path',
        static_configs: [{ targets: ['api:9090'] }],
        relabel_configs: [{ source_labels: ['__address__'], target_label: '__metrics_path__', replacement: 'metrics' }],
      }],
    });
    const pathTarget = createTargetList(relativePath)[0];
    expect(pathTarget && targetUrl(pathTarget).pathname).toBe('/metrics');

    const invalidBoolean = parsePrometheusConfig({
      scrape_configs: [{
        job_name: 'boolean',
        static_configs: [{ targets: ['api:9090'] }],
        relabel_configs: [{ source_labels: ['__address__'], target_label: '__scrape_native_histograms__', replacement: 'yes' }],
      }],
    });
    expect(createTargetLists(invalidBoolean).droppedTargets[0]?.error).toContain('expected true or false');
  });

  test('builds additional parameters and reports relabelled address and duration errors', () => {
    const parameters = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'params',
      params: { module: ['http'] },
      static_configs: [{ targets: ['api:9090'], labels: { __param_extra: 'value' } }],
    }] });
    const target = createTargetList(parameters)[0];
    expect(target && [...targetUrl(target).searchParams.entries()]).toEqual([
      ['extra', 'value'], ['module', 'http'],
    ]);

    const removedAddress = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'address',
      static_configs: [{ targets: ['api:9090'] }],
      relabel_configs: [{ regex: '^__address__$', action: 'labeldrop' }],
    }] });
    expect(createTargetLists(removedAddress).droppedTargets[0]?.error).toContain('removed __address__');

    const invalidInterval = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'interval',
      static_configs: [{ targets: ['api:9090'] }],
      relabel_configs: [{ source_labels: ['__address__'], target_label: '__scrape_interval__', replacement: 'invalid' }],
    }] });
    expect(createTargetLists(invalidInterval).droppedTargets[0]?.error).toContain('error parsing scrape interval');

    const longTimeout = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'timeout',
      scrape_interval: '15s',
      scrape_timeout: '10s',
      static_configs: [{ targets: ['api:9090'] }],
      relabel_configs: [{ source_labels: ['__address__'], target_label: '__scrape_timeout__', replacement: '20s' }],
    }] });
    expect(createTargetLists(longTimeout).droppedTargets[0]?.error).toContain('scrape timeout cannot be greater');
  });

  test('honors discovered target overrides and merges empty and populated parameters', () => {
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'overrides',
      params: { module: ['http', 'grpc'], empty: [] },
      static_configs: [],
    }] });
    const discovered: DiscoveredGroup[] = [
      {
        jobName: 'overrides',
        filePath: '/etc/prometheus/discovered.yml',
        group: {
          targets: ['unused:9090'],
          labels: {
            job: 'custom-job',
            __address__: 'https://metrics.example:9443',
            __scheme__: 'https',
            __metrics_path__: '/custom-metrics',
            __scrape_interval__: '20s',
            __scrape_timeout__: '5s',
            __scrape_native_histograms__: 'true',
            __convert_classic_histograms_to_nhcb__: 'false',
            __always_scrape_classic_histograms__: 'true',
            __param_module: 'custom',
            __param_empty: 'extra',
            instance: 'manual-instance',
            __meta_region: 'hidden',
          },
        },
      },
      { jobName: 'other-job', group: { targets: ['ignored:9090'], labels: {} } },
    ];

    const lists = createTargetLists(config, discovered);
    const target = lists.activeTargets[0];

    expect(lists.activeTargets).toHaveLength(1);
    expect(lists.droppedTargets).toEqual([]);
    expect(target).toMatchObject({
      address: 'https://metrics.example:9443',
      scheme: 'https',
      metricsPath: '/custom-metrics',
      requestParams: { empty: ['extra'], module: ['custom', 'grpc'] },
      labels: expect.arrayContaining([
        { name: 'job', value: 'custom-job' },
        { name: 'instance', value: 'manual-instance' },
      ]),
    });
    expect(target?.labels).not.toContainEqual({ name: '__meta_region', value: 'hidden' });
    expect(target?.job.scrapeNativeHistograms).toBe(true);
    expect(target?.job.scrapeProtocols).toEqual(target?.job.scrapeProtocolsWithNativeHistograms);
    expect(target && [...targetUrl(target).searchParams.entries()]).toEqual([
      ['empty', 'extra'], ['module', 'custom'], ['module', 'grpc'],
    ]);
  });

  test('supports unix sockets, missing optional URL fields, and absent job parameters', () => {
    const config = parsePrometheusConfig({ scrape_configs: [{ job_name: 'socket', static_configs: [] }] });
    const socketTarget = createTargetLists(config, [{
      jobName: 'socket',
      group: { targets: ['placeholder:9090'], labels: { __address__: '', __unix_socket__: '/run/prometheus.sock' } },
    }]).activeTargets[0];
    expect(socketTarget).toMatchObject({ address: '', socketPath: '/run/prometheus.sock' });
    expect(socketTarget && targetUrl(socketTarget).toString()).toBe('http://localhost/metrics');

    const paramsConfig = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'no-params',
      static_configs: [{ targets: ['api:9090'], labels: { __param_extra: 'value' } }],
    }] });
    const sourceJob = paramsConfig.scrapeConfigs[0]!;
    const { params: _params, ...jobWithoutParams } = sourceJob;
    const configWithoutParams = { ...paramsConfig, scrapeConfigs: [jobWithoutParams] };
    const target = createTargetList(configWithoutParams)[0];
    expect(target?.requestParams).toEqual({ extra: ['value'] });

    expect(targetUrl({ address: 'api:9090', socketPath: undefined, scheme: 'http', metricsPath: '/metrics' }).toString())
      .toBe('http://api:9090/metrics');
    expect(() => targetUrl({ address: '', socketPath: undefined, scheme: 'http', metricsPath: '/metrics' }))
      .toThrow();
  });

  test('falls back to job target settings after relabeling removes internal defaults', () => {
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'fallbacks',
      scheme: 'https',
      metrics_path: '/fallback-metrics',
      scrape_native_histograms: true,
      static_configs: [{ targets: ['api:9090'] }],
      relabel_configs: [{
        regex: '^(__scheme__|__metrics_path__|__scrape_native_histograms__|__convert_classic_histograms_to_nhcb__|__always_scrape_classic_histograms__)$',
        action: 'labeldrop',
      }],
    }] });
    const target = createTargetList(config)[0];

    expect(target).toMatchObject({ scheme: 'https', metricsPath: '/fallback-metrics' });
    expect(target?.job.scrapeNativeHistograms).toBe(true);
    expect(target?.job.convertClassicHistogramsToNHCB).toBe(false);
    expect(target?.job.alwaysScrapeClassicHistograms).toBe(false);
  });

  test('drops zero and missing scrape durations and preserves primitive discovery errors', () => {
    for (const [label, expected] of [
      ['__scrape_interval__', 'scrape interval cannot be 0'],
      ['__scrape_timeout__', 'scrape timeout cannot be 0'],
    ]) {
      const config = parsePrometheusConfig({ scrape_configs: [{
        job_name: label,
        static_configs: [{ targets: ['api:9090'] }],
        relabel_configs: [{ source_labels: ['__address__'], target_label: label, replacement: '0s' }],
      }] });
      expect(createTargetLists(config).droppedTargets[0]?.error).toContain(expected);
    }

    for (const label of ['__scrape_interval__', '__scrape_timeout__']) {
      const config = parsePrometheusConfig({ scrape_configs: [{
        job_name: label + '_missing',
        static_configs: [{ targets: ['api:9090'] }],
        relabel_configs: [{ regex: '^' + label + '$', action: 'labeldrop' }],
      }] });
      expect(createTargetLists(config).droppedTargets[0]?.error).toContain('error parsing scrape');
    }

    const config = parsePrometheusConfig({ scrape_configs: [{ job_name: 'primitive-error', static_configs: [] }] });
    const labels = new Proxy({}, { ownKeys: () => { throw 'labels failed'; } });
    const hostileGroup = { targets: ['api:9090'], labels } as unknown as DiscoveredGroup['group'];
    expect(createTargetLists(config, [{ jobName: 'primitive-error', group: hostileGroup }]).droppedTargets[0]?.error)
      .toBe('labels failed');
  });

  test('deduplicates identical target relabel inspections', () => {
    const config = parsePrometheusConfig({ scrape_configs: [{
      job_name: 'duplicates',
      static_configs: [{ targets: ['api:9090', 'api:9090'] }],
    }] });

    expect(inspectTargetRelabeling(config, 'duplicates', [])).toHaveLength(1);
  });
});
