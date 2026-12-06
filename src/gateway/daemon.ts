import { BotRegistry } from '../bots/bot-registry.js';
import { loadGlobalConfig } from '../config/store.js';
import { ControlPlaneServer } from '../api/control-server.js';
import { FeishuChannelAdapter } from '../channels/feishu/feishu-adapter.js';
import { EvolutionEngine } from '../evolution/evolution-engine.js';
import { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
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
  readonly turnCoordinator: TurnCoordinator;
  readonly controlServer: ControlPlaneServer;
  private readonly log: (msg: string) => void;

  constructor(private readonly options: GatewayDaemonOptions = {}) {
    this.log = options.logger ?? ((m) => console.log(`[agy-bot] ${m}`));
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
    this.turnCoordinator = new TurnCoordinator({
      customHome: options.customHome,
      runtimePool: this.runtimePool,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      onTurnCompleted: (payload) => this.evolutionEngine.handleTurnCompleted(payload),
      onEvolveRequested: (botId, target) => this.evolutionEngine.runReflection(botId, target),
      onEvolutionCardAction: (adapter, action) =>
        this.evolutionEngine.handleEvolutionCardAction(adapter, action),
    });
    this.controlServer = new ControlPlaneServer({
      customHome: options.customHome,
      sessionStore: this.sessionStore,
      channelManager: this.channelManager,
      evolutionEngine: this.evolutionEngine,
    });
  }

  async start(): Promise<void> {
    await this.controlServer.start();
    this.log(`Control Plane API listening on ${this.controlServer.baseUrl}`);

    const bots = new BotRegistry(this.options.customHome).listBots();
    if (bots.length === 0) {
      this.log('No bots configured yet. Use `agy-bot bot create <id>` to create one.');
    }

    for (const bot of bots) {
      for (const ch of bot.channels) {
        if (!ch.enabled) continue;
        if (ch.type === 'feishu') {
          const adapter = new FeishuChannelAdapter(bot.id, ch, {
            customHome: this.options.customHome,
            onLog: this.log,
          });
          this.channelManager.register(adapter);
          await adapter.start({
            onMessage: (msg) => this.turnCoordinator.handleInboundMessage(adapter, msg),
            onCardAction: (action) => this.turnCoordinator.handleCardAction(adapter, action),
          });
          this.log(`Started Feishu channel "${ch.id}" for bot "${bot.id}"`);
        }
      }
    }

    this.evolutionEngine.startBackgroundConsolidators();
  }

  async stop(): Promise<void> {
    this.evolutionEngine.stop();
    await this.channelManager.stopAll();
    await this.runtimePool.stopAll();
    await this.controlServer.stop();
    this.sessionStore.closeAll();
  }
}
