import { compareLabelSets, normalizeLabels, type Label } from '../model/labels.js';
import type { RuleGroup } from './parser.js';
import {
  alertStatusState, type AlertStatus, type AlertTemplateMetrics,
  type MutableAlert, type RuleAlertIndex, type RuleAlertIndexEntry,
  type RuleGroupStatus, type RuleStatus,
} from './manager-types.js';
import { RuleManagerState } from './manager-state.js';
import { asRecord, mergeRecord, ruleGroupKey,
  ruleName } from './manager-utils.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareUtf8Strings } from '../util/utf8.js';
import { sortCooperatively } from '../util/sort.js';

export abstract class RuleManagerStatus extends RuleManagerState {
  private alertStatus(alert: MutableAlert): AlertStatus {
    const { name, state, labels, annotations } = alert;
    const { activeAt, firedAt, value } = alert;
    const base = this.externalUrl.replace(/\/+$/u, '');
    return {
      name, state, labels, annotations, activeAt, firedAt, value,
      evaluationIntervalMs: alert.evaluationIntervalMs,
      ...(base ? {
        generatorURL: `${base}/graph?g0.expr=${encodeURIComponent(
          alert.expression,
        )}&g0.tab=1`,
      } : {}),
    };
  }

  getAlerts(): readonly AlertStatus[] {
    return [...this.alerts.values()]
      .map((alert) => ({
        status: this.alertStatus(alert),
        sortLabels: normalizeLabels(asRecord(alert.labels)),
      }))
      .sort((left, right) => compareUtf8Strings(left.status.name, right.status.name)
        || compareLabelSets(left.sortLabels, right.sortLabels))
      .map(({ status }) => status);
  }

  async getAlertsAsync(signal?: AbortSignal): Promise<readonly AlertStatus[]> {
    const checkCancelled = (): void => {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Alert status query was cancelled', 'AbortError');
      }
    };
    const snapshot = [...this.alerts.values()];
    const alerts: Array<Readonly<{ status: AlertStatus; sortLabels: readonly Label[] }>> = [];
    for (let index = 0; index < snapshot.length; index += 1) {
      checkCancelled();
      const alert = snapshot[index]!;
      alerts.push({
        status: this.alertStatus(alert),
        sortLabels: normalizeLabels(asRecord(alert.labels)),
      });
      if ((index + 1) % 4_096 === 0) {
        await yieldToEventLoop();
        checkCancelled();
      }
    }
    await sortCooperatively(alerts, (left, right) => compareUtf8Strings(left.status.name, right.status.name)
      || compareLabelSets(left.sortLabels, right.sortLabels), checkCancelled);
    checkCancelled();
    return Object.freeze(alerts.map(({ status }) => status));
  }

  getTemplateMetrics(): AlertTemplateMetrics {
    return { expansions: this.templateExpansions, failures: this.templateExpansionFailures };
  }

  getGroups(): readonly RuleGroupStatus[] {
    const alertsByGroup = this.indexRuleAlerts();
    return this.groups.map((group) => this.groupStatus(group, alertsByGroup));
  }

  async getGroupsAsync(signal?: AbortSignal): Promise<readonly RuleGroupStatus[]> {
    const groups: RuleGroupStatus[] = [];
    for await (const group of this.iterateGroupsAsync(signal)) {groups.push(group);}
    return Object.freeze(groups);
  }

  async *iterateGroupsAsync(
    signal?: AbortSignal,
    options: Readonly<{ includeAlerts?: boolean }> = {},
  ): AsyncGenerator<RuleGroupStatus> {
    const includeAlerts = options.includeAlerts ?? true;
    const checkCancelled = (): void => {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Rule status query was cancelled', 'AbortError');
      }
    };
    const alertsByGroup: RuleAlertIndex = new Map();
    let processed = 0;
    for (const alert of this.alerts.values()) {
      const byRule = alertsByGroup.get(alert.group) ?? new Map<number,
        RuleAlertIndexEntry>();
      const ruleAlerts = byRule.get(alert.ruleIndex) ?? { alerts: [],
        hasFiring: false, hasPending: false };
      ruleAlerts.hasFiring ||= alert.state === 'firing';
      ruleAlerts.hasPending ||= alert.state === 'pending';
      if (includeAlerts) {
        ruleAlerts.alerts.push({
          labels: alert.labels,
          annotations: alert.annotations,
          state: alert.state,
          activeAt: alert.activeAt,
          value: alert.value,
        });
      }
      byRule.set(alert.ruleIndex, ruleAlerts);
      alertsByGroup.set(alert.group, byRule);
      processed += 1;
      if (processed % 4_096 === 0) {
        checkCancelled();
        await yieldToEventLoop();
        checkCancelled();
      }
    }

    for (const group of this.groups) {
      checkCancelled();
      const state = this.groupStates.get(ruleGroupKey(group))!;
      const rules: RuleStatus[] = [];
      for (const [ruleIndex, rule] of group.rules.entries()) {
        const name = ruleName(rule);
        const indexedAlerts = alertsByGroup.get(ruleGroupKey(group))
          ?.get(ruleIndex);
        const alerts = indexedAlerts?.alerts ?? [];
        const lastEvaluation = state.ruleLastEvaluation.get(ruleIndex);
        rules.push({
          name,
          type: rule.kind,
          health: state.ruleHealth.get(ruleIndex) ?? 'unknown',
          query: rule.expression,
          labels: mergeRecord(group.labels, rule.labels),
          lastEvaluation,
          evaluationDurationSeconds:
            state.ruleEvaluationDurationSeconds.get(ruleIndex) ?? 0,
          lastError: state.ruleLastError.get(ruleIndex),
          ...(rule.kind === 'alerting' ? {
            state: alertStatusState(lastEvaluation, indexedAlerts),
            annotations: rule.annotations,
            forMs: rule.forMs,
            keepFiringForMs: rule.keepFiringForMs,
            alerts,
          } : { alerts: [] }),
        });
        processed += 1;
        if (processed % 4_096 === 0) {
          checkCancelled();
          await yieldToEventLoop();
          checkCancelled();
        }
      }
      yield {
        name: group.name,
        file: group.file,
        intervalMs: group.intervalMs,
        queryOffsetMs: group.queryOffsetMs,
        limit: group.limit,
        lastEvaluation: state.lastEvaluation,
        evaluationDurationSeconds: state.evaluationDurationSeconds,
        lastError: state.lastError,
        rules,
      };
      processed += 1;
      if (processed % 4_096 === 0) {
        checkCancelled();
        await yieldToEventLoop();
        checkCancelled();
      }
    }
    checkCancelled();
  }

  private indexRuleAlerts(includeAlerts = true): RuleAlertIndex {
    const alertsByGroup: RuleAlertIndex = new Map();
    for (const alert of this.alerts.values()) {
      const byRule = alertsByGroup.get(alert.group) ?? new Map<number,
        RuleAlertIndexEntry>();
      const ruleAlerts = byRule.get(alert.ruleIndex) ?? { alerts: [],
        hasFiring: false, hasPending: false };
      ruleAlerts.hasFiring ||= alert.state === 'firing';
      ruleAlerts.hasPending ||= alert.state === 'pending';
      if (includeAlerts) {
        ruleAlerts.alerts.push({
          labels: alert.labels,
          annotations: alert.annotations,
          state: alert.state,
          activeAt: alert.activeAt,
          value: alert.value,
        });
      }
      byRule.set(alert.ruleIndex, ruleAlerts);
      alertsByGroup.set(alert.group, byRule);
    }
    return alertsByGroup;
  }

  private groupStatus(
    group: RuleGroup,
    alertsByGroup: ReadonlyMap<string, ReadonlyMap<number,
      RuleAlertIndexEntry>>,
  ): RuleGroupStatus {
    const state = this.groupStates.get(ruleGroupKey(group))!;
    const rules = group.rules.map((rule, ruleIndex): RuleStatus => {
      const name = ruleName(rule);
      const indexedAlerts = alertsByGroup.get(ruleGroupKey(group))
        ?.get(ruleIndex);
      const alerts = indexedAlerts?.alerts ?? [];
      const lastEvaluation = state.ruleLastEvaluation.get(ruleIndex);
      return {
        name,
        type: rule.kind,
        health: state.ruleHealth.get(ruleIndex) ?? 'unknown',
        query: rule.expression,
        labels: mergeRecord(group.labels, rule.labels),
        lastEvaluation,
        evaluationDurationSeconds:
          state.ruleEvaluationDurationSeconds.get(ruleIndex) ?? 0,
        lastError: state.ruleLastError.get(ruleIndex),
        ...(rule.kind === 'alerting' ? {
          state: alertStatusState(lastEvaluation, indexedAlerts),
          annotations: rule.annotations,
          forMs: rule.forMs,
          keepFiringForMs: rule.keepFiringForMs,
          alerts,
        } : { alerts: [] }),
      };
    });
    return {
      name: group.name,
      file: group.file,
      intervalMs: group.intervalMs,
      queryOffsetMs: group.queryOffsetMs,
      limit: group.limit,
      lastEvaluation: state.lastEvaluation,
      evaluationDurationSeconds: state.evaluationDurationSeconds,
      lastError: state.lastError,
      rules,
    };
  }

  protected notifyAlertsChanged(
    timestamp: number,
    groupKey?: string,
    previousGroupKeys: readonly string[] = [],
  ): Promise<void> {
    if (!this.onAlertsChanged) {return Promise.resolve();}
    const operation = this.alertNotificationQueue.then(async () => {
      if (this.notifyByGroup) {
        const keys = groupKey === undefined
          ? new Set([...previousGroupKeys, ...this.groups.map(ruleGroupKey)])
          : [groupKey];
        for (const key of keys) {
          const alerts = [...this.groupAlerts(key).values()]
            .map((alert) => this.alertStatus(alert));
          await this.onAlertsChanged?.(alerts, timestamp, key);
        }
        return;
      }
      const alerts = await this.getAlertsAsync();
      await this.onAlertsChanged?.(alerts, timestamp);
    });
    this.alertNotificationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
