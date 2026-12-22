import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { createTargets, type AlertmanagerTarget } from './targets.js';
import { getLabel, labelsFingerprint, labelsToObject, normalizeLabels, type Label } from '../model/labels.js';
import type { AlertmanagerConfig } from '../config/index.js';
import { AlertmanagerDiscoveryManager } from './discovery.js';
import { applyRelabelConfigs } from '../relabeling/index.js';
import type { RelabelConfig } from '../relabeling/index.js';
import type { AlertStatus } from '../rules/manager.js';
import type { DiscoveredGroup } from '../scrape/targets.js';
import { HttpClient, readHttpResponseText } from '../util/http-client.js';
import { log } from '../util/logger.js';
import { AlertGroups } from './alert-groups.js';

export type AlertmanagerStatus = Readonly<{
  url: string;
}>;

export type NotifierMetrics = Readonly<{
  alertmanagers: number;
  sent: number;
  errors: number;
  activeAlerts: number;
  resolvedAlerts: number;
}>;



type RequestSettings = Readonly<{ client: HttpClient; httpConfigKey: string }>;

type AlertPayload = Readonly<{
  labels: Readonly<Record<string, string>>;
  annotations: Readonly<Record<string, string>>;
  startsAt: string;
  generatorURL?: string;
}>;

type ActiveAlert = AlertPayload & Readonly<{ validityMs: number }>;

type ResolvedAlert = Readonly<{
  payload: AlertPayload & { endsAt: string };
  expiresAt: number;
}>;

type SentAlert = Readonly<{ version: string; sentAt: number }>;
type AlertDelivery = Readonly<{
  key: string;
  version: string;
  payload: AlertPayload & Readonly<{ endsAt: string }>;
}>;

function needsDelivery(
  previous: SentAlert | undefined,
  version: string,
  now: number,
  interval: number,
): boolean {
  return !previous || previous.version !== version
    || now - previous.sentAt >= interval;
}

const defaultResendIntervalMs = 60_000;
const resolvedRetentionMs = 15 * 60_000;
const alertsPerRequest = 256;
const shutdownDeliveryTimeoutMs = 5_000;

function resolvedPayload(
  alert: ActiveAlert, timestamp: number,
): ResolvedAlert['payload'] {
  const { validityMs: _validityMs, ...payload } = alert;
  return { ...payload, endsAt: new Date(timestamp).toISOString() };
}








async function collectAlertDeliveries(
  active: ReadonlyMap<string, ActiveAlert>,
  resolved: Map<string, ResolvedAlert>,
  now: number,
  signal: AbortSignal,
): Promise<AlertDelivery[] | undefined> {
  const deliveries: AlertDelivery[] = [];
  const expired: string[] = [];
  let processed = 0;
  for (const [key, alert] of active) {
    const { validityMs, ...payload } = alert;
    deliveries.push({
      key,
      version: `firing:${payload.startsAt}`,
      payload: { ...payload, endsAt: new Date(now + validityMs).toISOString() },
    });
    if (++processed % 1_024 === 0) {
      await yieldToEventLoop();
      if (signal.aborted) {return undefined;}
    }
  }
  for (const [key, alert] of resolved) {
    if (alert.expiresAt > now) {
      deliveries.push({
        key,
        version: `resolved:${alert.payload.startsAt}:${alert.payload.endsAt}`,
        payload: alert.payload,
      });
    } else {
      expired.push(key);
    }
    if (++processed % 1_024 === 0) {
      await yieldToEventLoop();
      if (signal.aborted) {return undefined;}
    }
  }
  if (signal.aborted) {return undefined;}
  for (const key of expired) {resolved.delete(key);}
  return deliveries;
}

async function encodeAlertDeliveries(
  deliveries: readonly AlertDelivery[],
  indexes: readonly number[],
  isCurrent: () => boolean,
  relabelConfigs: readonly RelabelConfig[] = [],
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let pending = '[';
  let pendingBytes = 1;
  let bodyBytes = 0;
  const flush = (): void => {
    if (pendingBytes === 0) {return;}
    const chunk = Buffer.from(pending, 'utf8');
    chunks.push(chunk);
    bodyBytes += chunk.byteLength;
    pending = '';
    pendingBytes = 0;
  };
  let encodedCount = 0;
  for (let index = 0; index < indexes.length; index += 1) {
    const delivery = deliveries[indexes[index]!]!;
    let payload: typeof delivery.payload | undefined = delivery.payload;
    if (relabelConfigs.length) {
      const labels = normalizeLabels(Object.entries(payload.labels)
        .map(([name, value]) => ({ name, value })));
      const relabeled = applyRelabelConfigs(labels, relabelConfigs);
      payload = relabeled
        ? { ...payload, labels: labelsToObject(relabeled) } : undefined;
    }
    if (payload) {
      const encoded = (encodedCount++ === 0 ? '' : ',')
        + JSON.stringify(payload);
      pending += encoded;
      pendingBytes += Buffer.byteLength(encoded, 'utf8');
    }
    if (pendingBytes >= 65_536) {flush();}
    if ((index + 1) % 1_024 === 0) {
      await yieldToEventLoop();
      if (!isCurrent()) {return undefined;}
    }
  }
  pending += ']';
  pendingBytes += 1;
  flush();
  if (!isCurrent()) {return undefined;}
  return Buffer.concat(chunks, bodyBytes);
}

async function sendRequest(
  endpoint: AlertmanagerTarget,
  settings: RequestSettings,
  body: Buffer,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {throw signal.reason ?? new Error('Alertmanager delivery stopped');}
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(endpoint.timeoutMs)]);
  const response = await settings.client.request(endpoint.url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body,
    signal: requestSignal,
  });
  const detail = await readHttpResponseText(response, 1_024);
  if (!response.ok) {
    throw new Error(`Alertmanager returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
}

function alertLabels(
  alert: AlertStatus,
  externalLabels: Readonly<Record<string, string>>,
  relabelConfigs: readonly RelabelConfig[],
): readonly Label[] | undefined {
  const labels = new Map(Object.entries(alert.labels));
  for (const [name, value] of Object.entries(externalLabels)) {
    if (!labels.has(name) || labels.get(name) === '') {labels.set(name, value);}
  }
  const relabeled = applyRelabelConfigs(
    normalizeLabels([...labels].map(([name, value]) => ({ name, value }))),
    relabelConfigs,
  );
  if (!relabeled || getLabel(relabeled, 'alertname') === undefined) {return undefined;}
  return relabeled;
}

export class AlertmanagerNotifier {
  targets: readonly AlertmanagerStatus[] = [];
  private endpoints: readonly AlertmanagerTarget[] = [];
  private readonly requestSettings = new Map<string, RequestSettings>();
  private active = new Map<string, ActiveAlert>();
  private resolved = new Map<string, ResolvedAlert>();
  private readonly alertGroups = new AlertGroups<ActiveAlert>();
  private groupUpdates = false;
  private lastResolvedCleanup = 0;
  private readonly sentByEndpoint = new Map<string, Map<string, SentAlert>>();
  private controller: AbortController | undefined;
  private resendTimer: NodeJS.Timeout | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private readonly sending = new Map<string, Promise<void>>();
  private sentRequests = 0;
  private failedRequests = 0;
  private prepared = false;
  private running = false;
  private updateQueue: Promise<void> = Promise.resolve();
  private updateGeneration = 0;
  private readonly sendRequested = new Set<string>();
  private readonly lastErrors = new Map<string, string>();
  private readonly discoveryManager: AlertmanagerDiscoveryManager;
  private discoveredGroups: readonly (readonly DiscoveredGroup[])[] = Object.freeze([]);
  private readonly baseDirectory: string;
  private configs: readonly AlertmanagerConfig[];
  private externalLabels: Readonly<Record<string, string>>;
  private alertRelabelConfigs: readonly RelabelConfig[];
  private evaluationIntervalMs: number;

  constructor(
    configs: readonly AlertmanagerConfig[],
    externalLabels: Readonly<Record<string, string>> = {},
    alertRelabelConfigs: readonly RelabelConfig[] = [],
    evaluationIntervalMs = 60_000,
    baseDirectory = process.cwd(),
    private readonly resendIntervalMs = defaultResendIntervalMs,
  ) {
    if (!Number.isSafeInteger(resendIntervalMs) || resendIntervalMs <= 0) {
      throw new RangeError(
        'Alert resend delay must be a positive safe duration',
      );
    }
    this.configs = configs;
    this.externalLabels = externalLabels;
    this.alertRelabelConfigs = alertRelabelConfigs;
    this.evaluationIntervalMs = evaluationIntervalMs;
    this.baseDirectory = baseDirectory;
    this.discoveredGroups = Object.freeze(configs.map(() => Object.freeze([])));
    this.discoveryManager = new AlertmanagerDiscoveryManager(
      configs,
      baseDirectory,
      (groups) => this.updateDiscoveredGroups(groups),
    );
    this.setConfigs(configs);
  }

  async prepare(): Promise<void> {
    if (this.prepared) {return;}
    try {
      await this.discoveryManager.validate();
      await Promise.all(this.configs.map(async (config) => {
        const client = new HttpClient(config.httpConfig, this.baseDirectory);
        try {
          await client.validate();
        } finally {
          await client.close();
        }
      }));
      await this.syncEndpoints(this.endpoints);
    } catch (error) {
      await Promise.allSettled([...this.requestSettings.values()].map(({ client }) => client.close()));
      this.requestSettings.clear();
      throw error;
    }
    this.prepared = true;
  }

  async start(): Promise<void> {
    if (this.running) {return;}
    this.running = true;
    try {
      await this.prepare();
      await this.discoveryManager.start();
      this.startDelivery();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.stopDelivery(true);
    await this.discoveryManager.stop();
    await Promise.allSettled([...this.requestSettings.values()].map(({ client }) => client.close()));
    this.requestSettings.clear();
    this.prepared = false;
  }

  async reload(
    configs: readonly AlertmanagerConfig[],
    externalLabels: Readonly<Record<string, string>>,
    alertRelabelConfigs: readonly RelabelConfig[],
    evaluationIntervalMs: number,
  ): Promise<void> {
    const previous = {
      configs: this.configs,
      externalLabels: this.externalLabels,
      alertRelabelConfigs: this.alertRelabelConfigs,
      evaluationIntervalMs: this.evaluationIntervalMs,
    };
    const wasRunning = this.running;
    if (wasRunning || this.prepared) {await this.stop();}
    this.configs = configs;
    this.externalLabels = externalLabels;
    this.alertRelabelConfigs = alertRelabelConfigs;
    this.evaluationIntervalMs = evaluationIntervalMs;
    this.setConfigs(configs);
    try {
      await this.discoveryManager.reload(configs);
      if (wasRunning) {await this.start();}
    } catch (error) {
      await this.stop();
      this.configs = previous.configs;
      this.externalLabels = previous.externalLabels;
      this.alertRelabelConfigs = previous.alertRelabelConfigs;
      this.evaluationIntervalMs = previous.evaluationIntervalMs;
      this.setConfigs(previous.configs);
      await this.discoveryManager.reload(previous.configs);
      if (wasRunning) {await this.start();}
      throw error;
    }
  }

  update(alerts: readonly AlertStatus[], timestamp: number): void {
    this.updateGeneration += 1;
    const next = new Map<string, ActiveAlert>();
    for (const alert of alerts) {
      this.addActiveAlert(next, alert);
    }
    this.applyAlertUpdate(next, timestamp);
  }

  updateAsync(alerts: readonly AlertStatus[], timestamp: number): Promise<void> {
    const generation = ++this.updateGeneration;
    const operation = this.updateQueue.then(async () => {
      if (generation !== this.updateGeneration) {return;}
      const next = new Map<string, ActiveAlert>();
      for (let index = 0; index < alerts.length; index += 1) {
        this.addActiveAlert(next, alerts[index]!);
        if ((index + 1) % 4_096 === 0) {
          await yieldToEventLoop();
          if (generation !== this.updateGeneration) {return;}
        }
      }
      if (generation !== this.updateGeneration) {return;}
      await this.applyAlertUpdateAsync(next, timestamp, generation);
    });
    this.updateQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  updateGroupAsync(
    groupKey: string, alerts: readonly AlertStatus[], timestamp: number,
  ): Promise<void> {
    const generation = this.updateGeneration;
    const operation = this.updateQueue.then(async () => {
      if (generation !== this.updateGeneration) {return;}
      const next = new Map<string, ActiveAlert>();
      for (let index = 0; index < alerts.length; index += 1) {
        this.addActiveAlert(next, alerts[index]!);
        if ((index + 1) % 4_096 === 0) {
          await yieldToEventLoop();
          if (generation !== this.updateGeneration) {return;}
        }
      }
      this.applyAlertGroupUpdate(groupKey, next, timestamp);
    });
    this.updateQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private addActiveAlert(
    next: Map<string, ActiveAlert>, alert: AlertStatus,
  ): void {
    if (alert.state !== 'firing') {return;}
    const labels = alertLabels(alert, this.externalLabels, this.alertRelabelConfigs);
    if (!labels) {return;}
    const key = labelsFingerprint(labels);
    next.set(key, {
      labels: labelsToObject(labels),
      annotations: alert.annotations,
      startsAt: new Date(alert.firedAt ?? alert.activeAt).toISOString(),
      ...(alert.generatorURL === undefined
        ? {} : { generatorURL: alert.generatorURL }),
      validityMs: 4 * Math.max(
        alert.evaluationIntervalMs ?? this.evaluationIntervalMs,
        this.resendIntervalMs,
      ),
    });
  }

  private applyAlertUpdate(
    next: ReadonlyMap<string, ActiveAlert>, timestamp: number,
  ): void {
    const expiresAt = Date.now() + resolvedRetentionMs;
    const resolved = new Map(this.resolved);
    for (const [key, payload] of this.active) {
      if (next.has(key)) {continue;}
      resolved.set(key, {
        payload: resolvedPayload(payload, timestamp), expiresAt,
      });
    }
    for (const key of next.keys()) {resolved.delete(key);}
    for (const [key, alert] of resolved) {
      if (alert.expiresAt <= Date.now()) {resolved.delete(key);}
    }
    this.active = new Map(next);
    this.resolved = resolved;
    this.alertGroups.clear();
    this.groupUpdates = false;

    this.scheduleAlertDelivery();
  }

  private applyAlertGroupUpdate(
    groupKey: string, next: ReadonlyMap<string, ActiveAlert>, timestamp: number,
  ): void {
    if (!this.groupUpdates) {
      if (this.active.size) {this.applyAlertUpdate(new Map(), timestamp);}
      else {
        this.active = new Map(this.active);
        this.resolved = new Map(this.resolved);
      }
      this.groupUpdates = true;
    }
    const now = Date.now();
    let changed = false;
    for (const [key, value] of this.alertGroups.replace(groupKey, next)) {
      const previous = this.active.get(key);
      if (value) {
        this.resolved.delete(key);
        this.active.set(key, value);
        if (!previous || previous.startsAt !== value.startsAt) {changed = true;}
      } else if (previous) {
        this.active.delete(key);
        this.resolved.set(key, {
          payload: resolvedPayload(previous, timestamp),
          expiresAt: now + resolvedRetentionMs,
        });
        changed = true;
      }
    }
    this.cleanupResolved(now);
    if (changed) {
      this.scheduleAlertDelivery();
    }
  }

  private cleanupResolved(now: number): void {
    if (now - this.lastResolvedCleanup < 60_000) {return;}
    this.lastResolvedCleanup = now;
    for (const [key, alert] of this.resolved) {
      if (alert.expiresAt <= now) {this.resolved.delete(key);}
    }
  }

  private async applyAlertUpdateAsync(
    next: Map<string, ActiveAlert>,
    timestamp: number,
    generation: number,
  ): Promise<void> {
    const now = Date.now();
    const expiresAt = now + resolvedRetentionMs;
    const resolved = new Map<string, ResolvedAlert>();
    const activeSnapshot = this.active;
    const resolvedSnapshot = this.resolved;
    let processed = 0;
    for (const [key, payload] of activeSnapshot) {
      if (!next.has(key)) {
        resolved.set(key, {
          payload: resolvedPayload(payload, timestamp), expiresAt,
        });
      }
      processed += 1;
      if (processed % 4_096 === 0) {
        await yieldToEventLoop();
        if (generation !== this.updateGeneration) {return;}
      }
    }
    for (const [key, alert] of resolvedSnapshot) {
      if (!next.has(key) && alert.expiresAt > now) {resolved.set(key, alert);}
      processed += 1;
      if (processed % 4_096 === 0) {
        await yieldToEventLoop();
        if (generation !== this.updateGeneration) {return;}
      }
    }
    if (generation !== this.updateGeneration) {return;}
    this.active = next;
    this.resolved = resolved;
    this.alertGroups.clear();
    this.groupUpdates = false;
    this.scheduleAlertDelivery();
  }

  private scheduleAlertDelivery(): void {
    if (this.running && !this.debounceTimer) {
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = undefined;
        this.requestSend();
      }, 250);
      this.debounceTimer.unref();
    }
  }

  getMetrics(): NotifierMetrics {
    return Object.freeze({
      alertmanagers: this.endpoints.length,
      sent: this.sentRequests,
      errors: this.failedRequests,
      activeAlerts: this.active.size,
      resolvedAlerts: this.resolved.size,
    });
  }

  private requestSend(): void {
    if (!this.controller) {return;}
    for (const endpoint of this.endpoints) {
      this.requestEndpointSend(endpoint, this.controller.signal);
    }
  }

  private requestEndpointSend(
    endpoint: AlertmanagerTarget, signal: AbortSignal,
  ): void {
    if (signal.aborted) {return;}
    if (this.sending.has(endpoint.url)) {
      this.sendRequested.add(endpoint.url);
      return;
    }
    const operation = this.sendCurrentAlerts(signal, [endpoint])
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log('warn', `Alertmanager delivery cycle failed: ${message}`);
      });
    const completion = operation.finally(() => {
      this.sending.delete(endpoint.url);
      const shouldSendAgain = this.sendRequested.delete(endpoint.url);
      const current = this.endpoints.find(({ url }) => url === endpoint.url);
      if (shouldSendAgain && current) {this.requestEndpointSend(current,
        signal);}
    });
    this.sending.set(endpoint.url, completion);
  }

  private setConfigs(configs: readonly AlertmanagerConfig[]): void {
    this.prepared = false;
    this.discoveredGroups = Object.freeze(configs.map(() => Object.freeze([])));
    this.endpoints = createTargets(configs, this.discoveredGroups);
    this.targets = Object.freeze(this.endpoints.map(({ url }) => Object.freeze({ url })));
  }

  private async updateDiscoveredGroups(groups: readonly (readonly DiscoveredGroup[])[]): Promise<void> {
    this.discoveredGroups = groups;
    await this.syncEndpoints(createTargets(this.configs, groups));
  }

  private async syncEndpoints(endpoints: readonly AlertmanagerTarget[]): Promise<void> {
    const nextSettings = new Map<string, RequestSettings>();
    const createdClients: HttpClient[] = [];
    try {
      for (const endpoint of endpoints) {
        const httpConfigKey = JSON.stringify(endpoint.httpConfig ?? {});
        const existing = this.requestSettings.get(endpoint.url);
        if (existing?.httpConfigKey === httpConfigKey) {
          nextSettings.set(endpoint.url, existing);
          continue;
        }
        const client = new HttpClient(endpoint.httpConfig, this.baseDirectory);
        try {
          await client.validate();
        } catch (error) {
          await client.close();
          throw error;
        }
        createdClients.push(client);
        nextSettings.set(endpoint.url, Object.freeze({ client, httpConfigKey }));
      }
    } catch (error) {
      await Promise.allSettled(createdClients.map((client) => client.close()));
      throw error;
    }

    const obsoleteClients = [...this.requestSettings]
      .filter(([url, settings]) => nextSettings.get(url) !== settings)
      .map(([, settings]) => settings.client);
    this.endpoints = endpoints;
    this.targets = Object.freeze(endpoints.map(({ url }) => Object.freeze({ url })));
    this.requestSettings.clear();
    for (const [url, settings] of nextSettings) {this.requestSettings.set(url, settings);}
    for (const url of this.lastErrors.keys()) {
      if (!nextSettings.has(url)) {this.lastErrors.delete(url);}
    }
    for (const url of this.sentByEndpoint.keys()) {
      if (!nextSettings.has(url)) {this.sentByEndpoint.delete(url);}
    }

    if (obsoleteClients.length > 0) {
      await Promise.allSettled(this.sending.values());
      await Promise.allSettled(obsoleteClients.map((client) => client.close()));
    }
    if (this.running) {
      if (endpoints.length === 0) {await this.stopDelivery();}
      else {
        this.startDelivery();
        this.requestSend();
      }
    }
  }

  private startDelivery(): void {
    if (!this.running || this.endpoints.length === 0 || this.controller) {return;}
    this.controller = new AbortController();
    this.resendTimer = setInterval(
      () => this.requestSend(),
      Math.max(
        1_000, Math.min(this.evaluationIntervalMs, this.resendIntervalMs),
      ),
    );
    this.resendTimer.unref();
    this.requestSend();
  }

  private async stopDelivery(drain = false): Promise<void> {
    if (this.resendTimer) {clearInterval(this.resendTimer);}
    if (this.debounceTimer) {clearTimeout(this.debounceTimer);}
    this.resendTimer = undefined;
    this.debounceTimer = undefined;
    const controller = this.controller;
    if (drain && controller && !controller.signal.aborted) {
      this.requestSend();
      const deadline = setTimeout(() => controller.abort(),
        shutdownDeliveryTimeoutMs);
      deadline.unref();
      try {
        while (this.sending.size > 0) {
          await Promise.allSettled(this.sending.values());
        }
      } finally {
        clearTimeout(deadline);
      }
    }
    controller?.abort();
    this.sendRequested.clear();
    await Promise.allSettled(this.sending.values());
    this.controller = undefined;
    this.sentByEndpoint.clear();
  }

  private async sendCurrentAlerts(
    signal: AbortSignal,
    destinations: readonly AlertmanagerTarget[] = this.endpoints,
  ): Promise<void> {
    const now = Date.now();
    if (this.groupUpdates) {this.cleanupResolved(now);}
    const activeSnapshot = this.groupUpdates
      ? new Map(this.active) : this.active;
    const resolvedSnapshot = this.groupUpdates
      ? new Map(this.resolved) : this.resolved;
    const checkCurrentSnapshot = (): boolean => !signal.aborted;
    const deliveries = await collectAlertDeliveries(
      activeSnapshot, resolvedSnapshot, now, signal,
    );
    if (!deliveries) {return;}
    let processed = 0;

    // Endpoints with the same pending alerts share their serialized body.
    const groups = new Map<string, {
      indexes: number[];
      endpoints: AlertmanagerTarget[];
    }>();
    for (const endpoint of destinations) {
      let sent = this.sentByEndpoint.get(endpoint.url);
      if (!sent) {
        sent = new Map<string, SentAlert>();
        this.sentByEndpoint.set(endpoint.url, sent);
      }
      for (const key of sent.keys()) {
        if (!activeSnapshot.has(key) && !resolvedSnapshot.has(key)) {
          sent.delete(key);
        }
      }
      const indexes: number[] = [];
      for (let index = 0; index < deliveries.length; index += 1) {
        const delivery = deliveries[index]!;
        const previous = sent.get(delivery.key);
        if (needsDelivery(
          previous, delivery.version, now, this.resendIntervalMs,
        )) {
          indexes.push(index);
        }
        if (++processed % 1_024 === 0) {
          await yieldToEventLoop();
          if (!checkCurrentSnapshot()) {return;}
        }
      }
      if (indexes.length === 0) {continue;}
      const signature = JSON.stringify([indexes, endpoint.alertRelabelConfigs]);
      const group = groups.get(signature);
      if (group) {group.endpoints.push(endpoint);}
      else {groups.set(signature, { indexes, endpoints: [endpoint] });}
    }

    for (const { indexes: pending, endpoints } of groups.values()) {
      for (let offset = 0; offset < pending.length;
        offset += alertsPerRequest) {
        const indexes = pending.slice(offset, offset + alertsPerRequest);
        const body = await encodeAlertDeliveries(
          deliveries, indexes, checkCurrentSnapshot,
          endpoints[0]?.alertRelabelConfigs,
        );
        if (!body || !checkCurrentSnapshot()) {return;}
        await Promise.all(endpoints.map((endpoint) =>
          this.deliverBatch(endpoint, body, signal, indexes, deliveries, now)));
      }
    }
  }

  private async deliverBatch(
    endpoint: AlertmanagerTarget,
    body: Buffer,
    signal: AbortSignal,
    indexes: readonly number[],
    deliveries: readonly AlertDelivery[],
    now: number,
  ): Promise<void> {
    try {
      const settings = this.requestSettings.get(endpoint.url);
      if (!settings) {
        throw new Error(
          `Alertmanager HTTP settings are unavailable for ${endpoint.url}`,
        );
      }
      if (body.length > 2) {
        await sendRequest(endpoint, settings, body, signal);
        this.sentRequests += 1;
      }
      const sent = this.sentByEndpoint.get(endpoint.url);
      if (sent) {
        for (const index of indexes) {
          const delivery = deliveries[index]!;
          sent.set(delivery.key, { version: delivery.version, sentAt: now });
        }
      }
      if (this.lastErrors.delete(endpoint.url)) {
        log('info', `Alertmanager recovered at ${endpoint.url}`);
      }
    } catch (error) {
      if (signal.aborted) {return;}
      this.failedRequests += 1;
      const message = error instanceof Error ? error.message : String(error);
      if (this.lastErrors.get(endpoint.url) !== message) {
        this.lastErrors.set(endpoint.url, message);
        log('warn',
          `Alertmanager delivery failed at ${endpoint.url}: ${message}`);
      }
    }
  }
}
