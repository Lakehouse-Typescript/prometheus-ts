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

type ResolvedAlert = Readonly<{
  payload: AlertPayload & { endsAt: string };
  expiresAt: number;
}>;

const resendIntervalMs = 30_000;
const resolvedRetentionMs = 15 * 60_000;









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
  private active = new Map<string, AlertPayload>();
  private resolved = new Map<string, ResolvedAlert>();
  private controller: AbortController | undefined;
  private resendTimer: NodeJS.Timeout | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private sending: Promise<void> | undefined;
  private sentRequests = 0;
  private failedRequests = 0;
  private prepared = false;
  private running = false;
  private updateQueue: Promise<void> = Promise.resolve();
  private updateGeneration = 0;
  private sendRequested = false;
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
  ) {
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
    await this.stopDelivery();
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
    const next = new Map<string, AlertPayload>();
    for (const alert of alerts) {
      this.addActiveAlert(next, alert);
    }
    this.applyAlertUpdate(next, timestamp);
  }

  updateAsync(alerts: readonly AlertStatus[], timestamp: number): Promise<void> {
    const generation = ++this.updateGeneration;
    const operation = this.updateQueue.then(async () => {
      const next = new Map<string, AlertPayload>();
      for (let index = 0; index < alerts.length; index += 1) {
        this.addActiveAlert(next, alerts[index]!);
        if ((index + 1) % 4_096 === 0) {await yieldToEventLoop();}
      }
      if (generation !== this.updateGeneration) {return;}
      await this.applyAlertUpdateAsync(next, timestamp, generation);
    });
    this.updateQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private addActiveAlert(next: Map<string, AlertPayload>, alert: AlertStatus): void {
    if (alert.state !== 'firing') {return;}
    const labels = alertLabels(alert, this.externalLabels, this.alertRelabelConfigs);
    if (!labels) {return;}
    const key = labelsFingerprint(labels);
    next.set(key, {
      labels: labelsToObject(labels),
      annotations: alert.annotations,
      startsAt: new Date(alert.firedAt ?? alert.activeAt).toISOString(),
    });
  }

  private applyAlertUpdate(next: ReadonlyMap<string, AlertPayload>, timestamp: number): void {
    const expiresAt = Date.now() + resolvedRetentionMs;
    for (const [key, payload] of this.active) {
      if (next.has(key)) {continue;}
      this.resolved.set(key, { payload: { ...payload, endsAt: new Date(timestamp).toISOString() }, expiresAt });
    }
    for (const key of next.keys()) {this.resolved.delete(key);}
    this.active.clear();
    for (const [key, payload] of next) {this.active.set(key, payload);}
    for (const [key, alert] of this.resolved) {
      if (alert.expiresAt <= Date.now()) {this.resolved.delete(key);}
    }

    this.scheduleAlertDelivery();
  }

  private async applyAlertUpdateAsync(
    next: Map<string, AlertPayload>,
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
        resolved.set(key, { payload: { ...payload, endsAt: new Date(timestamp).toISOString() }, expiresAt });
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
    if (this.sending) {
      this.sendRequested = true;
      return;
    }
    const operation = this.sendCurrentAlerts(this.controller.signal).catch((error: unknown) => {
      log('warn', `Alertmanager delivery cycle failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.sending = operation.finally(() => {
      this.sending = undefined;
      const shouldSendAgain = this.sendRequested;
      this.sendRequested = false;
      if (shouldSendAgain && this.controller && !this.controller.signal.aborted) {this.requestSend();}
    });
    void this.sending;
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

    if (obsoleteClients.length > 0) {
      await this.sending;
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
    this.resendTimer = setInterval(() => this.requestSend(), resendIntervalMs);
    this.resendTimer.unref();
    this.requestSend();
  }

  private async stopDelivery(): Promise<void> {
    this.controller?.abort();
    if (this.resendTimer) {clearInterval(this.resendTimer);}
    if (this.debounceTimer) {clearTimeout(this.debounceTimer);}
    this.resendTimer = undefined;
    this.debounceTimer = undefined;
    this.sendRequested = false;
    await this.sending;
    this.controller = undefined;
  }

  private async sendCurrentAlerts(signal: AbortSignal): Promise<void> {
    const now = Date.now();
    const validityMs = Math.max(4 * Math.max(this.evaluationIntervalMs, resendIntervalMs), resendIntervalMs);
    const activeSnapshot = this.active;
    const resolvedSnapshot = this.resolved;
    const updateGeneration = this.updateGeneration;
    const retainedResolved = new Map<string, ResolvedAlert>();
    const bodyChunks: Buffer[] = [];
    let pending = '[';
    let pendingBytes = 1;
    let bodyBytes = 0;
    let hasPayload = false;
    let processed = 0;
    const flush = (): void => {
      if (pendingBytes === 0) {return;}
      const chunk = Buffer.from(pending, 'utf8');
      bodyChunks.push(chunk);
      bodyBytes += chunk.byteLength;
      pending = '';
      pendingBytes = 0;
    };
    const append = (alert: AlertPayload & Readonly<{ endsAt?: string }>): void => {
      const prefix = hasPayload ? ',' : '';
      const encoded = JSON.stringify(alert);
      pending += prefix + encoded;
      pendingBytes += Buffer.byteLength(prefix + encoded, 'utf8');
      hasPayload = true;
      if (pendingBytes >= 65_536) {flush();}
    };
    const checkCurrentSnapshot = (): boolean => !signal.aborted
      && updateGeneration === this.updateGeneration
      && activeSnapshot === this.active
      && resolvedSnapshot === this.resolved;

    for (const alert of activeSnapshot.values()) {
      append({ ...alert, endsAt: new Date(now + validityMs).toISOString() });
      processed += 1;
      if (processed % 1_024 === 0) {
        await yieldToEventLoop();
        if (!checkCurrentSnapshot()) {return;}
      }
    }
    for (const [key, alert] of resolvedSnapshot) {
      if (alert.expiresAt > now) {
        retainedResolved.set(key, alert);
        append(alert.payload);
      }
      processed += 1;
      if (processed % 1_024 === 0) {
        await yieldToEventLoop();
        if (!checkCurrentSnapshot()) {return;}
      }
    }
    if (!checkCurrentSnapshot()) {return;}
    if (retainedResolved.size !== resolvedSnapshot.size) {this.resolved = retainedResolved;}
    if (!hasPayload) {return;}
    pending += ']';
    pendingBytes += 1;
    flush();
    const body = Buffer.concat(bodyChunks, bodyBytes);

    await Promise.all(this.endpoints.map(async (endpoint) => {
      try {
        const settings = this.requestSettings.get(endpoint.url);
        if (!settings) {throw new Error(`Alertmanager HTTP settings are unavailable for ${endpoint.url}`);}
        await sendRequest(endpoint, settings, body, signal);
        this.sentRequests += 1;
        if (this.lastErrors.delete(endpoint.url)) {
          log('info', `Alertmanager recovered at ${endpoint.url}`);
        }
      } catch (error) {
        if (signal.aborted) {return;}
        this.failedRequests += 1;
        const message = error instanceof Error ? error.message : String(error);
        if (this.lastErrors.get(endpoint.url) !== message) {
          this.lastErrors.set(endpoint.url, message);
          log('warn', `Alertmanager delivery failed at ${endpoint.url}: ${message}`);
        }
      }
    }));
  }
}
