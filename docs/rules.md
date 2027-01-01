# Rules and alerting

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

A recording rule saves a PromQL result as a new metric. An alerting rule
tracks a condition over time and can send firing and resolved alerts to
Alertmanager.

On this page

- [Add a rule group](#add-a-rule-group)
- [Test the rule group](#test-the-rule-group)
- [Set evaluation timing](#set-evaluation-timing)
- [Send alerts to Alertmanager](#send-alerts-to-alertmanager)

## Add a rule group

With the [quickstart](../README.md#quick-start) running, save the rules below
as `self-rules.yml` next to `prometheus.yml`.

```yaml
groups:
  - name: self-monitoring
    interval: 15s
    rules:
      - record: job:prometheus_up:sum
        expr: sum by (job) (up{job="prometheus"})
      - alert: PrometheusScrapeDown
        expr: up{job="prometheus"} == 0
        for: 1m
        annotations:
          summary: 'Scrape failed for {{ $labels.instance }}'
```

Add `rule_files` at the top level of `prometheus.yml`.

```yaml
rule_files:
  - self-rules.yml
```

Check the rules before reloading the server.

```sh
promtool check rules self-rules.yml
```

After reloading, open **Rules** to see the group. Query
`job:prometheus_up:sum` after the first successful scrape and rule
evaluation. The recorded value is `1` when the self-scrape is healthy.
Use a separate monitoring instance to detect server downtime.
[Reload the server](configuration.md#reload-and-check-readiness)

`for` sets how long the condition stays pending before it fires.
`keep_firing_for` lets an alert keep firing briefly after the condition
clears. Labels and annotations can refer to the sample and its labels or
run PromQL helper queries. [Alert templates](practices/alert_templates.md)

## Test the rule group

Save the fixture as `self-rules.test.yml` next to `self-rules.yml`. It
checks that the recording rule saves the first healthy sample and that
the alert fires after a full minute of failed scrapes.

```yaml
rule_files:
  - self-rules.yml
evaluation_interval: 15s
tests:
  - name: self-monitoring
    interval: 15s
    input_series:
      - series: 'up{job="prometheus",instance="127.0.0.1:9090"}'
        values: '1 0 0 0 0 0'
    promql_expr_test:
      - expr: 'job:prometheus_up:sum'
        eval_time: 0s
        exp_samples:
          - labels: 'job:prometheus_up:sum{job="prometheus"}'
            value: 1
    alert_rule_test:
      - eval_time: 15s
        alertname: PrometheusScrapeDown
        exp_alerts: []
      - eval_time: 1m15s
        alertname: PrometheusScrapeDown
        exp_alerts:
          - exp_labels:
              instance: '127.0.0.1:9090'
              job: prometheus
            exp_annotations:
              summary: 'Scrape failed for 127.0.0.1:9090'
```

Run the fixture with `promtool test rules self-rules.test.yml`.
The test runs against the samples in the fixture, so you can run it with
the server stopped. [Rule test options](tools.md#test-rules)

## Set evaluation timing

Use `global.evaluation_interval` for the default rule period and `interval`
on a group to override it. Use `global.rule_query_offset` or a group's
`query_offset` to evaluate rules against an earlier time so delayed samples
can arrive. Recording samples and alert state use the group's scheduled
evaluation time.

Rule groups run concurrently. Enable `--enable-feature=concurrent-rule-eval`
to evaluate independent rules within a group concurrently while keeping
dependent evaluations in order. `--rules.max-concurrent-evals` caps this work
at `4` by default when enabled. The shared `--query.max-concurrency` limit
still applies. Use the same feature options in
[rule unit tests](tools.md#test-rules).

Recording rules can specify `metadata.help`, `metadata.type`, and
`metadata.unit`. Enable `auto-recording-metadata` to infer missing type and
unit values from compatible inputs and the output sample kind. With
`type-and-unit-labels` enabled, configured or inferred type and unit also
appear as queryable labels. [Metric metadata](feature-status.md#metric-metadata-and-start-timestamps)

## Send alerts to Alertmanager

```yaml
global:
  external_labels:
    cluster: production

alerting:
  alert_relabel_configs:
    - action: labeldrop
      regex: replica
  alertmanagers:
    - static_configs:
        - targets: ['localhost:9093']
```

`global.external_labels` adds labels to outgoing alerts, and
`alerting.alert_relabel_configs` shapes their payload. The notifier sends to
Alertmanager API v2, refreshes firing alerts periodically, and retains
resolved alerts for delivery. New and resolved alerts are sent promptly.
The default minimum resend delay is one minute and can be set with
`--rules.alert.resend-delay`. List destinations at `/api/v1/alertmanagers`
and inspect notification counters at `/metrics`.

Use any supported [discovery provider](discovery.md) for dynamic destinations.
For example, a file source can group Alertmanagers by region. Target
relabeling can set `__address__`, `__scheme__`, and `__alerts_path__`.

```yaml
alerting:
  alertmanagers:
    - file_sd_configs:
        - files: [targets/alertmanagers/*.yml]
          refresh_interval: 30s
      relabel_configs:
        - source_labels: [region]
          regex: eu-west
          action: keep
```

Use `http_config` on an Alertmanager entry for the same authentication, TLS,
HTTP/2, and proxy options used by [scrape requests](configuration.md#customize-target-requests).
`/api/v1/status/config` masks inline secrets.
