import type { PromQLVector } from '../promql/ast.js';

export type RuleManagerOptions = Readonly<{
  enableConcurrentRuleEval?: boolean;
  maxConcurrentEvals?: number;
  allowUnquotedUTF8Names?: boolean;
  enableTypeAndUnitLabels?: boolean;
  autoRecordingMetadata?: boolean;
  /** Notify with the changed group key and its alerts after each evaluation. */
  notifyByGroup?: boolean;
  /**
   * Restore the `for` state of pending alerts from stored ALERTS_FOR_STATE series
   * after the first evaluation of each group the manager starts with, as Prometheus
   * does after a restart. Groups added by a later reload are not restored.
   */
  restoreForState?: boolean;
  /** How far back to look for ALERTS_FOR_STATE when restoring (default 1h). */
  forOutageToleranceMs?: number;
  /** Minimum time a restored alert still waits before firing (default 10m). */
  forGracePeriodMs?: number;
}>;

export type AlertStatus = Readonly<{
  name: string;
  state: 'pending' | 'firing';
  labels: Readonly<Record<string, string>>;
  annotations: Readonly<Record<string, string>>;
  activeAt: number;
  firedAt: number | undefined;
  value: number;
  generatorURL?: string;
  evaluationIntervalMs?: number;
}>;

export type AlertTemplateMetrics = Readonly<{
  expansions: number;
  failures: number;
}>;

export type RuleAlertStatus = Readonly<{
  labels: Readonly<Record<string, string>>;
  annotations: Readonly<Record<string, string>>;
  state: 'pending' | 'firing';
  activeAt: number;
  value: number;
}>;

export type RuleStatus = Readonly<{
  name: string;
  type: 'recording' | 'alerting';
  health: 'unknown' | 'ok' | 'err';
  query: string;
  labels: Readonly<Record<string, string>>;
  lastEvaluation: number | undefined;
  evaluationDurationSeconds: number;
  lastError: string | undefined;
  state?: 'unknown' | 'inactive' | 'pending' | 'firing';
  annotations?: Readonly<Record<string, string>>;
  forMs?: number;
  keepFiringForMs?: number;
  alerts: readonly RuleAlertStatus[];
}>;

export type RuleGroupStatus = Readonly<{
  name: string;
  file: string;
  intervalMs: number;
  queryOffsetMs: number;
  limit: number;
  lastEvaluation: number | undefined;
  evaluationDurationSeconds: number | undefined;
  lastError: string | undefined;
  rules: readonly RuleStatus[];
}>;

export type RuleAlertIndexEntry = {
  alerts: RuleAlertStatus[];
  hasFiring: boolean;
  hasPending: boolean;
};

export type RuleAlertIndex = Map<string, Map<number, RuleAlertIndexEntry>>;

export function alertStatusState(
  lastEvaluation: number | undefined,
  indexedAlerts: RuleAlertIndexEntry | undefined,
): 'unknown' | 'firing' | 'pending' | 'inactive' {
  if (lastEvaluation === undefined) {
    return 'unknown';
  }
  if (indexedAlerts?.hasFiring) {
    return 'firing';
  }
  if (indexedAlerts?.hasPending) {
    return 'pending';
  }
  return 'inactive';
}

export type MutableAlert = {
  key: string;
  /** The owning group's ruleGroupKey (file and name). */
  group: string;
  ruleIndex: number;
  name: string;
  state: 'pending' | 'firing';
  labels: Readonly<Record<string, string>>;
  annotations: Readonly<Record<string, string>>;
  activeAt: number;
  firedAt: number | undefined;
  lastActiveAt: number;
  keepFiringSince: number | undefined;
  value: number;
  keepFiringForMs: number;
  expression: string;
  evaluationIntervalMs: number;
};

export type MutableGroupStatus = {
  lastEvaluation: number | undefined;
  evaluationDurationSeconds: number | undefined;
  lastError: string | undefined;
  ruleHealth: Map<number, 'unknown' | 'ok' | 'err'>;
  ruleLastEvaluation: Map<number, number>;
  ruleEvaluationDurationSeconds: Map<number, number>;
  ruleLastError: Map<number, string>;
};

export type RuleEvaluationOutcome =
  | Readonly<{
    status: 'fulfilled';
    value: PromQLVector;
    releaseResultLease: () => void;
    startedAt: number;
    completedAt: number;
  }>
  | Readonly<{ status: 'rejected'; reason: unknown; startedAt: number; completedAt: number }>;

export class RuleEvaluationLimiter {
  private running = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.running >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.running += 1;
    }
    return () => {
      const next = this.waiters.shift();
      if (next) {next();}
      else {this.running -= 1;}
    };
  }
}

