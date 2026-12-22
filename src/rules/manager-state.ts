import type { Appendable } from '../storage/interfaces.js';
import type { PromQLQueryEngine } from '../promql/engine.js';
import type { RuleGroup } from './parser.js';
import {
  planRuleEvaluationBatches,
  type RuleEvaluationBatch,
} from './dependencies.js';
import { createSample } from '../model/sample.js';
import type { Label } from '../model/labels.js';
import {
  RuleEvaluationLimiter,
  type AlertStatus,
  type MutableAlert,
  type MutableGroupStatus,
  type RuleManagerOptions,
} from './manager-types.js';
import {
  alertKey,
  ruleIdentity,
  ruleKey,
  ruleGroupKey,
  staleMetric,
} from './manager-utils.js';
import { log } from '../util/logger.js';

export abstract class RuleManagerState {
  protected readonly alerts = new Map<string, MutableAlert>();
  protected readonly alertsByGroup = new Map<
    string, Map<string, MutableAlert>
  >();
  protected readonly recordingRuleSeries = new Map<
    string,
    {
      labels: Map<string, readonly Label[]>;
      lastEvaluation: number;
    }
  >();
  protected readonly groupStates = new Map<string, MutableGroupStatus>();
  protected groups: readonly RuleGroup[] = [];
  protected queryEngine: PromQLQueryEngine;
  protected externalLabels: Readonly<Record<string, string>>;
  protected controller: AbortController | undefined;
  protected loops: Promise<void>[] = [];
  protected readonly enableConcurrentRuleEval: boolean;
  protected readonly allowUnquotedUTF8Names: boolean;
  protected readonly enableTypeAndUnitLabels: boolean;
  readonly autoRecordingMetadata: boolean;
  protected readonly storage: Appendable;
  protected readonly onAlertsChanged:
    | ((
        alerts: readonly AlertStatus[],
        timestamp: number,
        groupKey?: string,
      ) => void | Promise<void>)
    | undefined;
  protected readonly notifyByGroup: boolean;
  protected readonly externalUrl: string;
  protected readonly ruleEvaluationLimiter: RuleEvaluationLimiter | undefined;
  protected ruleEvaluationBatches = new Map<
    string,
    readonly RuleEvaluationBatch[]
  >();
  protected templateExpansions = 0;
  protected templateExpansionFailures = 0;
  protected alertNotificationQueue: Promise<void> = Promise.resolve();
  protected readonly forStateRestorePending = new Set<string>();
  protected readonly forOutageToleranceMs: number;
  protected readonly forGracePeriodMs: number;

  constructor(
    groups: readonly RuleGroup[],
    queryEngine: PromQLQueryEngine,
    storage: Appendable,
    externalLabels: Readonly<Record<string, string>> = {},
    onAlertsChanged:
      | ((
          alerts: readonly AlertStatus[],
          timestamp: number,
          groupKey?: string,
        ) => void | Promise<void>)
      | undefined = undefined,
    externalUrl = '',
    options: RuleManagerOptions = {},
  ) {
    this.storage = storage;
    this.onAlertsChanged = onAlertsChanged;
    this.notifyByGroup = options.notifyByGroup ?? false;
    this.externalUrl = externalUrl;
    this.queryEngine = queryEngine;
    this.externalLabels = externalLabels;
    this.enableConcurrentRuleEval = options.enableConcurrentRuleEval ?? false;
    this.allowUnquotedUTF8Names = options.allowUnquotedUTF8Names ?? false;
    this.enableTypeAndUnitLabels = options.enableTypeAndUnitLabels ?? false;
    this.autoRecordingMetadata = options.autoRecordingMetadata ?? false;
    const maxConcurrentEvals = options.maxConcurrentEvals ?? 4;
    if (!Number.isSafeInteger(maxConcurrentEvals) || maxConcurrentEvals <= 0) {
      throw new RangeError(
        'Maximum concurrent rule evaluations must be a positive safe integer',
      );
    }
    this.ruleEvaluationLimiter = this.enableConcurrentRuleEval
      ? new RuleEvaluationLimiter(maxConcurrentEvals)
      : undefined;
    this.forOutageToleranceMs = options.forOutageToleranceMs ?? 3_600_000;
    this.forGracePeriodMs = options.forGracePeriodMs ?? 600_000;
    for (const [name, value] of [
      ['outage tolerance', this.forOutageToleranceMs],
      ['grace period', this.forGracePeriodMs],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(
          `Alert for-state ${name} must be a non-negative safe integer`,
        );
      }
    }
    this.configureGroups(groups);
    if (options.restoreForState) {
      for (const group of groups) {
        this.forStateRestorePending.add(ruleGroupKey(group));
      }
    }
  }

  protected configureGroups(groups: readonly RuleGroup[]): void {
    this.groups = groups;
    this.groupStates.clear();
    this.ruleEvaluationBatches = new Map();
    for (const group of groups) {
      this.groupStates.set(ruleGroupKey(group), {
        lastEvaluation: undefined,
        evaluationDurationSeconds: undefined,
        lastError: undefined,
        ruleHealth: new Map(
          group.rules.map((_rule, index) => [index, 'unknown']),
        ),
        ruleLastEvaluation: new Map(),
        ruleEvaluationDurationSeconds: new Map(),
        ruleLastError: new Map(),
      });
      if (this.enableConcurrentRuleEval) {
        this.ruleEvaluationBatches.set(
          ruleGroupKey(group),
          planRuleEvaluationBatches(group.rules, this.allowUnquotedUTF8Names),
        );
      }
    }
  }

  protected groupAlerts(groupKey: string): ReadonlyMap<string, MutableAlert> {
    return this.alertsByGroup.get(groupKey) ?? new Map();
  }

  protected setAlert(alert: MutableAlert): void {
    this.alerts.set(alert.key, alert);
    let group = this.alertsByGroup.get(alert.group);
    if (!group) {
      group = new Map();
      this.alertsByGroup.set(alert.group, group);
    }
    group.set(alert.key, alert);
  }

  protected deleteAlert(key: string, groupKey: string): void {
    this.alerts.delete(key);
    const group = this.alertsByGroup.get(groupKey);
    group?.delete(key);
    if (group?.size === 0) {this.alertsByGroup.delete(groupKey);}
  }

  start(): void {
    if (this.controller) {
      return;
    }
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.loops = this.groups.map((group) => this.runGroup(group, signal));
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await Promise.allSettled(this.loops);
    this.controller = undefined;
    this.loops = [];
  }

  async evaluateAt(timestamp: number): Promise<void> {
    if (!Number.isSafeInteger(timestamp)) {
      throw new RangeError(
        'Rule evaluation timestamp must be safe integer milliseconds',
      );
    }
    if (this.controller) {
      throw new Error(
        'Cannot evaluate rules manually while the rule manager is running',
      );
    }
    for (const group of this.groups) {
      await this.evaluateGroup(group, timestamp);
      const error = this.groupStates.get(ruleGroupKey(group))?.lastError;
      if (error) {
        throw new Error(
          'Rule group ' +
            `${JSON.stringify(group.name)}` +
            ' failed at ' +
            `${timestamp}` +
            ': ' +
            `${error}`,
        );
      }
    }
  }

  async reload(
    groups: readonly RuleGroup[],
    queryEngine: PromQLQueryEngine,
    externalLabels: Readonly<Record<string, string>>,
  ): Promise<void> {
    const wasRunning = this.controller !== undefined;
    await this.stop();
    const previousGroupKeys = this.groups.map(ruleGroupKey);
    const positions = new Map<string, Map<number, number>>();
    const nextGroups = new Map(groups.map((group) => [ruleGroupKey(group),
      group]));
    for (const previous of this.groups) {
      const groupKey = ruleGroupKey(previous);
      const next = nextGroups.get(groupKey);
      if (!next) {continue;}
      const available = new Map<string, number[]>();
      for (const [index, rule] of next.rules.entries()) {
        const identity = ruleIdentity(rule);
        const indexes = available.get(identity) ?? [];
        indexes.push(index);
        available.set(identity, indexes);
      }
      const matched = new Map<number, number>();
      for (const [index, rule] of previous.rules.entries()) {
        const nextIndex = available.get(ruleIdentity(rule))?.shift();
        if (nextIndex !== undefined) {matched.set(index, nextIndex);}
      }
      positions.set(groupKey, matched);
    }
    const removed = [...this.alerts].filter(([, alert]) =>
      positions.get(alert.group)?.get(alert.ruleIndex) === undefined);
    const timestamp = removed.reduce(
      (latest, [, alert]) => Math.max(latest, alert.lastActiveAt + 1),
      Date.now(),
    );
    const staleAlertSamples = removed.flatMap(([, alert]) => [
      staleMetric(
        'ALERTS',
        { ...alert.labels, alertstate: alert.state },
        timestamp,
      ),
      staleMetric('ALERTS_FOR_STATE', alert.labels, timestamp),
    ]);
    const retainedRecordings = new Map<string, {
      labels: Map<string, readonly Label[]>; lastEvaluation: number;
    }>();
    const removedRecordings = [];
    for (const group of this.groups) {
      const groupKey = ruleGroupKey(group);
      for (const index of group.rules.keys()) {
        const recorded = this.recordingRuleSeries.get(ruleKey(groupKey, index));
        if (!recorded) {continue;}
        const nextIndex = positions.get(groupKey)?.get(index);
        if (nextIndex === undefined) {removedRecordings.push(recorded);}
        else {retainedRecordings.set(ruleKey(groupKey, nextIndex), recorded);}
      }
    }
    const staleRecordingSamples = removedRecordings.flatMap((recorded) => {
      const staleTimestamp = Math.max(timestamp, recorded.lastEvaluation + 1);
      return [...recorded.labels.values()].map((labels) =>
        createSample({
          labels,
          timestamp: staleTimestamp,
          value: Number.NaN,
          stale: true,
        }),
      );
    });
    try {
      const staleSamples = [...staleAlertSamples, ...staleRecordingSamples];
      if (staleSamples.length > 0) {
        await this.storage.append(staleSamples);
      }
    } catch (error) {
      if (wasRunning) {
        this.start();
      }
      throw error;
    }
    const retainedAlerts = [...this.alerts.values()].flatMap((alert) => {
      const index = positions.get(alert.group)?.get(alert.ruleIndex);
      if (index === undefined) {return [];}
      const key = alertKey(alert.group, index, alert.labels);
      return [{ ...alert, key, ruleIndex: index }];
    });
    this.alerts.clear();
    this.alertsByGroup.clear();
    for (const alert of retainedAlerts) {this.setAlert(alert);}
    this.recordingRuleSeries.clear();
    for (const [key, recorded] of retainedRecordings) {
      this.recordingRuleSeries.set(key, recorded);
    }

    this.queryEngine = queryEngine;
    this.externalLabels = externalLabels;
    this.configureGroups(groups);
    const groupKeys = new Set(groups.map((group) => ruleGroupKey(group)));
    for (const key of this.forStateRestorePending) {
      if (!groupKeys.has(key)) {
        this.forStateRestorePending.delete(key);
      }
    }
    if (wasRunning) {
      this.start();
    }
    try {
      await this.notifyAlertsChanged(timestamp, undefined, previousGroupKeys);
    } catch (error) {
      log(
        'warn',
        'Alert notification update failed: ' +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  protected abstract runGroup(
    group: RuleGroup,
    signal: AbortSignal,
  ): Promise<void>;
  protected abstract evaluateGroup(
    group: RuleGroup,
    timestamp: number,
  ): Promise<void>;
  protected abstract notifyAlertsChanged(
    timestamp: number,
    groupKey?: string,
    previousGroupKeys?: readonly string[],
  ): Promise<void>;
}
