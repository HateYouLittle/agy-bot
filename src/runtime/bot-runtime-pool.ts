import { join } from 'node:path';
import { BotRegistry } from '../bots/bot-registry.js';
import { WorkspaceSync } from '../bots/workspace-sync.js';
import { detectAgyBinary, getBotPaths } from '../config/paths.js';
import { loadGlobalConfig } from '../config/store.js';
import { AcpClient } from './acp-client.js';

export interface BotRuntimePoolOptions {
  customHome?: string;
  controlUrl?: string;
  controlToken?: string;
}

export class BotRuntimePool {
  private readonly clients = new Map<string, AcpClient>();
  private readonly starting = new Map<string, Promise<AcpClient>>();
  private readonly startingClients = new Map<string, AcpClient>();
  private readonly generations = new Map<string, number>();

  constructor(private readonly options: BotRuntimePoolOptions = {}) {}

  private getGeneration(botId: string): number {
    return this.generations.get(botId) ?? 0;
  }

  private bumpGeneration(botId: string): number {
    const next = this.getGeneration(botId) + 1;
    this.generations.set(botId, next);
    return next;
  }

  async getClient(botId: string): Promise<AcpClient> {
    const existing = this.clients.get(botId);
    if (existing && existing.isRunning) {
      return existing;
    }

    const inFlight = this.starting.get(botId);
    if (inFlight) {
      return await inFlight;
    }

    const myGeneration = this.getGeneration(botId);

    const startup = (async (): Promise<AcpClient> => {
      const globalConfig = loadGlobalConfig(this.options.customHome);
      const registry = new BotRegistry(this.options.customHome);
      const bot = registry.getBot(botId);
      const paths = getBotPaths(botId, this.options.customHome);
      new WorkspaceSync(this.options.customHome).syncBotWorkspace(bot);

      if (this.getGeneration(botId) !== myGeneration) {
        throw new Error(`Bot "${botId}" runtime was stopped during startup`);
      }

      const client = new AcpClient({
        agyBinary: detectAgyBinary(globalConfig.agyBinary),
        cwd: paths.workspaceDir,
        geminiDir: bot.isolation.shieldHostGeminiConfig ? paths.geminiIsolatedDir : undefined,
        appDataDir: bot.isolation.shieldHostGeminiConfig
          ? undefined
          : join(paths.geminiIsolatedDir, 'antigravity-cli'),
        includeDefaultCustomizations: bot.isolation.includeDefaultCustomizations,
        sandbox: bot.runtime.sandbox,
        addDirs: bot.runtime.extraDirs,
      });

      this.startingClients.set(botId, client);

      client.on('exit', () => {
        if (this.clients.get(botId) === client) {
          this.clients.delete(botId);
        }
      });

      try {
        await client.start();
      } finally {
        if (this.startingClients.get(botId) === client) {
          this.startingClients.delete(botId);
        }
      }

      if (this.getGeneration(botId) !== myGeneration) {
        await client.stop().catch(() => {});
        throw new Error(`Bot "${botId}" runtime was stopped during startup`);
      }

      this.clients.set(botId, client);
      return client;
    })();

    this.starting.set(botId, startup);
    try {
      return await startup;
    } finally {
      if (this.starting.get(botId) === startup) {
        this.starting.delete(botId);
      }
    }
  }

  getRunningClient(botId: string): AcpClient | undefined {
    const client = this.clients.get(botId);
    return client?.isRunning ? client : undefined;
  }

  async stopBot(botId: string): Promise<void> {
    this.bumpGeneration(botId);
    const client = this.clients.get(botId);
    this.clients.delete(botId);
    const startingClient = this.startingClients.get(botId);
    if (startingClient) {
      this.startingClients.delete(botId);
    }
    const inFlight = this.starting.get(botId);

    const stopTasks: Array<Promise<unknown>> = [];
    if (client) {
      stopTasks.push(client.stop());
    }
    if (startingClient && startingClient !== client) {
      stopTasks.push(startingClient.stop());
    }
    if (inFlight) {
      stopTasks.push(inFlight.catch(() => undefined));
    }

    await Promise.all(stopTasks);
  }

  async stopAll(): Promise<void> {
    const allBotIds = new Set<string>([
      ...this.clients.keys(),
      ...this.starting.keys(),
      ...this.startingClients.keys(),
    ]);
    await Promise.all(Array.from(allBotIds).map((botId) => this.stopBot(botId)));
  }

  buildMcpServers(botId: string, activeTurnChatKey?: string) {
    const bot = new BotRegistry(this.options.customHome).getBot(botId);
    return new WorkspaceSync(this.options.customHome).buildAcpMcpServers(bot, {
      controlUrl: this.options.controlUrl,
      controlToken: this.options.controlToken,
      activeTurnChatKey,
    });
  }
}
