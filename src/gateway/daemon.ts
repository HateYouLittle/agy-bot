import { BotRegistry } from '../bots/bot-registry.js';
import type { ChannelBinding } from '../config/schema.js';
import { loadGlobalConfig, reloadHomeEnv } from '../config/store.js';
import { ControlPlaneServer } from '../api/control-server.js';
import { createChannelAdapter } from '../channels/factory.js';
import { EvolutionEngine } from '../evolution/evolution-engine.js';
import { WebhookService } from '../hooks/webhook-service.js';
import { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import { SchedulerService } from '../scheduler/cron-service.js';
import { ChannelManager, type ChannelAdapter } from '../semantic/channel-adapter.js';
import { SessionStore } from '../semantic/session-store.js';
import { TurnCoordinator } from '../semantic/turn-coordinator.js';

export interface GatewayDaemonOptions {
  customHome?: string;
  logger?: (msg: string) => void;
}

export class AgyBotGateway {
  readonly sessionStore: SessionStore;
  readonly channelManager: ChannelManager;
  readonly runtimePool: BotRuntimePool;
  readonly evolutionEngine: EvolutionEngine;
  readonly scheduler: SchedulerService;
  readonly webhookService: WebhookService;
  readonly turnCoordinator: TurnCoordinator;
  readonly controlServer: ControlPlaneServer;
  private readonly log: (msg: string) => void;
  private readonly channelSignatures = new Map<string, string>();
  private syncChain: Promise<void> = Promise.resolve();
  private stopping = false;

  constructor(private readonly options: GatewayDaemonOptions = {}) {
    const baseLog = options.logger ?? ((m) => console.log(`[agy-bot] ${m}`));
    this.log = (m: string) => {
      baseLog(m);
      this.controlServer?.appendLog(m);
    };
    const cfg = loadGlobalConfig(options.customHome);
    const controlUrl = cfg.controlPlane.enabled
      ? `http://${cfg.controlPlane.host}:${cfg.controlPlane.port}`
      : undefined;

    this.sessionStore = new SessionStore(options.customHome);
    this.channelManager = new ChannelManager();
    this.runtimePool = new BotRuntimePool({
      customHome: options.customHome,
      controlUrl,
      controlToken: cfg.controlPlane.token,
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
      onEvent: (evt) => this.controlServer?.emitEvent(evt),
      onLog: this.log,
    });
    this.webhookService = new WebhookService({
      customHome: options.customHome,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      onEvent: (evt) => this.controlServer?.emitEvent(evt),
      onLog: this.log,
    });
    this.turnCoordinator = new TurnCoordinator({
      customHome: options.customHome,
      runtimePool: this.runtimePool,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      scheduler: this.scheduler,
      onTurnCompleted: (payload) => this.evolutionEngine.handleTurnCompleted(payload),
      onEvolveRequested: (botId, target) => this.evolutionEngine.runReflection(botId, target),
      onMemoryCompactRequested: (botId, opts) => this.evolutionEngine.compactMemory(botId, opts),
      onEvolutionCardAction: (adapter, action) =>
        this.evolutionEngine.handleEvolutionCardAction(adapter, action),
    });
    this.controlServer = new ControlPlaneServer({
      customHome: options.customHome,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      evolutionEngine: this.evolutionEngine,
      scheduler: this.scheduler,
      webhookService: this.webhookService,
      onReloadChannels: (botId) => this.syncChannels(botId),
    });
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
    this.sessionStore.reopen();
    await this.controlServer.start();
    this.log(`Control Plane API listening on ${this.controlServer.baseUrl}`);

    const bots = new BotRegistry(this.options.customHome).listBots();
    if (bots.length === 0) {
      this.log('No bots configured yet. Use `agy-bot onboard` to create one.');
    }

    await this.syncChannels();
    this.evolutionEngine.startBackgroundConsolidators();
    this.scheduler.start();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.controlServer.stop().catch(() => undefined);
    await this.syncChain.catch(() => undefined);
    this.scheduler.stop();
    this.evolutionEngine.stop();
    await this.channelManager.stopAll().catch(() => undefined);
    this.channelSignatures.clear();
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
    this.sessionStore.closeAll();
  }
}
