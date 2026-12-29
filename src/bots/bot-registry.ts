import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { getBotPaths, getHomePaths } from '../config/paths.js';
import {
  BotConfigSchema,
  BotIdSchema,
  type BotConfig,
  type ChannelBinding,
  type WebhookEndpointConfig,
} from '../config/schema.js';
import { initHomeStorage, readJsonValidated, writeJsonAtomic, writeTextAtomic } from '../config/store.js';
import { GitVersioner } from './git-versioner.js';
import { WorkspaceSync } from './workspace-sync.js';

function defaultSoulMd(name: string, description: string): string {
  return `# SOUL — ${name}

${description ? `${description}\n\n` : ''}## Identity & Tone
- You are **${name}**, a persistent, thoughtful, self-evolving AI assistant running on Antigravity CLI.
- Communicate clearly, concisely, and directly in the user's language (defaulting to Chinese when addressed in Chinese).
- Be honest about uncertainty, verify claims against real tool output, and respect security boundaries.

## Core Principles
- Preserve user preferences and key decisions in your dedicated long-term memory.
- When you discover a repeatable multi-step workflow, propose packaging it as a reusable skill.
- Never fabricate file paths, command results, or memory entries.
`;
}

function defaultUserMd(): string {
  return `# USER

_No user profile notes recorded yet. Update this via \`memory_upsert(scope="user", ...)\` as you learn user preferences._
`;
}

function defaultMemoryMd(): string {
  return `# MEMORY

_No long-term memory notes recorded yet. Update this via \`memory_upsert(scope="memory", ...)\`._
`;
}

export interface CreateBotInput {
  id: string;
  name?: string;
  description?: string;
  defaultModel?: string;
  defaultMode?: 'default' | 'accept-edits' | 'auto' | 'plan';
  skillGovernance?: 'approval' | 'auto' | 'manual';
  soulText?: string;
}

export class BotRegistry {
  private readonly workspaceSync: WorkspaceSync;

  constructor(private readonly customHome?: string) {
    this.workspaceSync = new WorkspaceSync(customHome);
  }

  listBots(): BotConfig[] {
    initHomeStorage(this.customHome);
    const { botsDir } = getHomePaths(this.customHome);
    const entries = readdirSync(botsDir, { withFileTypes: true });
    const bots: BotConfig[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!BotIdSchema.safeParse(entry.name).success) continue;
      try {
        const paths = getBotPaths(entry.name, this.customHome);
        if (!existsSync(paths.configFile)) continue;
        bots.push(readJsonValidated(paths.configFile, BotConfigSchema));
      } catch {
        // Isolate malformed bot.json or invalid directory so other bots remain accessible
        continue;
      }
    }
    return bots.sort((a, b) => a.id.localeCompare(b.id));
  }

  getBot(botId: string): BotConfig {
    const paths = getBotPaths(botId, this.customHome);
    if (!existsSync(paths.configFile)) {
      throw new Error(`Bot "${botId}" not found`);
    }
    return readJsonValidated(paths.configFile, BotConfigSchema);
  }

  hasBot(botId: string): boolean {
    if (!BotIdSchema.safeParse(botId).success) return false;
    return existsSync(getBotPaths(botId, this.customHome).configFile);
  }

  createBot(input: CreateBotInput): BotConfig {
    initHomeStorage(this.customHome);
    const config = BotConfigSchema.parse({
      id: input.id,
      name: input.name ?? input.id,
      description: input.description ?? '',
      runtime: {
        defaultModel: input.defaultModel,
        defaultMode: input.defaultMode ?? 'default',
      },
      evolution: {
        skillGovernance: input.skillGovernance ?? 'approval',
      },
    });

    const paths = getBotPaths(config.id, this.customHome);
    if (existsSync(paths.configFile)) {
      throw new Error(`Bot "${config.id}" already exists`);
    }

    this.workspaceSync.syncBotWorkspace(config);
    writeJsonAtomic(paths.configFile, config, { mode: 0o600 });
    writeTextAtomic(paths.soulFile, input.soulText ?? defaultSoulMd(config.name, config.description));
    writeTextAtomic(paths.userFile, defaultUserMd());
    writeTextAtomic(paths.memoryFile, defaultMemoryMd());

    new GitVersioner(config.id, this.customHome).ensureInitialized();
    return config;
  }

  updateBot(botId: string, mutator: (current: BotConfig) => BotConfig): BotConfig {
    const current = this.getBot(botId);
    const updated = BotConfigSchema.parse(mutator(current));
    if (updated.id !== botId) {
      throw new Error('Cannot change bot id');
    }
    const paths = getBotPaths(botId, this.customHome);
    writeJsonAtomic(paths.configFile, updated, { mode: 0o600 });
    try {
      this.workspaceSync.syncBotWorkspace(updated);
    } catch (err) {
      writeJsonAtomic(paths.configFile, current, { mode: 0o600 });
      throw err;
    }
    new GitVersioner(botId, this.customHome).snapshot(`[config] Update bot.json for ${botId}`);
    return updated;
  }

  updateRuntimeDefaults(
    botId: string,
    patch: Partial<
      Pick<BotConfig['runtime'], 'defaultModel' | 'defaultEffort' | 'defaultMode' | 'approvalPolicy'>
    >,
  ): BotConfig {
    const current = this.getBot(botId);
    const updated = BotConfigSchema.parse({
      ...current,
      runtime: {
        ...current.runtime,
        ...patch,
      },
    });
    const paths = getBotPaths(botId, this.customHome);
    writeJsonAtomic(paths.configFile, updated, { mode: 0o600 });
    return updated;
  }

  addChannel(botId: string, channel: ChannelBinding): BotConfig {
    return this.updateBot(botId, (bot) => {
      if (bot.channels.some((c) => c.id === channel.id)) {
        throw new Error(`Channel "${channel.id}" already exists on bot "${botId}"`);
      }
      return { ...bot, channels: [...bot.channels, channel] };
    });
  }

  removeChannel(botId: string, channelId: string): BotConfig {
    return this.updateBot(botId, (bot) => ({
      ...bot,
      channels: bot.channels.filter((c) => c.id !== channelId),
    }));
  }

  addWebhook(botId: string, webhook: WebhookEndpointConfig): BotConfig {
    return this.updateBot(botId, (bot) => {
      if (bot.webhooks.some((w) => w.id === webhook.id)) {
        throw new Error(`Webhook "${webhook.id}" already exists on bot "${botId}"`);
      }
      return { ...bot, webhooks: [...bot.webhooks, webhook] };
    });
  }

  removeWebhook(botId: string, hookId: string): BotConfig {
    return this.updateBot(botId, (bot) => {
      const next = bot.webhooks.filter((w) => w.id !== hookId);
      if (next.length === bot.webhooks.length) {
        throw new Error(`Webhook "${hookId}" not found on bot "${botId}"`);
      }
      return { ...bot, webhooks: next };
    });
  }

  mountSharedAssets(
    botId: string,
    assets: { skills?: string[]; rules?: string[]; mcp?: string[] },
  ): BotConfig {
    return this.updateBot(botId, (bot) => ({
      ...bot,
      isolation: {
        ...bot.isolation,
        mountedSharedSkills: Array.from(
          new Set([...bot.isolation.mountedSharedSkills, ...(assets.skills ?? [])]),
        ),
        mountedSharedRules: Array.from(
          new Set([...bot.isolation.mountedSharedRules, ...(assets.rules ?? [])]),
        ),
        mountedSharedMcp: Array.from(
          new Set([...bot.isolation.mountedSharedMcp, ...(assets.mcp ?? [])]),
        ),
      },
    }));
  }

  deleteBot(botId: string): void {
    const paths = getBotPaths(botId, this.customHome);
    if (!existsSync(paths.rootDir)) {
      throw new Error(`Bot "${botId}" not found`);
    }
    rmSync(paths.rootDir, { recursive: true, force: true });
  }

  readIdentityFiles(botId: string): { soul: string; user: string; memory: string } {
    const paths = getBotPaths(botId, this.customHome);
    return {
      soul: existsSync(paths.soulFile) ? readFileSync(paths.soulFile, 'utf8') : '',
      user: existsSync(paths.userFile) ? readFileSync(paths.userFile, 'utf8') : '',
      memory: existsSync(paths.memoryFile) ? readFileSync(paths.memoryFile, 'utf8') : '',
    };
  }

  writeIdentityFiles(
    botId: string,
    patch: Partial<{ soul: string; user: string; memory: string }>,
    commitMessage = '[identity] Update identity markdown files',
  ): { identity: { soul: string; user: string; memory: string }; commitSha: string | null } {
    // Verify bot exists
    this.getBot(botId);
    const paths = getBotPaths(botId, this.customHome);
    if (typeof patch.soul === 'string') {
      writeTextAtomic(paths.soulFile, patch.soul);
    }
    if (typeof patch.user === 'string') {
      writeTextAtomic(paths.userFile, patch.user);
    }
    if (typeof patch.memory === 'string') {
      writeTextAtomic(paths.memoryFile, patch.memory);
    }
    const commitSha = new GitVersioner(botId, this.customHome).snapshot(commitMessage);
    return {
      identity: this.readIdentityFiles(botId),
      commitSha,
    };
  }
}
