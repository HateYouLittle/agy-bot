import { BotRegistry } from '../bots/bot-registry.js';
import { resolveSecretValue, type ChannelBinding } from '../config/schema.js';
import { loadGlobalConfig, reloadHomeEnv } from '../config/store.js';
import { ControlPlaneServer } from '../api/control-server.js';
import { createChannelAdapter } from '../channels/factory.js';
import { EvolutionEngine } from '../evolution/evolution-engine.js';
import { WebhookService } from '../hooks/webhook-service.js';
import { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import { GatewayDrainer } from '../runtime/gateway-drainer.js';
import { ModelRouter } from '../runtime/model-router.js';
import { fetchAgyUsage } from '../runtime/usage-fetcher.js';
import { SchedulerService } from '../scheduler/cron-service.js';
import {
  WatchdogService,
  type WatchdogAlertEvent,
  type WatchdogAuthSignal,
  type WatchdogBotCrashSnapshot,
  type WatchdogChannelSnapshot,
  type WatchdogHindsightEndpoint,
} from '../scheduler/watchdog-service.js';
import { ChannelManager, type ChannelAdapter } from '../semantic/channel-adapter.js';
import { DelegationCoordinator } from '../semantic/delegation-coordinator.js';
import { InteractionBridge } from '../semantic/interaction-bridge.js';
import { SessionStore } from '../semantic/session-store.js';
import { TurnCoordinator } from '../semantic/turn-coordinator.js';
import type { DeliveryTarget } from '../semantic/types.js';

export interface GatewayDaemonOptions {
  customHome?: string;
  logger?: (msg: string) => void;
}

export interface GatewayStopOptions {
  drainTimeoutMs?: number;
}

const AUTH_ERROR_RE =
  /\b(401|403|unauthorized|unauthenticated|forbidden|invalid[_\s-]?token|token[_\s-]?expired|expired[_\s-]?token|auth(?:entication|orization)?[_\s-]?(?:fail(?:ed|ure)?|error|expired|invalid)|invalid[_\s-]?(?:api[_\s-]?key|secret|credential|app[_\s-]?id|app[_\s-]?secret))\b/i;

function isWatchdogOwnLog(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('[watchdog]') ||
    lower.includes('watchdog alert') ||
    lower.includes('watchdog_alert') ||
    lower.includes('auth failure:') ||
    lower.includes('encountered ') && lower.includes('authentication/credential errors')
  );
}

function parseChatKey(chatKey: string): {
  channelId: string;
  chatType: 'p2p' | 'group';
  chatId: string;
  threadId?: string;
} | null {
  const parts = chatKey.split(':');
  if (parts.length < 3) return null;
  return {
    channelId: parts[0],
    chatType: parts[1] === 'group' ? 'group' : 'p2p',
    chatId: parts[2],
    threadId: parts.length > 3 ? parts.slice(3).join(':') : undefined,
  };
}

function formatWatchdogAlertMarkdown(event: WatchdogAlertEvent): {
  title: string;
  body: string;
} {
  const { finding, type, repeated } = event;
  const icon =
    type === 'resolved'
      ? '✅'
      : finding.severity === 'critical'
        ? '🚨'
        : '⚠️';
  const statusLabel =
    type === 'resolved'
      ? '已恢复'
      : repeated
        ? '持续告警'
        : '异常告警';
  const title = `${icon} Watchdog ${statusLabel} · ${finding.title}`;
  const body = [
    `**类别**: \`${finding.category}\``,
    `**Bot**: \`${finding.botId}\``,
    `**目标**: \`${finding.target}\``,
    `**严重度**: \`${finding.severity}\``,
    '',
    finding.message,
  ].join('\n');
  return { title, body };
}

export class AgyBotGateway {
  readonly sessionStore: SessionStore;
  readonly channelManager: ChannelManager;
  readonly drainer: GatewayDrainer;
  readonly modelRouter: ModelRouter;
  readonly runtimePool: BotRuntimePool;
  readonly evolutionEngine: EvolutionEngine;
  readonly scheduler: SchedulerService;
  readonly webhookService: WebhookService;
  readonly interactionBridge: InteractionBridge;
  readonly delegationCoordinator: DelegationCoordinator;
  readonly turnCoordinator: TurnCoordinator;
  readonly watchdogService: WatchdogService;
  readonly controlServer: ControlPlaneServer;
  private readonly log: (msg: string) => void;
  private readonly authFailureWindowMs: number;
  private readonly authFailureHistory = new Map<
    string,
    { botId: string; source: string; timestamps: number[]; lastError: string }
  >();
  private readonly lastChannelAuthError = new Map<string, string>();
  private readonly channelSignatures = new Map<string, string>();
  private syncChain: Promise<void> = Promise.resolve();
  private stopping = false;
  private stoppingPromise: Promise<void> | null = null;

  constructor(private readonly options: GatewayDaemonOptions = {}) {
    const baseLog = options.logger ?? ((m) => console.log(`[agy-bot] ${m}`));
    this.log = (m: string) => {
      this.inspectLogForAuthFailure(m);
      baseLog(m);
      this.controlServer?.appendLog(m);
    };
    const cfg = loadGlobalConfig(options.customHome);
    this.authFailureWindowMs = Math.max(300_000, cfg.watchdog.crashLoopWindowSeconds * 1000);

    this.sessionStore = new SessionStore(options.customHome);
    this.channelManager = new ChannelManager();
    this.drainer = new GatewayDrainer();
    this.modelRouter = new ModelRouter({
      fetchUsage: () => fetchAgyUsage({ customHome: options.customHome }),
      onUsageError: (err) => {
        this.log(`[ModelRouter] usage fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      },
    });
    this.runtimePool = new BotRuntimePool({
      customHome: options.customHome,
      controlUrl: () => (cfg.controlPlane.enabled ? this.controlServer.baseUrl : undefined),
      controlToken: cfg.controlPlane.token,
      crashLoopThreshold: cfg.watchdog.crashLoopThreshold,
      crashLoopWindowMs: cfg.watchdog.crashLoopWindowSeconds * 1000,
      onCrashLoop: (evt) => {
        this.log(
          `[warn] ACP crash loop detected for bot "${evt.botId}" (${evt.crashesInWindow}/${evt.threshold} crashes in ${Math.round(evt.windowMs / 1000)}s, cooldown until ${new Date(evt.cooldownUntil).toISOString()})`,
        );
        this.controlServer?.emitEvent({ type: 'bot_crash_loop', data: evt });
        void this.watchdogService?.runOnce();
      },
    });
    this.evolutionEngine = new EvolutionEngine({
      customHome: options.customHome,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      onEvent: (evt) => this.controlServer?.emitEvent(evt),
    });
    this.scheduler = new SchedulerService({
      customHome: options.customHome,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      runtimePool: this.runtimePool,
      modelRouter: this.modelRouter,
      drainer: this.drainer,
      onEvent: (evt) => this.controlServer?.emitEvent(evt),
      onLog: this.log,
    });
    this.webhookService = new WebhookService({
      customHome: options.customHome,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      runtimePool: this.runtimePool,
      modelRouter: this.modelRouter,
      drainer: this.drainer,
      onEvent: (evt) => this.controlServer?.emitEvent(evt),
      onLog: this.log,
    });
    this.interactionBridge = new InteractionBridge({
      customHome: options.customHome,
    });
    this.delegationCoordinator = new DelegationCoordinator({
      customHome: options.customHome,
      runtimePool: this.runtimePool,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      interactionBridge: this.interactionBridge,
      modelRouter: this.modelRouter,
      drainer: this.drainer,
      onEvent: (evt) => this.controlServer?.emitEvent(evt),
      onLog: this.log,
    });
    this.turnCoordinator = new TurnCoordinator({
      customHome: options.customHome,
      runtimePool: this.runtimePool,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      scheduler: this.scheduler,
      modelRouter: this.modelRouter,
      drainer: this.drainer,
      interactionBridge: this.interactionBridge,
      onDelegate: (req) => this.delegationCoordinator.delegate(req),
      onEvent: (evt) => this.controlServer?.emitEvent(evt),
      onCancelTask: (botId, taskId) => this.cancelTask(botId, taskId),
      onTurnCompleted: (payload) => this.evolutionEngine.handleTurnCompleted(payload),
      onEvolveRequested: (botId, target) => this.evolutionEngine.runReflection(botId, target),
      onMemoryCompactRequested: (botId, opts) => this.evolutionEngine.compactMemory(botId, opts),
      onEvolutionCardAction: (adapter, action) =>
        this.evolutionEngine.handleEvolutionCardAction(adapter, action),
    });
    this.watchdogService = new WatchdogService({
      enabled: cfg.watchdog.enabled,
      checkIntervalSeconds: cfg.watchdog.checkIntervalSeconds,
      channelDisconnectThresholdSeconds: cfg.watchdog.channelDisconnectThresholdSeconds,
      crashLoopThreshold: cfg.watchdog.crashLoopThreshold,
      crashLoopWindowSeconds: cfg.watchdog.crashLoopWindowSeconds,
      alertCooldownSeconds: cfg.watchdog.alertCooldownSeconds,
      getChannels: () => this.collectWatchdogChannels(),
      getBotCrashStats: () => this.collectWatchdogBotCrashStats(),
      getAuthSignals: () => this.collectWatchdogAuthSignals(),
      getHindsightEndpoints: () => this.collectWatchdogHindsightEndpoints(),
      onEvent: (evt) => {
        this.controlServer?.emitEvent({ type: 'watchdog_alert', data: evt });
      },
      onAlert: (evt) => this.deliverWatchdogAlert(evt),
      onLog: (level, message) => {
        this.log(level === 'info' ? message : `[${level}] ${message}`);
      },
    });
    this.controlServer = new ControlPlaneServer({
      customHome: options.customHome,
      allowedHosts: cfg.controlPlane.allowedHosts,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      evolutionEngine: this.evolutionEngine,
      scheduler: this.scheduler,
      webhookService: this.webhookService,
      runtimePool: this.runtimePool,
      drainer: this.drainer,
      watchdogService: this.watchdogService,
      delegationBridge: this.delegationCoordinator,
      resolveActiveTurnContext: (chatKey) =>
        this.turnCoordinator.getActiveTurnContext(chatKey) ?? null,
      listPendingInteractions: () => this.interactionBridge.listPendingSummaries(),
      onRespondInteraction: (id, payload) =>
        this.interactionBridge.respondFromControlPlane(id, payload),
      onCancelTask: (botId, taskId) => this.cancelTask(botId, taskId),
      onDrainShutdown: () => this.stop(),
      onReloadChannels: (botId) => this.syncChannels(botId),
    });
  }

  /**
   * Unified task cancellation across active cron, webhook, delegation, and IM turn runners.
   * Checks active-only runners first so TurnCoordinator's stale-ledger fallback never masks
   * an in-flight background or delegated task without aborting it.
   */
  async cancelTask(botId: string, taskId: string): Promise<boolean> {
    if (this.scheduler.cancelTask(botId, taskId)) {
      return true;
    }
    if (this.webhookService.cancelTask(botId, taskId)) {
      return true;
    }
    if (await this.delegationCoordinator.cancelTask(botId, taskId)) {
      return true;
    }
    return this.turnCoordinator.cancelTask(botId, taskId);
  }

  private collectWatchdogChannels(): WatchdogChannelSnapshot[] {
    return this.channelManager.list().map((adapter) => {
      const status = adapter.getStatus();
      return {
        botId: adapter.botId,
        channelId: adapter.channelId,
        channelType: adapter.type,
        connected: status.connected,
        state: status.state,
        lastError: status.lastError ?? null,
      };
    });
  }

  private recordAuthFailure(botId: string, source: string, error: string, now = Date.now()): void {
    const key = `${botId}:${source}`;
    const cutoff = now - this.authFailureWindowMs;
    const existing = this.authFailureHistory.get(key);
    const timestamps = (existing?.timestamps ?? []).filter((ts) => ts >= cutoff);
    timestamps.push(now);
    this.authFailureHistory.set(key, {
      botId,
      source,
      timestamps,
      lastError: error.slice(0, 300),
    });
  }

  private clearAuthFailures(botId: string, source: string): void {
    this.authFailureHistory.delete(`${botId}:${source}`);
  }

  private inspectLogForAuthFailure(message: string): void {
    if (!AUTH_ERROR_RE.test(message) || isWatchdogOwnLog(message)) return;
    let botId = 'gateway';
    let source = 'gateway';

    const botMatch = /\bbot\s+"([^"]+)"/i.exec(message);
    if (botMatch?.[1]) {
      botId = botMatch[1];
    }
    const prefixMatch = /^\[([^\]]+)\]/.exec(message.trim());
    if (prefixMatch?.[1]) {
      source = prefixMatch[1].trim();
    }
    // Try matching registered channelId for accurate bot/source attribution
    if (this.channelManager) {
      for (const adapter of this.channelManager.list()) {
        if (message.includes(adapter.channelId)) {
          botId = adapter.botId;
          source = adapter.channelId;
          break;
        }
      }
    }
    this.recordAuthFailure(botId, source, message);
  }

  private collectWatchdogAuthSignals(): WatchdogAuthSignal[] {
    const now = Date.now();
    const cutoff = now - this.authFailureWindowMs;

    for (const adapter of this.channelManager.list()) {
      const status = adapter.getStatus();
      const err = status.lastError ?? null;
      if (status.connected && !err) {
        this.lastChannelAuthError.delete(adapter.channelId);
        this.clearAuthFailures(adapter.botId, adapter.channelId);
        continue;
      }
      if (err && AUTH_ERROR_RE.test(err)) {
        if (this.lastChannelAuthError.get(adapter.channelId) !== err) {
          this.lastChannelAuthError.set(adapter.channelId, err);
          this.recordAuthFailure(adapter.botId, adapter.channelId, err, now);
        }
      }
    }

    const signals: WatchdogAuthSignal[] = [];
    for (const [key, entry] of this.authFailureHistory) {
      entry.timestamps = entry.timestamps.filter((ts) => ts >= cutoff);
      if (entry.timestamps.length === 0) {
        this.authFailureHistory.delete(key);
        continue;
      }
      signals.push({
        botId: entry.botId,
        source: entry.source,
        failureCount: entry.timestamps.length,
        lastError: entry.lastError,
        lastFailureAt: entry.timestamps[entry.timestamps.length - 1],
      });
    }
    return signals;
  }

  private collectWatchdogBotCrashStats(): WatchdogBotCrashSnapshot[] {
    const botIds = new Set<string>();
    try {
      for (const bot of new BotRegistry(this.options.customHome).listBots()) {
        botIds.add(bot.id);
      }
    } catch {
      // ignore registry read error; still include pool entries
    }
    for (const entry of this.runtimePool.getPoolStatus()) {
      botIds.add(entry.botId);
    }
    return Array.from(botIds)
      .sort()
      .map((botId) => {
        const stats = this.runtimePool.getCrashStats(botId);
        return {
          botId,
          inCooldown: stats.inCooldown,
          crashesInWindow: stats.crashesInWindow,
          windowSeconds: Math.max(1, Math.round(stats.windowMs / 1000)),
          lastCrashAt: stats.lastCrashAt ?? undefined,
        };
      });
  }

  private collectWatchdogHindsightEndpoints(): WatchdogHindsightEndpoint[] {
    const endpoints: WatchdogHindsightEndpoint[] = [];
    const bots = new BotRegistry(this.options.customHome).listBots();
    for (const bot of bots) {
      if (!bot.hindsight?.enabled) continue;
      let apiKey: string | undefined;
      if (bot.hindsight.apiKey) {
        try {
          apiKey = resolveSecretValue(bot.hindsight.apiKey);
        } catch (err) {
          this.log(
            `[warn] Watchdog failed to resolve Hindsight apiKey for bot "${bot.id}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      endpoints.push({
        botId: bot.id,
        url: bot.hindsight.baseUrl,
        enabled: true,
        apiKey,
        timeoutMs: bot.hindsight.timeoutMs,
      });
    }
    return endpoints;
  }

  private resolveWatchdogAlertTarget(
    botId: string,
  ): { adapter: ChannelAdapter; target: DeliveryTarget } | null {
    const tryResolveForBot = (
      targetBotId: string,
    ): { adapter: ChannelAdapter; target: DeliveryTarget } | null => {
      try {
        const bot = new BotRegistry(this.options.customHome).getBot(targetBotId);
        const preferred = bot.quotaAlert;
        if (preferred?.targetChannelId && preferred?.targetChatId) {
          const adapter = this.channelManager.get(preferred.targetChannelId);
          if (adapter && adapter.botId === targetBotId && adapter.getStatus().connected) {
            const chatType = preferred.targetChatType ?? 'p2p';
            return {
              adapter,
              target: {
                channelId: adapter.channelId,
                channelType: adapter.type,
                chatId: preferred.targetChatId,
                chatType,
                chatKey: `${adapter.channelId}:${chatType}:${preferred.targetChatId}`,
              },
            };
          }
        }
      } catch {
        // bot may not exist in registry; fall through to connected adapters
      }

      const healthy = this.channelManager
        .listByBot(targetBotId)
        .filter((a) => a.getStatus().connected)
        .sort((a, b) => (b.type === 'feishu' ? 1 : 0) - (a.type === 'feishu' ? 1 : 0));
      if (healthy.length === 0) return null;

      const sessions = this.sessionStore.listSessions(targetBotId, 30);
      for (const adapter of healthy) {
        const match = sessions.find((s) => s.channelId === adapter.channelId);
        if (!match) continue;
        const parsed = parseChatKey(match.chatKey);
        if (!parsed) continue;
        return {
          adapter,
          target: {
            channelId: adapter.channelId,
            channelType: adapter.type,
            chatId: parsed.chatId,
            chatType: parsed.chatType,
            chatKey: match.chatKey,
            threadId: parsed.threadId,
          },
        };
      }
      return null;
    };

    const primary = tryResolveForBot(botId);
    if (primary) return primary;

    // Fallback: if the affected bot has no healthy connected channel (e.g. channel_disconnect),
    // route the alert through another bot with a healthy connected channel.
    const otherBots = new Set<string>(
      this.channelManager
        .list()
        .filter((a) => a.botId !== botId && a.getStatus().connected)
        .map((a) => a.botId),
    );
    for (const otherBotId of otherBots) {
      const fallback = tryResolveForBot(otherBotId);
      if (fallback) return fallback;
    }
    return null;
  }

  private async deliverWatchdogAlert(event: WatchdogAlertEvent): Promise<void> {
    const resolved = this.resolveWatchdogAlertTarget(event.finding.botId);
    if (!resolved) return;
    const { title, body } = formatWatchdogAlertMarkdown(event);
    try {
      await resolved.adapter.sendStatusCard(resolved.target, title, body);
    } catch {
      try {
        await resolved.adapter.sendText(resolved.target, `**${title}**\n\n${body}`);
      } catch (err) {
        this.log(
          `[warn] Failed to deliver watchdog alert to ${resolved.adapter.channelId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private recoverInterruptedTasks(reason: string): number {
    let totalRecovered = 0;
    const bots = new BotRegistry(this.options.customHome).listBots();
    for (const bot of bots) {
      try {
        const count = this.sessionStore.getStore(bot.id).markRunningTasksInterrupted(reason);
        if (count > 0) {
          totalRecovered += count;
          this.log(`Recovered ${count} interrupted task(s) for bot "${bot.id}"`);
          this.controlServer?.emitEvent({
            type: 'tasks_recovered',
            data: { botId: bot.id, count, reason },
          });
        }
      } catch (err) {
        this.log(
          `[warn] Failed to recover interrupted tasks for bot "${bot.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return totalRecovered;
  }

  private computeChannelSignature(botId: string, channel: ChannelBinding): string {
    const resolveSecret = (value?: string): string | undefined => {
      if (!value) return value;
      if (value.startsWith('env:')) {
        return `${value}=${process.env[value.slice(4)] ?? ''}`;
      }
      return value;
    };
    const secretFingerprint =
      channel.type === 'feishu'
        ? [resolveSecret(channel.appId), resolveSecret(channel.appSecret)]
        : [resolveSecret(channel.botToken)];
    return JSON.stringify({ botId, channel, secretFingerprint });
  }

  async syncChannels(targetBotId?: string): Promise<{ started: string[]; stopped: string[] }> {
    let result: { started: string[]; stopped: string[] } = { started: [], stopped: [] };
    const run = this.syncChain.then(async () => {
      result = await this.syncChannelsInternal(targetBotId);
    });
    this.syncChain = run.catch(() => undefined);
    await run;
    return result;
  }

  private async syncChannelsInternal(
    targetBotId?: string,
  ): Promise<{ started: string[]; stopped: string[] }> {
    if (this.stopping) {
      return { started: [], stopped: [] };
    }

    reloadHomeEnv(this.options.customHome);
    const bots = new BotRegistry(this.options.customHome).listBots();
    const desired = new Map<string, { botId: string; channel: ChannelBinding; signature: string }>();

    for (const bot of bots) {
      if (targetBotId && bot.id !== targetBotId) continue;
      for (const ch of bot.channels) {
        if (!ch.enabled) continue;
        desired.set(ch.id, {
          botId: bot.id,
          channel: ch,
          signature: this.computeChannelSignature(bot.id, ch),
        });
      }
    }

    const stopped: string[] = [];
    for (const existing of this.channelManager.list()) {
      if (targetBotId && existing.botId !== targetBotId) continue;
      const next = desired.get(existing.channelId);
      const prevSig = this.channelSignatures.get(existing.channelId);
      if (next && next.botId === existing.botId && prevSig === undefined) {
        // Adopt externally/pre-registered adapter for matching bot/channel and record baseline signature
        this.channelSignatures.set(existing.channelId, next.signature);
        continue;
      }
      const configChanged =
        !next || next.botId !== existing.botId || prevSig !== next.signature;

      if (configChanged) {
        await existing.stop().catch(() => undefined);
        this.channelManager.unregister(existing.channelId);
        this.channelSignatures.delete(existing.channelId);
        stopped.push(existing.channelId);
        this.controlServer.emitEvent({
          type: 'channel_stopped',
          data: { botId: existing.botId, channelId: existing.channelId },
        });
        this.log(`Stopped channel "${existing.channelId}" for bot "${existing.botId}"`);
      }
    }

    const started: string[] = [];
    for (const [channelId, { botId, channel, signature }] of desired) {
      if (this.stopping) break;
      if (this.channelManager.get(channelId)) continue;

      let adapter: ChannelAdapter | undefined;
      try {
        adapter = createChannelAdapter(botId, channel, {
          customHome: this.options.customHome,
          onLog: this.log,
        });
        const createdAdapter = adapter;
        await createdAdapter.start({
          onMessage: (msg) => this.turnCoordinator.handleInboundMessage(createdAdapter, msg),
          onCardAction: (action) => this.turnCoordinator.handleCardAction(createdAdapter, action),
        });
        if (this.stopping) {
          await createdAdapter.stop().catch(() => undefined);
          break;
        }
        this.channelManager.register(createdAdapter);
        this.channelSignatures.set(channelId, signature);
        started.push(channelId);
        this.controlServer.emitEvent({
          type: 'channel_started',
          data: { botId, channelId, type: channel.type },
        });
        this.log(`Started ${channel.type} channel "${channelId}" for bot "${botId}"`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(
          `Failed to start ${channel.type} channel "${channelId}" for bot "${botId}": ${msg}`,
        );
        if (adapter) {
          await adapter.stop().catch(() => undefined);
        }
        this.channelManager.unregister(channelId);
        this.channelSignatures.delete(channelId);
        this.controlServer.emitEvent({
          type: 'channel_start_failed',
          data: { botId, channelId, type: channel.type, error: msg },
        });
      }
    }

    return { started, stopped };
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.stoppingPromise = null;
    this.sessionStore.reopen();
    await this.controlServer.start();
    this.log(`Control Plane API listening on ${this.controlServer.baseUrl}`);

    const bots = new BotRegistry(this.options.customHome).listBots();
    if (bots.length === 0) {
      this.log('No bots configured yet. Use `agy-bot onboard` to create one.');
    } else {
      this.recoverInterruptedTasks('Gateway restarted before task completed');
    }

    await this.syncChannels();
    this.runtimePool.startIdleReaper();
    this.evolutionEngine.startBackgroundConsolidators();
    this.scheduler.start();
    this.watchdogService.start();
  }

  stop(opts?: GatewayStopOptions): Promise<void> {
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }

    this.stopping = true;
    this.stoppingPromise = (async () => {
      try {
        if (this.drainer.getState() !== 'stopped') {
          const drainRes = await this.drainer.beginDrain(opts?.drainTimeoutMs ?? 30_000);
          if (drainRes.drained) {
            this.log(`Graceful drain completed in ${drainRes.durationMs}ms`);
          } else {
            this.log(
              `[warn] Graceful drain timed out after ${drainRes.durationMs}ms; remaining=${drainRes.remaining.join(', ')}`,
            );
          }
        }

        // Stop ingress & schedulers first so no new work starts during teardown
        await this.controlServer.stop().catch(() => undefined);
        await this.syncChain.catch(() => undefined);
        this.scheduler.stop();
        this.watchdogService.stop();
        this.evolutionEngine.stop();
        this.runtimePool.stopIdleReaper();
        // Cancel pending interactions while channels are still open so UI cards can resolve
        this.interactionBridge.cancelAll('Gateway stopping');
        const cancelled = this.turnCoordinator.dispatcher.cancelAll('Gateway shutting down');
        for (const active of cancelled) {
          if (active.botId && active.sessionId) {
            const client = this.runtimePool.getRunningClient(active.botId);
            if (client) {
              void client.cancel(active.sessionId).catch(() => undefined);
            }
          }
        }
        await this.turnCoordinator.dispatcher.waitForIdle(3000).catch(() => undefined);
        await this.runtimePool.stopAll().catch(() => undefined);
        await this.channelManager.stopAll().catch(() => undefined);
        this.channelSignatures.clear();
        // Recover interrupted tasks only after runtimes have stopped writing
        this.recoverInterruptedTasks('Gateway stopped before task completed');
        this.sessionStore.closeAll();
      } finally {
        this.drainer.markStopped();
      }
    })();

    return this.stoppingPromise;
  }
}
