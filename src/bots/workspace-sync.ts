import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBotPaths, getHomePaths } from '../config/paths.js';
import { resolveSecretValue, type BotConfig, type McpServerSpec } from '../config/schema.js';
import { ensureDir, writeJsonAtomic } from '../config/store.js';
import { SharedPoolManager } from './shared-pool.js';

export interface AcpMcpServerEntry {
  name: string;
  type?: 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  url?: string;
  headers?: Array<{ name: string; value: string }>;
}

export function resolveHermesMcpServerCommand(): { command: string; args: string[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const distMcp = resolve(here, '../mcp/hermes-mcp-server.js');
  const srcMcp = resolve(here, '../mcp/hermes-mcp-server.ts');

  if (existsSync(distMcp)) {
    return { command: process.execPath, args: [distMcp] };
  }
  // When running via tsx / vitest from src/bots/, check compiled dist output first
  const repoDistMcp = resolve(here, '../../dist/src/mcp/hermes-mcp-server.js');
  if (existsSync(repoDistMcp)) {
    return { command: process.execPath, args: [repoDistMcp] };
  }
  const repoDistMcpUp = resolve(here, '../../../dist/src/mcp/hermes-mcp-server.js');
  if (existsSync(repoDistMcpUp)) {
    return { command: process.execPath, args: [repoDistMcpUp] };
  }
  const tsxBin = resolve(here, '../../node_modules/.bin/tsx');
  return { command: existsSync(tsxBin) ? tsxBin : 'tsx', args: [srcMcp] };
}

function toAcpMcpEntry(name: string, spec: McpServerSpec): AcpMcpServerEntry {
  if ('url' in spec) {
    return {
      name,
      type: spec.type,
      url: spec.url,
      headers: Object.entries(spec.headers ?? {}).map(([k, v]) => ({
        name: k,
        value: resolveSecretValue(v),
      })),
    };
  }
  return {
    name,
    command: spec.command,
    args: spec.args ?? [],
    env: Object.entries(spec.env ?? {}).map(([k, v]) => ({
      name: k,
      value: resolveSecretValue(v),
    })),
  };
}

export class WorkspaceSync {
  constructor(private readonly customHome?: string) {}

  syncBotWorkspace(bot: BotConfig): void {
    const paths = getBotPaths(bot.id, this.customHome);
    const homePaths = getHomePaths(this.customHome);

    ensureDir(paths.rootDir);
    ensureDir(paths.evolutionDir);
    ensureDir(paths.proposalsDir);
    ensureDir(paths.geminiIsolatedDir);
    ensureDir(paths.workspaceDir);
    ensureDir(paths.agentsDir);
    ensureDir(paths.skillsDir);
    ensureDir(paths.rulesDir);
    ensureDir(paths.inboxDir);
    ensureDir(paths.outboxDir);

    // Ensure isolated .gemini-isolated/config directory exists and stays empty (shields host ~/.gemini/config)
    ensureDir(join(paths.geminiIsolatedDir, 'config'));

    const skillsEntries =
      bot.isolation.mountedSharedSkills.length > 0
        ? [
            {
              path: homePaths.sharedSkillsDir,
              include_only: bot.isolation.mountedSharedSkills,
            },
          ]
        : [];
    writeJsonAtomic(paths.skillsManifestFile, { entries: skillsEntries });

    const rulesEntries =
      bot.isolation.mountedSharedRules.length > 0
        ? [
            {
              path: homePaths.sharedRulesDir,
              include_only: bot.isolation.mountedSharedRules,
            },
          ]
        : [];
    writeJsonAtomic(paths.rulesManifestFile, { entries: rulesEntries });
  }

  buildAcpMcpServers(
    bot: BotConfig,
    options?: {
      controlUrl?: string;
      controlToken?: string;
      activeTurnChatKey?: string;
    },
  ): AcpMcpServerEntry[] {
    const homePaths = getHomePaths(this.customHome);
    const pool = new SharedPoolManager(this.customHome).listMcpServers();
    const result: AcpMcpServerEntry[] = [];

    // 1. Always inject the per-bot isolated Hermes Memory & Evolution MCP server
    const mcpRunner = resolveHermesMcpServerCommand();
    const hermesEnv: Array<{ name: string; value: string }> = [
      { name: 'AGY_BOT_ID', value: bot.id },
      { name: 'AGY_BOT_HOME', value: homePaths.home },
    ];
    if (options?.controlUrl) {
      hermesEnv.push({ name: 'AGY_BOT_CONTROL_URL', value: options.controlUrl });
    }
    if (options?.controlToken) {
      hermesEnv.push({ name: 'AGY_BOT_CONTROL_TOKEN', value: options.controlToken });
    }
    if (options?.activeTurnChatKey) {
      hermesEnv.push({ name: 'AGY_BOT_CHAT_KEY', value: options.activeTurnChatKey });
    }
    result.push({
      name: 'hermes-memory',
      command: mcpRunner.command,
      args: [...mcpRunner.args, '--bot-id', bot.id, '--home', homePaths.home],
      env: hermesEnv,
    });

    // 2. Mounted shared pool MCP servers
    for (const name of bot.isolation.mountedSharedMcp) {
      const spec = pool[name];
      if (!spec) {
        throw new Error(`Bot "${bot.id}" mounts missing shared MCP server "${name}"`);
      }
      result.push(toAcpMcpEntry(name, spec));
    }

    // 3. Bot-local MCP servers (override if same name)
    for (const [name, spec] of Object.entries(bot.isolation.localMcpServers)) {
      result.push(toAcpMcpEntry(name, spec));
    }

    return result;
  }
}
