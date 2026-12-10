# Prometheus block fixture

The included TSDB block was generated with the official Prometheus 3.13.6 `promtool` from `prometheus-3.13.6.om`:

```sh
promtool tsdb create-blocks-from openmetrics prometheus-3.13.6.om .
```

The Linux amd64 release archive used for generation had SHA-256 `19b5624e7a7af7459131b8187264e2bc9a00babc5400b556c73134307985e7af`.
