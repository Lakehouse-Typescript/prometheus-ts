package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/prometheus/prometheus/model/labels"
	"github.com/prometheus/prometheus/promql"
	"github.com/prometheus/prometheus/promql/parser"
	"github.com/prometheus/prometheus/storage"
	"github.com/prometheus/prometheus/tsdb"
)

const (
	instanceCount   = 300
	sampleCount     = 240
	sampleInterval  = int64(15_000)
	startTimeMs     = int64(1_700_000_000_000)
	rangeDurationMs = int64(30 * 60_000)
)

var targetMillis = 75.0
var trialCount = 7

type workload struct {
	Name       string   `json:"name"`
	Mode       string   `json:"mode"`
	Query      string   `json:"query"`
	QueryParts []string `json:"queryParts"`
}

type seriesDefinition struct {
	labels  labels.Labels
	valueAt func(sampleIndex int) float64
}

type summary struct {
	count int
	sum   float64
	min   float64
	max   float64
}

type benchmarkResult struct {
	Name       string  `json:"name"`
	Mode       string  `json:"mode"`
	Query      string  `json:"query"`
	MedianMs   float64 `json:"medianMs"`
	Iterations int     `json:"iterations"`
	Count      int     `json:"count"`
	Sum        float64 `json:"sum"`
}

type report struct {
	Runtime          string            `json:"runtime"`
	PrometheusCommit string            `json:"prometheusCommit"`
	Series           int               `json:"series"`
	SamplesPerSeries int               `json:"samplesPerSeries"`
	Results          []benchmarkResult `json:"results"`
}

var routes = []string{"/catalog", "/checkout", "/search", "/orders"}
var statuses = []string{"200", "400", "500"}
var bucketBounds = []string{"0.1", "0.25", "0.5", "1", "+Inf"}
var bucketFractions = []float64{0.2, 0.55, 0.85, 0.97, 1}

func makeLabels(metric string, values map[string]string) labels.Labels {
	pairs := []string{labels.MetricName, metric}
	for name, value := range values {
		pairs = append(pairs, name, value)
	}
	return labels.FromStrings(pairs...)
}

func buildSeriesDefinitions() []seriesDefinition {
	definitions := make([]seriesDefinition, 0, instanceCount*13)
	add := func(seriesLabels labels.Labels, valueAt func(int) float64) {
		definitions = append(definitions, seriesDefinition{
			labels:  seriesLabels,
			valueAt: valueAt,
		})
	}

	for index := 0; index < instanceCount; index++ {
		job := "api"
		if index%5 == 0 {
			job = "worker"
		}
		instance := job + "-" + fmt.Sprintf("%04d", index)
		region := "eu-west"
		if index%2 == 0 {
			region = "us-east"
		}
		route := routes[index%len(routes)]
		status := statuses[index%len(statuses)]
		base := map[string]string{"job": job, "instance": instance, "region": region}
		requestLabels := makeLabels(
			"http_requests_total",
			withValues(base, map[string]string{"route": route, "status": status}),
		)
		errorLabels := makeLabels(
			"http_errors_total",
			withValues(base, map[string]string{"route": route, "status": status}),
		)
		requestRate := 1 + index%9
		errorRate := 1 + index%3
		requestBase := 1_000 + index*10
		id := index

		add(makeLabels("up", base), func(int) float64 {
			if id%97 == 0 {
				return 0
			}
			return 1
		})
		cluster := "prod-west"
		if index%2 == 0 {
			cluster = "prod-east"
		}
		add(
			makeLabels(
				"target_info",
				withValues(base, map[string]string{"cluster": cluster}),
			),
			func(int) float64 { return 1 },
		)
		add(makeLabels("cpu_usage_ratio", base), func(sampleIndex int) float64 {
			return float64((id*11+sampleIndex*7)%101) / 100
		})
		add(makeLabels("memory_usage_bytes", base), func(sampleIndex int) float64 {
			return float64(100_000_000 + id*100_000 + sampleIndex*512)
		})
		add(requestLabels, func(sampleIndex int) float64 {
			return float64(requestBase + sampleIndex*requestRate)
		})
		add(errorLabels, func(sampleIndex int) float64 {
			return float64(100 + id*2 + sampleIndex*errorRate)
		})
		add(
			makeLabels(
				"http_request_duration_seconds_count",
				withValues(base, map[string]string{"route": route, "status": status}),
			),
			func(sampleIndex int) float64 {
				return float64(requestBase + sampleIndex*requestRate)
			},
		)
		add(
			makeLabels(
				"http_request_duration_seconds_sum",
				withValues(base, map[string]string{"route": route, "status": status}),
			),
			func(sampleIndex int) float64 {
				return float64(50+id) + float64(sampleIndex*requestRate)*0.25
			},
		)

		for bucketIndex, bound := range bucketBounds {
			fraction := bucketFractions[bucketIndex]
			add(
				makeLabels(
					"http_request_duration_seconds_bucket",
					withValues(base, map[string]string{
						"route": route, "status": status, "le": bound,
					}),
				),
				func(sampleIndex int) float64 {
					bucketRate := math.Floor(float64(requestRate) * fraction)
					return float64(requestBase + sampleIndex*int(bucketRate))
				},
			)
		}
	}
	return definitions
}

func withValues(base, extra map[string]string) map[string]string {
	values := make(map[string]string, len(base)+len(extra))
	for key, value := range base {
		values[key] = value
	}
	for key, value := range extra {
		values[key] = value
	}
	return values
}

func loadWorkloads() ([]workload, error) {
	path := filepath.Join("..", "workloads.json")
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var workloads []workload
	err = json.Unmarshal(data, &workloads)
	if err != nil {
		return nil, err
	}
	for index := range workloads {
		if workloads[index].Query == "" {
			workloads[index].Query = strings.Join(workloads[index].QueryParts, "")
		}
	}
	filter := os.Getenv("PROMQL_BENCH_FILTER")
	if filter == "" {
		return workloads, nil
	}
	filtered := make([]workload, 0)
	for _, item := range workloads {
		if strings.Contains(item.Name, filter) {
			filtered = append(filtered, item)
		}
	}
	if len(filtered) == 0 {
		return nil, fmt.Errorf(
			"PROMQL_BENCH_FILTER %q did not match a workload",
			filter,
		)
	}
	return filtered, nil
}

func loadDatabase(
	ctx context.Context,
	directory string,
	definitions []seriesDefinition,
) (*tsdb.DB, error) {
	options := tsdb.DefaultOptions()
	options.MinBlockDuration = 24 * 60 * 60_000
	options.MaxBlockDuration = 24 * 60 * 60_000
	database, err := tsdb.Open(directory, nil, nil, options, nil)
	if err != nil {
		return nil, err
	}
	database.DisableCompactions()
	refs := make([]storage.SeriesRef, len(definitions))
	for sampleIndex := 0; sampleIndex <= sampleCount; sampleIndex++ {
		appender := database.Appender(ctx)
		timestamp := startTimeMs + int64(sampleIndex)*sampleInterval
		for seriesIndex, definition := range definitions {
			ref, appendErr := appender.Append(
				refs[seriesIndex],
				definition.labels,
				timestamp,
				definition.valueAt(sampleIndex),
			)
			if appendErr != nil {
				_ = appender.Rollback()
				_ = database.Close()
				return nil, appendErr
			}
			refs[seriesIndex] = ref
		}
		if err := appender.Commit(); err != nil {
			_ = database.Close()
			return nil, err
		}
	}
	return database, nil
}

func add(summary *summary, value float64) {
	summary.count++
	summary.sum += value
	if summary.count == 1 || value < summary.min {
		summary.min = value
	}
	if summary.count == 1 || value > summary.max {
		summary.max = value
	}
}

func summarize(value parser.Value) summary {
	result := summary{}
	switch samples := value.(type) {
	case promql.Scalar:
		add(&result, samples.V)
	case promql.Vector:
		for _, sample := range samples {
			add(&result, sample.F)
		}
	case promql.Matrix:
		for _, series := range samples {
			for _, sample := range series.Floats {
				add(&result, sample.F)
			}
		}
	}
	return result
}

func execute(
	engine *promql.Engine,
	database *tsdb.DB,
	item workload,
) (summary, error) {
	ctx := context.Background()
	var query promql.Query
	var err error
	end := startTimeMs + int64(sampleCount)*sampleInterval
	if item.Mode == "instant" {
		query, err = engine.NewInstantQuery(
			ctx,
			database,
			nil,
			item.Query,
			time.UnixMilli(end),
		)
	} else {
		query, err = engine.NewRangeQuery(
			ctx,
			database,
			nil,
			item.Query,
			time.UnixMilli(end-rangeDurationMs),
			time.UnixMilli(end),
			time.Duration(sampleInterval)*time.Millisecond,
		)
	}
	if err != nil {
		return summary{}, err
	}
	result := query.Exec(ctx)
	query.Close()
	if result.Err != nil {
		return summary{}, result.Err
	}
	return summarize(result.Value), nil
}

func median(values []float64) float64 {
	ordered := append([]float64(nil), values...)
	sort.Float64s(ordered)
	return ordered[len(ordered)/2]
}

func benchmark(
	engine *promql.Engine,
	database *tsdb.DB,
	item workload,
) (benchmarkResult, error) {
	var last summary
	for range 5 {
		result, err := execute(engine, database, item)
		if err != nil {
			return benchmarkResult{}, err
		}
		last = result
	}

	started := time.Now()
	for range 3 {
		result, err := execute(engine, database, item)
		if err != nil {
			return benchmarkResult{}, err
		}
		last = result
	}
	calibrationMs := float64(time.Since(started).Nanoseconds()) / 3_000_000
	iterations := int(math.Ceil(targetMillis / math.Max(calibrationMs, 0.001)))
	if iterations < 1 {
		iterations = 1
	}
	if iterations > 2_000 {
		iterations = 2_000
	}
	trials := make([]float64, 0, trialCount)
	for range trialCount {
		started = time.Now()
		for range iterations {
			result, err := execute(engine, database, item)
			if err != nil {
				return benchmarkResult{}, err
			}
			last = result
		}
		elapsedMs := float64(time.Since(started).Nanoseconds()) /
			float64(iterations) / 1_000_000
		trials = append(trials, elapsedMs)
	}
	return benchmarkResult{
		Name: item.Name, Mode: item.Mode, Query: item.Query,
		MedianMs: median(trials), Iterations: iterations,
		Count: last.count, Sum: last.sum,
	}, nil
}

func main() {
	ctx := context.Background()
	workloads, err := loadWorkloads()
	if err != nil {
		fatal(err)
	}
	directory, err := os.MkdirTemp("", "prometheus-go-promql-bench-")
	if err != nil {
		fatal(err)
	}
	defer os.RemoveAll(directory)
	definitions := buildSeriesDefinitions()
	fmt.Fprintf(
		os.Stderr,
		"[prometheus-go] loading %d series x %d samples\n",
		len(definitions),
		sampleCount+1,
	)
	database, err := loadDatabase(ctx, directory, definitions)
	if err != nil {
		fatal(err)
	}
	fmt.Fprintln(os.Stderr, "[prometheus-go] fixture ready")
	defer database.Close()
	engine := promql.NewEngine(promql.EngineOpts{
		MaxSamples:           50_000_000,
		Timeout:              time.Minute,
		LookbackDelta:        5 * time.Minute,
		EnableAtModifier:     true,
		EnableNegativeOffset: true,
		NoStepSubqueryIntervalFn: func(int64) int64 {
			return int64(time.Minute / time.Millisecond)
		},
	})
	defer engine.Close()

	results := make([]benchmarkResult, 0, len(workloads))
	for index, item := range workloads {
		fmt.Fprintf(
			os.Stderr,
			"[prometheus-go] %d/%d %s\n",
			index+1,
			len(workloads),
			item.Name,
		)
		result, err := benchmark(engine, database, item)
		if err != nil {
			fatal(fmt.Errorf("%s (%s): %w", item.Name, item.Query, err))
		}
		results = append(results, result)
		fmt.Fprintf(
			os.Stderr,
			"[prometheus-go] %s: %.3f ms/op\n",
			item.Name,
			result.MedianMs,
		)
	}
	output := report{
		Runtime:          "prometheus-go",
		PrometheusCommit: "e2e28adeee2c5883d000fc82aca6008cfbf7e96d",
		Series:           len(definitions), SamplesPerSeries: sampleCount + 1,
		Results: results,
	}
	if err := json.NewEncoder(os.Stdout).Encode(output); err != nil {
		fatal(err)
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

func init() {
	if value := os.Getenv("PROMQL_BENCH_TARGET_MS"); value != "" {
		parsed, err := strconv.ParseFloat(value, 64)
		if err != nil || parsed <= 0 {
			panic("PROMQL_BENCH_TARGET_MS must be a positive number")
		}
		targetMillis = parsed
	}
	if value := os.Getenv("PROMQL_BENCH_TRIALS"); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 1 {
			panic("PROMQL_BENCH_TRIALS must be a positive integer")
		}
		trialCount = parsed
	}
}
