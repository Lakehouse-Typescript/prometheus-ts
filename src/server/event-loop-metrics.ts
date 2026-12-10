import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

export class EventLoopMetrics {
  private readonly delay = monitorEventLoopDelay({ resolution: 20 });
  private enabled = false;

  start(): void {
    if (this.enabled) {return;}
    this.delay.reset();
    this.delay.enable();
    this.enabled = true;
  }

  stop(): void {
    if (!this.enabled) {return;}
    this.delay.disable();
    this.enabled = false;
  }

  exposition(): readonly string[] {
    if (!this.enabled) {return Object.freeze([]);}
    const sampleCount = this.delay.count;
    const seconds = (nanoseconds: number): number => sampleCount > 0 && Number.isFinite(nanoseconds)
      ? nanoseconds / 1_000_000_000
      : 0;
    const utilization = performance.eventLoopUtilization().utilization;
    return Object.freeze([
      '# HELP prometheus_ts_event_loop_delay_mean_seconds Mean event-loop delay in seconds.',
      '# TYPE prometheus_ts_event_loop_delay_mean_seconds gauge',
      `prometheus_ts_event_loop_delay_mean_seconds ${seconds(this.delay.mean)}`,
      '# HELP prometheus_ts_event_loop_delay_p99_seconds 99th percentile event-loop delay in seconds.',
      '# TYPE prometheus_ts_event_loop_delay_p99_seconds gauge',
      `prometheus_ts_event_loop_delay_p99_seconds ${seconds(this.delay.percentile(99))}`,
      '# HELP prometheus_ts_event_loop_delay_max_seconds Maximum event-loop delay in seconds.',
      '# TYPE prometheus_ts_event_loop_delay_max_seconds gauge',
      `prometheus_ts_event_loop_delay_max_seconds ${seconds(this.delay.max)}`,
      '# HELP prometheus_ts_event_loop_utilization Fraction of elapsed event-loop time spent active.',
      '# TYPE prometheus_ts_event_loop_utilization gauge',
      `prometheus_ts_event_loop_utilization ${Number.isFinite(utilization) ? utilization : 0}`,
    ]);
  }
}
