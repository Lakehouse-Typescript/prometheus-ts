# OpenMetrics 2.0

[Project overview](../../README.md) · [Quick start](../../README.md#quick-start) · [CLI](../../README.md#command-line) · [Features](../../FEATURES.md)

Enable OpenMetrics 2.0 to scrape exporters that use the final or
release-candidate content type. The parser supports quoted UTF-8 names,
inline start timestamps, multiple timestamped exemplars, composite
summaries, and classic, gauge, and native histograms.

## Enable scraping

Add `scrape_protocols` to the `global` section in `prometheus.yml` or to
the job that uses OpenMetrics 2.0. Put the format your exporter serves
first, followed by any fallback formats.

```yaml
global:
  scrape_protocols:
    - OpenMetricsText2.0.0
    - OpenMetricsText2.0.0-rc
    - OpenMetricsText1.0.0
    - OpenMetricsText0.0.1
    - PrometheusText1.0.0
    - PrometheusText0.0.4
```

Check the config and start the server with the same feature flag.
[Development instructions](../../README.md#development)

```sh
promtool check config prometheus.yml --enable-feature=openmetrics2
prometheus --config.file=prometheus.yml --enable-feature=openmetrics2
```

## Federate or export samples

With the feature enabled, request OpenMetrics 2.0 from `/federate` by
sending `Accept: application/openmetrics-text; version=2.0.0; charset=utf-8`.
Prometheus text remains the default federation format.

To export stored samples as OpenMetrics 2.0, run:

```sh
promtool tsdb dump-openmetrics ./data --enable-feature=openmetrics2
```

Matching summary and classic histogram series are recombined into composite
samples. Native histograms retain their bucket schema.

## Configure histograms

Native histograms use the job's `scrape_native_histograms`, `native_histogram_bucket_limit`, and `native_histogram_min_bucket_factor` settings. Classic histogram buckets remain available with `always_scrape_classic_histograms`; classic-only histograms can use `convert_classic_histograms_to_nhcb`.

OpenMetrics 2.0 uses the `# EOF` end marker. Scalar, summary, and histogram samples then flow through the regular scrape lifecycle, including timestamp handling, metric relabeling, scrape limits, exemplar storage, and metric-family metadata.

## Validate and import

Check the exposition file with the feature enabled.

```sh
promtool check metrics exposition.txt --enable-feature=openmetrics2
```

To import timestamped samples and native histograms from that file into
TSDB blocks, choose an output directory.

```sh
promtool tsdb create-blocks-from openmetrics exposition.txt ./imported-data \
  --enable-feature=openmetrics2
```

See [Import and export OpenMetrics](../tools.md#import-and-export-openmetrics)
for timestamp and end-marker requirements.
