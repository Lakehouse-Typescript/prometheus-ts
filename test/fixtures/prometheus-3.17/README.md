# Prometheus 3.17 fixtures

The histogram chunks were encoded with Prometheus Go module `v0.317.0`.
They cover integer and float histograms with custom and exponential buckets.
The block was created with the same module's `tsdb.NewBlockWriter` and contains
six native histogram samples across two series.

The regression tests read the block and compare re-encoded chunks byte for
byte with the upstream output.
