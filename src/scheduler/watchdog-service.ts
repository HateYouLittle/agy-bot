export type WatchdogSeverity = 'warning' | 'critical';

export type WatchdogCategory =
  | 'channel_disconnect'
  | 'acp_crash_loop'
  | 'auth_failure'
  | 'hindsight_outage';

export interface WatchdogChannelSnapshot {
  botId: string;
  channelId: string;
  channelType?: string;
  connected: boolean;
  state?: string;
  disconnectedSince?: number;
  lastError?: string | null;
}

export interface WatchdogBotCrashSnapshot {
  botId: string;
  inCooldown?: boolean;
  crashesInWindow: number;
  windowSeconds?: number;
  lastError?: string | null;
  lastCrashAt?: number;
}

export interface WatchdogAuthSignal {
  botId: string;
  source?: string;
  failureCount: number;
  lastError?: string | null;
  lastFailureAt?: number;
}

export interface WatchdogHindsightEndpoint {
  botId: string;
  url: string;
  enabled?: boolean;
  apiKey?: string;
  timeoutMs?: number;
}

export interface WatchdogCheckInput {
  channels?: WatchdogChannelSnapshot[];
  bots?: WatchdogBotCrashSnapshot[];
  authSignals?: WatchdogAuthSignal[];
  hindsightEndpoints?: WatchdogHindsightEndpoint[];
}

export interface WatchdogFinding {
  fingerprint: string;
  category: WatchdogCategory;
  severity: WatchdogSeverity;
  botId: string;
  target: string;
  title: string;
  message: string;
  detectedAt: number;
  details?: Record<string, unknown>;
}

export interface WatchdogAlertEvent {
  type: 'triggered' | 'resolved';
  finding: WatchdogFinding;
  timestamp: number;
  repeated?: boolean;
}

export interface WatchdogRunResult {
  checkedAt: number;
  findings: WatchdogFinding[];
  events: WatchdogAlertEvent[];
}

export interface WatchdogStatus {
  running: boolean;
  enabled: boolean;
  lastCheckAt: number | null;
  activeFindings: WatchdogFinding[];
  alertHistory: WatchdogAlertEvent[];
}

export interface WatchdogServiceOptions {
  enabled?: boolean;
  checkIntervalSeconds?: number;
  channelDisconnectThresholdSeconds?: number;
  crashLoopThreshold?: number;
  crashLoopWindowSeconds?: number;
  authFailureThreshold?: number;
  hindsightOutageThresholdSeconds?: number;
  hindsightTimeoutMs?: number;
  alertCooldownSeconds?: number;
  maxHistorySize?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  collectInput?: () => WatchdogCheckInput | Promise<WatchdogCheckInput>;
  getChannels?: () => WatchdogChannelSnapshot[] | Promise<WatchdogChannelSnapshot[]>;
  getBotCrashStats?: () => WatchdogBotCrashSnapshot[] | Promise<WatchdogBotCrashSnapshot[]>;
  getAuthSignals?: () => WatchdogAuthSignal[] | Promise<WatchdogAuthSignal[]>;
  getHindsightEndpoints?: () =>
    | WatchdogHindsightEndpoint[]
    | Promise<WatchdogHindsightEndpoint[]>;
  onEvent?: (event: WatchdogAlertEvent) => void | Promise<void>;
  onAlert?: (event: WatchdogAlertEvent) => void | Promise<void>;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface AlertStateEntry {
  finding: WatchdogFinding;
  lastAlertAt: number;
}

function normalizeHindsightHealthUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.endsWith('/health') || trimmed.endsWith('/healthz')) {
    return trimmed;
  }
  return `${trimmed}/health`;
}

export class WatchdogService {
  readonly enabled: boolean;
  readonly checkIntervalSeconds: number;
  readonly channelDisconnectThresholdSeconds: number;
  readonly crashLoopThreshold: number;
  readonly crashLoopWindowSeconds: number;
  readonly authFailureThreshold: number;
  readonly hindsightOutageThresholdSeconds: number;
  readonly hindsightTimeoutMs: number;
  readonly alertCooldownSeconds: number;
  private readonly maxHistorySize: number;

  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly collectInput?: WatchdogServiceOptions['collectInput'];
  private readonly getChannels?: WatchdogServiceOptions['getChannels'];
  private readonly getBotCrashStats?: WatchdogServiceOptions['getBotCrashStats'];
  private readonly getAuthSignals?: WatchdogServiceOptions['getAuthSignals'];
  private readonly getHindsightEndpoints?: WatchdogServiceOptions['getHindsightEndpoints'];
  private readonly onEvent?: WatchdogServiceOptions['onEvent'];
  private readonly onAlert?: WatchdogServiceOptions['onAlert'];
  private readonly onLog?: WatchdogServiceOptions['onLog'];

  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<WatchdogRunResult> | null = null;
  private lastCheckAt: number | null = null;

  private readonly disconnectedSince = new Map<string, number>();
  private readonly hindsightOutageSince = new Map<string, number>();
  private activeFindings = new Map<string, WatchdogFinding>();
  private readonly alertedFindings = new Map<string, AlertStateEntry>();
  private readonly alertHistory: WatchdogAlertEvent[] = [];

  constructor(options: WatchdogServiceOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.checkIntervalSeconds = Math.max(1, options.checkIntervalSeconds ?? 60);
    this.channelDisconnectThresholdSeconds = Math.max(
      0,
      options.channelDisconnectThresholdSeconds ?? 300,
    );
    this.crashLoopThreshold = Math.max(1, options.crashLoopThreshold ?? 3);
    this.crashLoopWindowSeconds = Math.max(1, options.crashLoopWindowSeconds ?? 300);
    this.authFailureThreshold = Math.max(1, options.authFailureThreshold ?? 3);
    this.hindsightOutageThresholdSeconds = Math.max(
      0,
      options.hindsightOutageThresholdSeconds ?? 120,
    );
    this.hindsightTimeoutMs = Math.max(250, options.hindsightTimeoutMs ?? 3000);
    this.alertCooldownSeconds = Math.max(0, options.alertCooldownSeconds ?? 900);
    this.maxHistorySize = Math.max(10, options.maxHistorySize ?? 100);

    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.collectInput = options.collectInput;
    this.getChannels = options.getChannels;
    this.getBotCrashStats = options.getBotCrashStats;
    this.getAuthSignals = options.getAuthSignals;
    this.getHindsightEndpoints = options.getHindsightEndpoints;
    this.onEvent = options.onEvent;
    this.onAlert = options.onAlert;
    this.onLog = options.onLog;
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.checkIntervalSeconds * 1000);
    this.timer.unref?.();
    this.log('info', `Watchdog started (interval=${this.checkIntervalSeconds}s)`);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.log('info', 'Watchdog stopped');
  }

  getStatus(): WatchdogStatus {
    return {
      running: this.timer !== null,
      enabled: this.enabled,
      lastCheckAt: this.lastCheckAt,
      activeFindings: [...this.activeFindings.values()],
      alertHistory: [...this.alertHistory],
    };
  }

  async runOnce(overrideInput?: WatchdogCheckInput): Promise<WatchdogRunResult> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const promise = this.executeRun(overrideInput).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = promise;
    return promise;
  }

  private async executeRun(overrideInput?: WatchdogCheckInput): Promise<WatchdogRunResult> {
    const nowMs = this.now();
    if (!this.enabled && overrideInput === undefined) {
      return { checkedAt: nowMs, findings: [], events: [] };
    }

    const input = await this.gatherInput(overrideInput);
    const currentFindings = new Map<string, WatchdogFinding>();
    const evaluatedCategories = new Set<WatchdogCategory>();

    if (input.channels !== undefined) {
      evaluatedCategories.add('channel_disconnect');
      this.evaluateChannels(input.channels, nowMs, currentFindings);
    }
    if (input.bots !== undefined) {
      evaluatedCategories.add('acp_crash_loop');
      this.evaluateBotCrashes(input.bots, nowMs, currentFindings);
    }
    if (input.authSignals !== undefined) {
      evaluatedCategories.add('auth_failure');
      this.evaluateAuthSignals(input.authSignals, nowMs, currentFindings);
    }
    if (input.hindsightEndpoints !== undefined) {
      evaluatedCategories.add('hindsight_outage');
      await this.evaluateHindsightEndpoints(input.hindsightEndpoints, nowMs, currentFindings);
    }

    // Preserve previously active findings for categories whose probe failed or was omitted.
    for (const [fp, prevFinding] of this.activeFindings.entries()) {
      if (!evaluatedCategories.has(prevFinding.category)) {
        currentFindings.set(fp, prevFinding);
      }
    }

    const events = this.reconcileAlerts(currentFindings, evaluatedCategories, nowMs);
    this.activeFindings = currentFindings;
    this.lastCheckAt = nowMs;

    for (const event of events) {
      await this.dispatchEvent(event);
    }

    return {
      checkedAt: nowMs,
      findings: [...currentFindings.values()],
      events,
    };
  }

  private async gatherInput(overrideInput?: WatchdogCheckInput): Promise<WatchdogCheckInput> {
    if (overrideInput !== undefined) {
      return overrideInput;
    }

    const collected: WatchdogCheckInput = {};

    if (this.collectInput) {
      try {
        Object.assign(collected, await this.collectInput());
      } catch (err) {
        this.log('warn', `Watchdog collectInput probe failed: ${formatError(err)}`);
      }
    }

    if (collected.channels === undefined && this.getChannels) {
      try {
        collected.channels = await this.getChannels();
      } catch (err) {
        this.log('warn', `Watchdog channel probe failed: ${formatError(err)}`);
      }
    }

    if (collected.bots === undefined && this.getBotCrashStats) {
      try {
        collected.bots = await this.getBotCrashStats();
      } catch (err) {
        this.log('warn', `Watchdog crash-loop probe failed: ${formatError(err)}`);
      }
    }

    if (collected.authSignals === undefined && this.getAuthSignals) {
      try {
        collected.authSignals = await this.getAuthSignals();
      } catch (err) {
        this.log('warn', `Watchdog auth probe failed: ${formatError(err)}`);
      }
    }

    if (collected.hindsightEndpoints === undefined && this.getHindsightEndpoints) {
      try {
        collected.hindsightEndpoints = await this.getHindsightEndpoints();
      } catch (err) {
        this.log('warn', `Watchdog hindsight provider failed: ${formatError(err)}`);
      }
    }

    return collected;
  }

  private evaluateChannels(
    channels: WatchdogChannelSnapshot[] | undefined,
    nowMs: number,
    out: Map<string, WatchdogFinding>,
  ): void {
    if (!channels) return;

    const seen = new Set<string>();
    const thresholdMs = this.channelDisconnectThresholdSeconds * 1000;

    for (const ch of channels) {
      const fp = `channel_disconnect:${ch.botId}:${ch.channelId}`;
      seen.add(fp);

      if (ch.connected) {
        this.disconnectedSince.delete(fp);
        continue;
      }

      const since =
        ch.disconnectedSince !== undefined
          ? ch.disconnectedSince
          : (this.disconnectedSince.get(fp) ?? nowMs);
      this.disconnectedSince.set(fp, since);

      const elapsedMs = Math.max(0, nowMs - since);
      if (elapsedMs >= thresholdMs) {
        const elapsedSec = Math.round(elapsedMs / 1000);
        const existing = this.activeFindings.get(fp);
        const label = ch.channelType ? `${ch.channelId} (${ch.channelType})` : ch.channelId;
        const errSuffix = ch.lastError ? `: ${ch.lastError}` : '';
        out.set(fp, {
          fingerprint: fp,
          category: 'channel_disconnect',
          severity: 'critical',
          botId: ch.botId,
          target: ch.channelId,
          title: `Channel disconnected: ${ch.channelId}`,
          message: `Bot ${ch.botId} channel ${label} has been disconnected for ${elapsedSec}s${errSuffix}`,
          detectedAt: existing?.detectedAt ?? since,
          details: {
            channelType: ch.channelType,
            state: ch.state ?? 'disconnected',
            disconnectedSince: since,
            elapsedSeconds: elapsedSec,
            lastError: ch.lastError ?? null,
          },
        });
      }
    }

    for (const fp of this.disconnectedSince.keys()) {
      if (!seen.has(fp)) {
        this.disconnectedSince.delete(fp);
      }
    }
  }

  private evaluateBotCrashes(
    bots: WatchdogBotCrashSnapshot[] | undefined,
    nowMs: number,
    out: Map<string, WatchdogFinding>,
  ): void {
    if (!bots) return;

    for (const bot of bots) {
      const triggered = Boolean(bot.inCooldown) || bot.crashesInWindow >= this.crashLoopThreshold;
      if (!triggered) continue;

      const fp = `acp_crash_loop:${bot.botId}`;
      const existing = this.activeFindings.get(fp);
      const windowSec = bot.windowSeconds ?? this.crashLoopWindowSeconds;
      const cooldownText = bot.inCooldown ? ' (in crash-loop cooldown)' : '';
      const errSuffix = bot.lastError ? `: ${bot.lastError}` : '';

      out.set(fp, {
        fingerprint: fp,
        category: 'acp_crash_loop',
        severity: 'critical',
        botId: bot.botId,
        target: bot.botId,
        title: `ACP crash loop: ${bot.botId}`,
        message: `Bot ${bot.botId} recorded ${bot.crashesInWindow} crashes within ${windowSec}s${cooldownText}${errSuffix}`,
        detectedAt: existing?.detectedAt ?? nowMs,
        details: {
          inCooldown: Boolean(bot.inCooldown),
          crashesInWindow: bot.crashesInWindow,
          windowSeconds: windowSec,
          lastCrashAt: bot.lastCrashAt ?? null,
          lastError: bot.lastError ?? null,
        },
      });
    }
  }

  private evaluateAuthSignals(
    signals: WatchdogAuthSignal[] | undefined,
    nowMs: number,
    out: Map<string, WatchdogFinding>,
  ): void {
    if (!signals) return;

    for (const sig of signals) {
      if (sig.failureCount < this.authFailureThreshold) continue;

      const source = sig.source?.trim() || 'default';
      const fp = `auth_failure:${sig.botId}:${source}`;
      const existing = this.activeFindings.get(fp);
      const errSuffix = sig.lastError ? `: ${sig.lastError}` : '';

      out.set(fp, {
        fingerprint: fp,
        category: 'auth_failure',
        severity: 'critical',
        botId: sig.botId,
        target: source,
        title: `Auth failure: ${sig.botId} (${source})`,
        message: `Bot ${sig.botId} encountered ${sig.failureCount} authentication/credential errors on ${source}${errSuffix}`,
        detectedAt: existing?.detectedAt ?? nowMs,
        details: {
          source,
          failureCount: sig.failureCount,
          lastFailureAt: sig.lastFailureAt ?? null,
          lastError: sig.lastError ?? null,
        },
      });
    }
  }

  private async evaluateHindsightEndpoints(
    endpoints: WatchdogHindsightEndpoint[] | undefined,
    nowMs: number,
    out: Map<string, WatchdogFinding>,
  ): Promise<void> {
    if (!endpoints) {
      return;
    }
    if (endpoints.length === 0) {
      this.hindsightOutageSince.clear();
      return;
    }

    const seen = new Set<string>();
    const thresholdMs = this.hindsightOutageThresholdSeconds * 1000;

    for (const ep of endpoints) {
      if (ep.enabled === false) continue;
      const healthUrl = normalizeHindsightHealthUrl(ep.url);
      if (!healthUrl) continue;

      const fp = `hindsight_outage:${ep.botId}:${healthUrl}`;
      seen.add(fp);

      const probeResult = await this.probeHindsight(ep, healthUrl);
      if (probeResult.ok) {
        this.hindsightOutageSince.delete(fp);
        continue;
      }

      const since = this.hindsightOutageSince.get(fp) ?? nowMs;
      this.hindsightOutageSince.set(fp, since);
      const elapsedMs = Math.max(0, nowMs - since);

      if (elapsedMs >= thresholdMs) {
        const elapsedSec = Math.round(elapsedMs / 1000);
        const existing = this.activeFindings.get(fp);
        out.set(fp, {
          fingerprint: fp,
          category: 'hindsight_outage',
          severity: 'warning',
          botId: ep.botId,
          target: healthUrl,
          title: `Hindsight outage: ${ep.botId}`,
          message: `Bot ${ep.botId} Hindsight health check failed for ${elapsedSec}s (${healthUrl}): ${probeResult.error}`,
          detectedAt: existing?.detectedAt ?? since,
          details: {
            url: healthUrl,
            outageSince: since,
            elapsedSeconds: elapsedSec,
            statusCode: probeResult.statusCode ?? null,
            error: probeResult.error,
          },
        });
      } else {
        this.log(
          'warn',
          `Hindsight probe transient failure for ${ep.botId} (${healthUrl}): ${probeResult.error}`,
        );
      }
    }

    for (const fp of this.hindsightOutageSince.keys()) {
      if (!seen.has(fp)) {
        this.hindsightOutageSince.delete(fp);
      }
    }
  }

  private async probeHindsight(
    ep: WatchdogHindsightEndpoint,
    healthUrl: string,
  ): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
    const timeoutMs = Math.max(250, ep.timeoutMs ?? this.hindsightTimeoutMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const headers: Record<string, string> = {};
      if (ep.apiKey?.trim()) {
        headers.Authorization = `Bearer ${ep.apiKey.trim()}`;
      }
      const res = await this.fetchImpl(healthUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      const ok = res.ok;
      const statusCode = res.status;
      void res.body?.cancel?.().catch(() => {});
      if (ok) {
        return { ok: true, statusCode };
      }
      return { ok: false, statusCode, error: `HTTP ${statusCode}` };
    } catch (err) {
      return { ok: false, error: formatError(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  private reconcileAlerts(
    currentFindings: Map<string, WatchdogFinding>,
    evaluatedCategories: Set<WatchdogCategory>,
    nowMs: number,
  ): WatchdogAlertEvent[] {
    const events: WatchdogAlertEvent[] = [];
    const cooldownMs = this.alertCooldownSeconds * 1000;

    for (const [fp, finding] of currentFindings.entries()) {
      if (!evaluatedCategories.has(finding.category)) {
        continue;
      }
      const prev = this.alertedFindings.get(fp);
      if (!prev) {
        this.alertedFindings.set(fp, { finding, lastAlertAt: nowMs });
        events.push({
          type: 'triggered',
          finding,
          timestamp: nowMs,
          repeated: false,
        });
      } else if (nowMs - prev.lastAlertAt >= cooldownMs) {
        this.alertedFindings.set(fp, { finding, lastAlertAt: nowMs });
        events.push({
          type: 'triggered',
          finding,
          timestamp: nowMs,
          repeated: true,
        });
      }
    }

    for (const [fp, prev] of [...this.alertedFindings.entries()]) {
      if (!evaluatedCategories.has(prev.finding.category)) {
        continue;
      }
      if (!currentFindings.has(fp)) {
        this.alertedFindings.delete(fp);
        events.push({
          type: 'resolved',
          finding: prev.finding,
          timestamp: nowMs,
        });
      }
    }

    return events;
  }

  private async dispatchEvent(event: WatchdogAlertEvent): Promise<void> {
    this.alertHistory.push(event);
    if (this.alertHistory.length > this.maxHistorySize) {
      this.alertHistory.splice(0, this.alertHistory.length - this.maxHistorySize);
    }

    const level = event.type === 'resolved' ? 'info' : event.finding.severity === 'critical' ? 'error' : 'warn';
    const prefix = event.type === 'resolved' ? 'RESOLVED' : event.repeated ? 'REPEAT' : 'ALERT';
    this.log(level, `[Watchdog ${prefix}] ${event.finding.message}`);

    if (this.onEvent) {
      try {
        await this.onEvent(event);
      } catch (err) {
        this.log('warn', `Watchdog onEvent hook failed: ${formatError(err)}`);
      }
    }

    if (this.onAlert) {
      try {
        await this.onAlert(event);
      } catch (err) {
        this.log('warn', `Watchdog onAlert hook failed: ${formatError(err)}`);
      }
    }
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    this.onLog?.(level, message);
  }
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
