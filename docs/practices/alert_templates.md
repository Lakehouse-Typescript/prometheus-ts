# Alert field templates

[Project overview](../../README.md) · [Quick start](../../README.md#quick-start) · [CLI](../../README.md#command-line) · [Features](../../FEATURES.md)

Alert labels and annotations support Go-template syntax with Prometheus data and helper functions. Templates run for each alert instance during every rule evaluation.

## Write an alert template

```yaml
groups:
  - name: api
    rules:
      - alert: HighRequestErrorRate
        expr: sum by (service, instance) (rate(http_requests_total{status=~"5.."}[5m])) / sum by (service, instance) (rate(http_requests_total[5m])) > 0.05
        for: 5m
        labels:
          severity: page
          service: '{{ $labels.service }}'
        annotations:
          summary: '{{ $labels.service }} error rate is {{ $value | humanizePercentage }}'
          top_instances: >-
            {{ range query "topk(3, rate(http_requests_total[5m]))" }}
            {{ .Labels.instance }}: {{ .Value | humanize }}
            {{ end }}
```

## Read alert data

Templates can use conditionals, ranges, variables, pipelines, and named template definitions. The alert data is available through `.Labels`, `.ExternalLabels`, `.ExternalURL`, and `.Value`, with `$labels`, `$externalLabels`, `$externalURL`, and `$value` convenience variables.

## Query related metrics

The `query` function evaluates an instant-vector PromQL expression at the alert evaluation timestamp. Its evaluations use the query engine's configured timeout, concurrency, storage sources, and cost limits. Query results contain `Labels` and `Value` fields and can be iterated with `range` or processed with `first`, `label`, `value`, and `sortByLabel`.

Prometheus number, duration, string, URL, and query-result helpers are available, including `humanize`, `humanize1024`, `humanizeDuration`, `humanizePercentage`, `humanizeTimestamp`, `toTime`, `toDuration`, `parseDuration`, `graphLink`, `tableLink`, `match`, `reReplaceAll`, `stripPort`, and `stripDomain`.

## Inspect template expansion

Each field expansion is counted by `prometheus_template_text_expansions_total`; failures are counted by `prometheus_template_text_expansion_failures_total`. A field with an expansion error retains an explanatory `<error expanding template: ...>` value so the alert can still be evaluated and delivered.
