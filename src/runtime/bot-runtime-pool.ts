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

  constructor(private readonly options: BotRuntimePoolOptions = {}) {}

  async getClient(botId: string): Promise<AcpClient> {
    const existing = this.clients.get(botId);
    if (existing && existing.isRunning) {
      return existing;
    }

    const inFlight = this.starting.get(botId);
    if (inFlight) {
      return await inFlight;
    }

    const startup = (async (): Promise<AcpClient> => {
      const globalConfig = loadGlobalConfig(this.options.customHome);
      const registry = new BotRegistry(this.options.customHome);
      const bot = registry.getBot(botId);
      const paths = getBotPaths(botId, this.options.customHome);
      new WorkspaceSync(this.options.customHome).syncBotWorkspace(bot);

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

      client.on('exit', () => {
        if (this.clients.get(botId) === client) {
          this.clients.delete(botId);
        }
      });

      await client.start();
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
    const client = this.clients.get(botId);
    if (!client) return;
    this.clients.delete(botId);
    await client.stop();
  }

  async stopAll(): Promise<void> {
    const all = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.all(all.map((c) => c.stop()));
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
