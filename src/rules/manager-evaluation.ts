import { performance } from 'node:perf_hooks';
import { labelsFingerprint, normalizeLabels } from '../model/labels.js';
import {
  createSample,
  isNativeHistogramSample,
  type FloatSample,
  type Sample,
  type TimeSeries,
} from '../model/sample.js';
import type { MetricMetadata } from '../model/metadata.js';
import type { PromQLVector } from '../promql/ast.js';
import type { Queryable } from '../storage/interfaces.js';
import type { AlertingRule, Rule, RuleGroup } from './parser.js';
import { expandAlertTemplate, type AlertTemplateData } from './templates.js';
import { log } from '../util/logger.js';
import { RuleManagerStatus } from './manager-status.js';
import type {
  MutableAlert,
  MutableGroupStatus,
  RuleEvaluationOutcome,
} from './manager-types.js';
import {
  alertSeries,
  asRecord,
  asVector,
  makeRecordingSamples,
  mergeRecord,
  recordingRuleKey,
  ruleGroupKey,
  ruleName,
  staleMetric,
} from './manager-utils.js';

export class RuleManager extends RuleManagerStatus {
  protected async runGroup(
    group: RuleGroup,
    signal: AbortSignal,
  ): Promise<void> {
    let nextEvaluation = Date.now();
    while (!signal.aborted) {
      await this.evaluateGroup(group, nextEvaluation);
      nextEvaluation += group.intervalMs;
      while (nextEvaluation <= Date.now()) {
        nextEvaluation += group.intervalMs;
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          return resolve();
        }
        const timer = setTimeout(
          done,
          Math.max(0, nextEvaluation - Date.now()),
        );
        function done(): void {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        }
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  protected async evaluateGroup(
    group: RuleGroup,
    timestamp: number,
  ): Promise<void> {
    const startedAt = performance.now();
    const groupKey = ruleGroupKey(group);
    const state = this.groupStates.get(groupKey)!;
    state.lastEvaluation = timestamp;
    state.lastError = undefined;
    const seenAlerts = new Set<string>();
    const alertSamples: Sample[] = [];
    try {
      const batches = this.enableConcurrentRuleEval
        ? this.ruleEvaluationBatches.get(groupKey)!
        : group.rules.map((_rule, index) => [index]);
      for (const batch of batches) {
        await this.evaluateRuleBatch(
          group,
          batch,
          timestamp,
          state,
          seenAlerts,
          alertSamples,
        );
      }
      this.resolveMissingAlerts(group, timestamp, seenAlerts, alertSamples);
      await this.storage.append(alertSamples);
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error);
    } finally {
      if (this.forStateRestorePending.delete(groupKey)) {
        this.restoreForState(group, timestamp);
      }
      state.evaluationDurationSeconds = (performance.now() - startedAt) / 1_000;
      try {
        await this.notifyAlertsChanged(timestamp);
      } catch (error) {
        log(
          'warn',
          'Alert notification update failed: ' +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private recordRuleFailure(
    rule: Rule,
    group: RuleGroup,
    state: MutableGroupStatus,
    timestamp: number,
    seenAlerts: Set<string>,
    error: unknown,
    evaluationDurationMs: number,
  ): void {
    const name = ruleName(rule);
    const message = error instanceof Error ? error.message : String(error);
    state.ruleHealth.set(name, 'err');
    state.ruleLastEvaluation.set(name, timestamp);
    state.ruleEvaluationDurationSeconds.set(
      name,
      Math.max(0, evaluationDurationMs) / 1_000,
    );
    state.ruleLastError.set(name, message);
    if (state.lastError === undefined) {
      state.lastError = message;
    }
    if (rule.kind !== 'alerting') {
      return;
    }
    const groupKey = ruleGroupKey(group);
    for (const [key, alert] of this.alerts) {
      if (alert.group === groupKey && alert.name === rule.alert) {
        seenAlerts.add(key);
      }
    }
  }

  private recordRuleSuccess(
    rule: Rule,
    state: MutableGroupStatus,
    timestamp: number,
    durationMs: number,
  ): void {
    const name = ruleName(rule);
    state.ruleHealth.set(name, 'ok');
    state.ruleLastEvaluation.set(name, timestamp);
    state.ruleEvaluationDurationSeconds.set(
      name,
      Math.max(0, durationMs) / 1_000,
    );
    state.ruleLastError.delete(name);
  }

  private async evaluateRuleBatch(
    group: RuleGroup,
    batch: readonly number[],
    timestamp: number,
    state: MutableGroupStatus,
    seenAlerts: Set<string>,
    alertSamples: Sample[],
  ): Promise<void> {
    const rules = batch.map((index) => group.rules[index]!);
    const evaluations: (RuleEvaluationOutcome | undefined)[] =
      await Promise.all(
        rules.map(async (rule): Promise<RuleEvaluationOutcome> => {
          const startedAt = performance.now();
          try {
            const result = await this.evaluateRuleExpression(
              rule,
              group,
              timestamp,
            );
            return {
              status: 'fulfilled',
              ...result,
              startedAt,
              completedAt: performance.now(),
            };
          } catch (reason) {
            return {
              status: 'rejected',
              reason,
              startedAt,
              completedAt: performance.now(),
            };
          }
        }),
      );
    try {
      await this.processRuleBatch(
        rules,
        evaluations,
        group,
        timestamp,
        state,
        seenAlerts,
        alertSamples,
      );
    } finally {
      for (const evaluation of evaluations) {
        if (evaluation?.status === 'fulfilled') {
          evaluation.releaseResultLease();
        }
      }
    }
  }

  private async processRuleBatch(
    rules: readonly Rule[],
    evaluations: (RuleEvaluationOutcome | undefined)[],
    group: RuleGroup,
    timestamp: number,
    state: MutableGroupStatus,
    seenAlerts: Set<string>,
    alertSamples: Sample[],
  ): Promise<void> {
    for (let index = 0; index < rules.length; index += 1) {
      await this.handleRuleOutcome(
        rules[index]!,
        evaluations,
        index,
        group,
        timestamp,
        state,
        seenAlerts,
        alertSamples,
      );
    }
  }

  private async handleRuleOutcome(
    rule: Rule,
    evaluations: (RuleEvaluationOutcome | undefined)[],
    index: number,
    group: RuleGroup,
    timestamp: number,
    state: MutableGroupStatus,
    seenAlerts: Set<string>,
    alertSamples: Sample[],
  ): Promise<void> {
    const evaluation = evaluations[index];
    if (!evaluation) {
      return;
    }
    const expressionDurationMs = evaluation.completedAt - evaluation.startedAt;
    if (evaluation.status === 'rejected') {
      this.recordRuleFailure(
        rule,
        group,
        state,
        timestamp,
        seenAlerts,
        evaluation.reason,
        expressionDurationMs,
      );
      evaluations[index] = undefined;
      return;
    }
    const processingStartedAt = performance.now();
    try {
      await this.processRuleResult(
        rule,
        group,
        evaluation.value,
        timestamp,
        seenAlerts,
        alertSamples,
      );
      this.recordRuleSuccess(
        rule,
        state,
        timestamp,
        expressionDurationMs + performance.now() - processingStartedAt,
      );
    } catch (error) {
      this.recordRuleFailure(
        rule,
        group,
        state,
        timestamp,
        seenAlerts,
        error,
        expressionDurationMs + performance.now() - processingStartedAt,
      );
    } finally {
      evaluation.releaseResultLease();
      evaluations[index] = undefined;
    }
  }

  private async processRuleResult(
    rule: Rule,
    group: RuleGroup,
    result: PromQLVector,
    timestamp: number,
    seenAlerts: Set<string>,
    alertSamples: Sample[],
  ): Promise<void> {
    if (rule.kind === 'recording') {
      await this.appendRecordingResult(rule, group, result, timestamp);
      return;
    }
    await this.appendAlertResult(
      rule,
      group,
      result,
      timestamp,
      seenAlerts,
      alertSamples,
    );
  }

  private async appendRecordingResult(
    rule: Extract<Rule, { kind: 'recording' }>,
    group: RuleGroup,
    result: PromQLVector,
    timestamp: number,
  ): Promise<void> {
    const recording = makeRecordingSamples(
      rule,
      group,
      result,
      timestamp,
      this.enableTypeAndUnitLabels,
      this.autoRecordingMetadata,
    );
    const key = recordingRuleKey(ruleGroupKey(group), rule);
    const previous = this.recordingRuleSeries.get(key);
    const currentLabels = new Map(
      recording.samples.map((sample) => [
        labelsFingerprint(sample.labels),
        sample.labels,
      ]),
    );
    const staleSamples = previous
      ? [...previous.labels]
          .filter(([fingerprint]) => !currentLabels.has(fingerprint))
          .map(([, labels]) =>
            createSample({ labels, timestamp, value: Number.NaN, stale: true }),
          )
      : [];
    const samples = [...recording.samples, ...staleSamples];
    await this.appendRecordingSamples(samples, recording.metadata);
    this.recordingRuleSeries.set(key, {
      labels: currentLabels,
      lastEvaluation: timestamp,
    });
  }

  private async appendRecordingSamples(
    samples: Sample[],
    metadata: readonly MetricMetadata[],
  ): Promise<void> {
    if (metadata.length === 0) {
      await this.storage.append(samples);
      return;
    }
    if (this.storage.appendWithData) {
      await this.storage.appendWithData(samples, [], metadata, 'rule');
      return;
    }
    if (this.storage.appendWithMetadata) {
      await this.storage.appendWithMetadata(samples, metadata, 'rule');
      return;
    }
    await this.storage.append(samples);
  }

  private async appendAlertResult(
    rule: AlertingRule,
    group: RuleGroup,
    result: PromQLVector,
    timestamp: number,
    seenAlerts: Set<string>,
    alertSamples: Sample[],
  ): Promise<void> {
    const groupKey = ruleGroupKey(group);
    const previousAlerts =
      group.limit > 0
        ? [...this.alerts.values()].filter(
            (alert) => alert.group === groupKey && alert.name === rule.alert,
          )
        : [];
    const ruleSeen = new Set<string>();
    const ruleAlertSamples: Sample[] = [];
    await this.collectAlerts(
      rule,
      group,
      result,
      timestamp,
      ruleSeen,
      ruleAlertSamples,
    );
    // Like Prometheus, the limit applies to each alerting rule on its own. A rule over
    // the limit drops all of its alerts and reports an error.
    if (group.limit > 0 && ruleSeen.size > group.limit) {
      for (const [key, alert] of this.alerts) {
        if (alert.group === groupKey && alert.name === rule.alert) {
          this.alerts.delete(key);
        }
      }
      await this.writeAlertSamples(
        previousAlerts.flatMap((alert) => [
          staleMetric(
            'ALERTS',
            { ...alert.labels, alertstate: alert.state },
            timestamp,
          ),
          staleMetric('ALERTS_FOR_STATE', alert.labels, timestamp),
        ]),
        alertSamples,
      );
      throw new RangeError(
        'Alerting rule ' +
          `${rule.alert}` +
          ' exceeded limit of ' +
          `${group.limit}` +
          ' with ' +
          `${ruleSeen.size}` +
          ' alerts',
      );
    }
    for (const key of ruleSeen) {
      seenAlerts.add(key);
    }
    await this.writeAlertSamples(ruleAlertSamples, alertSamples);
  }

  private async writeAlertSamples(
    samples: Sample[],
    groupAlertSamples: Sample[],
  ): Promise<void> {
    if (!this.enableConcurrentRuleEval) {
      for (const sample of samples) {groupAlertSamples.push(sample);}
      return;
    }
    if (samples.length > 0) {
      await this.storage.append(samples);
    }
  }

  // Mirrors Prometheus RestoreForState: after a restart, pending alerts take their
  // activeAt from the last stored ALERTS_FOR_STATE sample, so `for` timers resume
  // instead of starting over. Never throws; a failed read leaves the alerts as they are.
  private restoreForState(group: RuleGroup, timestamp: number): void {
    const storage = this.storage as Partial<Pick<Queryable, 'selectRawRange'>>;
    if (typeof storage.selectRawRange !== 'function') {
      return;
    }
    const groupKey = ruleGroupKey(group);
    // Only read what was stored before this process wrote its first evaluation.
    const range = {
      start: timestamp - this.forOutageToleranceMs,
      end: timestamp - 1,
    };
    for (const rule of group.rules) {
      // Alerts that hold for less than the grace period simply wait their full `for` again.
      if (rule.kind !== 'alerting' || rule.forMs < this.forGracePeriodMs) {
        continue;
      }
      let stored: readonly TimeSeries[];
      try {
        stored = storage.selectRawRange(
          [
            { name: '__name__', operator: '=', value: 'ALERTS_FOR_STATE' },
            { name: 'alertname', operator: '=', value: rule.alert },
          ],
          range,
        );
      } catch (error) {
        log(
          'warn',
          'Restoring for state of alert ' +
            `${rule.alert}` +
            ' failed: ' +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (stored.length === 0) {
        continue;
      }
      const lastByLabels = new Map<string, Sample>();
      for (const series of stored) {
        const last = series.samples.at(-1);
        if (last === undefined) {
          continue;
        }
        lastByLabels.set(
          labelsFingerprint(
            normalizeLabels(
              series.labels.filter(({ name }) => name !== '__name__'),
            ),
          ),
          last,
        );
      }
      for (const [key, alert] of this.alerts) {
        if (
          alert.group !== groupKey ||
          alert.name !== rule.alert ||
          alert.state !== 'pending'
        ) {
          continue;
        }
        const last = lastByLabels.get(
          labelsFingerprint(normalizeLabels(asRecord(alert.labels))),
        );
        // A stale marker means the alert had resolved before the restart.
        if (
          last === undefined ||
          isNativeHistogramSample(last) ||
          last.stale ||
          !Number.isFinite(last.value)
        ) {
          continue;
        }
        const downAt = last.timestamp;
        let activeAt = Math.round(last.value * 1_000);
        const remainingPendingMs = rule.forMs - (downAt - activeAt);
        if (remainingPendingMs > 0) {
          activeAt =
            remainingPendingMs < this.forGracePeriodMs
              ? timestamp + this.forGracePeriodMs - rule.forMs
              : activeAt + (timestamp - downAt);
        }
        this.alerts.set(key, { ...alert, activeAt });
      }
    }
  }

  private async evaluateRuleExpression(
    rule: Rule,
    group: RuleGroup,
    timestamp: number,
  ): Promise<
    Readonly<{ value: PromQLVector; releaseResultLease: () => void }>
  > {
    const release = this.ruleEvaluationLimiter
      ? await this.ruleEvaluationLimiter.acquire()
      : undefined;
    let releaseResultLease: (() => void) | undefined;
    try {
      const value = await this.queryEngine.evaluateAsync(
        rule.expression,
        timestamp - group.queryOffsetMs,
        {
          queryLogContext: {
            ruleGroup: { file: group.file, name: group.name },
          },
          onInstantResultLease: (lease) => {
            releaseResultLease = lease;
          },
        },
      );
      const result = asVector(
        value,
        ruleName(rule),
        timestamp - group.queryOffsetMs,
      );
      const resultLease = releaseResultLease ?? (() => undefined);
      releaseResultLease = undefined;
      return Object.freeze({ value: result, releaseResultLease: resultLease });
    } catch (error) {
      releaseResultLease?.();
      throw error;
    } finally {
      release?.();
    }
  }

  private async renderAlertField(
    source: string,
    data: AlertTemplateData,
    timestamp: number,
    ruleName: string,
    fieldName: string,
  ): Promise<string> {
    this.templateExpansions += 1;
    try {
      return await expandAlertTemplate(
        source,
        data,
        timestamp,
        this.queryEngine,
      );
    } catch (error) {
      this.templateExpansionFailures += 1;
      const message = error instanceof Error ? error.message : String(error);
      log(
        'warn',
        'Alert template expansion failed for ' +
          `${ruleName}` +
          '.' +
          `${fieldName}` +
          ': ' +
          `${message}`,
      );
      return '<error expanding template: ' + message + '>';
    }
  }

  private async makeAlert(
    rule: AlertingRule,
    group: RuleGroup,
    sample: FloatSample,
    timestamp: number,
  ): Promise<
    Omit<
      MutableAlert,
      | 'key'
      | 'group'
      | 'state'
      | 'activeAt'
      | 'lastActiveAt'
      | 'keepFiringSince'
    >
  > {
    const sampleLabelEntries = sample.labels.map(
      ({ name, value }) => [name, value] as const,
    );
    const sourceLabels = Object.fromEntries(
      sampleLabelEntries.filter(([name]) => name !== '__name__'),
    );
    const labelContext = mergeRecord(sourceLabels, group.labels);
    const templateData: AlertTemplateData = {
      Labels: mergeRecord(Object.fromEntries(sampleLabelEntries), group.labels),
      ExternalLabels: this.externalLabels,
      ExternalURL: this.externalUrl,
      Value: sample.value,
    };
    const renderedRuleLabels: Record<string, string> = {};
    for (const [name, value] of Object.entries(rule.labels)) {
      renderedRuleLabels[name] = await this.renderAlertField(
        value,
        templateData,
        timestamp,
        rule.alert,
        'label ' + name,
      );
    }
    const labels = mergeRecord(
      labelContext,
      { alertname: rule.alert },
      renderedRuleLabels,
    );
    const annotations: Record<string, string> = {};
    for (const [name, value] of Object.entries(rule.annotations)) {
      annotations[name] = await this.renderAlertField(
        value,
        templateData,
        timestamp,
        rule.alert,
        'annotation ' + name,
      );
    }
    return {
      name: rule.alert,
      labels,
      annotations,
      value: sample.value,
      firedAt: undefined,
      keepFiringForMs: rule.keepFiringForMs,
      expression: rule.expression,
      evaluationIntervalMs: group.intervalMs,
    };
  }

  private async collectAlerts(
    rule: AlertingRule,
    group: RuleGroup,
    vector: PromQLVector,
    timestamp: number,
    seen: Set<string>,
    output: Sample[],
  ): Promise<void> {
    const groupKey = ruleGroupKey(group);
    for (const sample of vector.samples) {
      if (isNativeHistogramSample(sample)) {
        continue;
      }
      const alert = await this.makeAlert(rule, group, sample, timestamp);
      const labels = normalizeLabels(asRecord(alert.labels));
      const key =
        `${groupKey}` +
        '\u0000' +
        `${rule.alert}` +
        '\u0000' +
        `${labelsFingerprint(labels)}`;
      seen.add(key);
      const previous = this.alerts.get(key);
      let nextState: 'pending' | 'firing';
      if (previous === undefined) {
        nextState = rule.forMs === 0 ? 'firing' : 'pending';
      } else if (
        previous.state === 'pending' &&
        timestamp - previous.activeAt >= rule.forMs
      ) {
        nextState = 'firing';
      } else {
        nextState = previous.state;
      }
      if (previous && previous.state !== nextState) {
        output.push(
          staleMetric(
            'ALERTS',
            { ...previous.labels, alertstate: previous.state },
            timestamp,
          ),
        );
      }
      const current: MutableAlert = {
        ...alert,
        key,
        group: groupKey,
        state: nextState,
        activeAt: previous?.activeAt ?? timestamp,
        firedAt:
          previous?.firedAt ?? (nextState === 'firing' ? timestamp : undefined),
        lastActiveAt: timestamp,
        keepFiringSince: undefined,
      };
      this.alerts.set(key, current);
      output.push(...alertSeries(current, timestamp));
    }
  }

  private resolveMissingAlerts(
    group: RuleGroup,
    timestamp: number,
    seen: ReadonlySet<string>,
    output: Sample[],
  ): void {
    const groupKey = ruleGroupKey(group);
    for (const [key, alert] of this.alerts) {
      if (alert.group !== groupKey || seen.has(key)) {
        continue;
      }
      if (alert.state === 'firing' && alert.keepFiringForMs > 0) {
        const keepFiringSince = alert.keepFiringSince ?? timestamp;
        if (timestamp - keepFiringSince < alert.keepFiringForMs) {
          const updated = { ...alert, keepFiringSince };
          this.alerts.set(key, updated);
          output.push(...alertSeries(updated, timestamp));
          continue;
        }
      }
      output.push(
        staleMetric(
          'ALERTS',
          { ...alert.labels, alertstate: alert.state },
          timestamp,
        ),
      );
      output.push(staleMetric('ALERTS_FOR_STATE', alert.labels, timestamp));
      this.alerts.delete(key);
    }
  }
}
