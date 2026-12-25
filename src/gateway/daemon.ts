import { BotRegistry } from '../bots/bot-registry.js';
import { loadGlobalConfig, reloadHomeEnv } from '../config/store.js';
import { ControlPlaneServer } from '../api/control-server.js';
import { createChannelAdapter } from '../channels/factory.js';
import { EvolutionEngine } from '../evolution/evolution-engine.js';
import { WebhookService } from '../hooks/webhook-service.js';
import { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import { SchedulerService } from '../scheduler/cron-service.js';
import { ChannelManager } from '../semantic/channel-adapter.js';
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

  async syncChannels(targetBotId?: string): Promise<{ started: string[]; stopped: string[] }> {
    reloadHomeEnv(this.options.customHome);
    const bots = new BotRegistry(this.options.customHome).listBots();
    const desired = new Map<string, { botId: string; channel: (typeof bots)[number]['channels'][number] }>();

    for (const bot of bots) {
      if (targetBotId && bot.id !== targetBotId) continue;
      for (const ch of bot.channels) {
        if (!ch.enabled) continue;
        desired.set(ch.id, { botId: bot.id, channel: ch });
      }
    }

    const stopped: string[] = [];
    for (const existing of this.channelManager.list()) {
      if (targetBotId && existing.botId !== targetBotId) continue;
      if (!desired.has(existing.channelId)) {
        await existing.stop().catch(() => undefined);
        this.channelManager.unregister(existing.channelId);
        stopped.push(existing.channelId);
        this.controlServer.emitEvent({
          type: 'channel_stopped',
          data: { botId: existing.botId, channelId: existing.channelId },
        });
        this.log(`Stopped channel "${existing.channelId}" for bot "${existing.botId}"`);
      }
    }

    const started: string[] = [];
    for (const [channelId, { botId, channel }] of desired) {
      if (this.channelManager.get(channelId)) continue;
      const adapter = createChannelAdapter(botId, channel, {
        customHome: this.options.customHome,
        onLog: this.log,
      });
      this.channelManager.register(adapter);
      await adapter.start({
        onMessage: (msg) => this.turnCoordinator.handleInboundMessage(adapter, msg),
        onCardAction: (action) => this.turnCoordinator.handleCardAction(adapter, action),
      });
      started.push(channelId);
      this.controlServer.emitEvent({
        type: 'channel_started',
        data: { botId, channelId, type: channel.type },
      });
      this.log(`Started ${channel.type} channel "${channelId}" for bot "${botId}"`);
    }

    return { started, stopped };
  }

  async start(): Promise<void> {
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
    this.scheduler.stop();
    this.evolutionEngine.stop();
    await this.channelManager.stopAll();
    await this.runtimePool.stopAll();
    await this.controlServer.stop();
    this.sessionStore.closeAll();
  }
}
