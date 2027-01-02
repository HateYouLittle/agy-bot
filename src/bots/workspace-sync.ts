import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBotPaths, getHomePaths } from '../config/paths.js';
import { resolveSecretValue, type BotConfig, type McpServerSpec } from '../config/schema.js';
import { ensureDir, writeJsonAtomic } from '../config/store.js';
import { SharedPoolManager } from './shared-pool.js';

export interface DelegationMcpContext {
  callChain?: string[];
  parentTaskId?: string;
  originChannelId?: string;
  originChatId?: string;
  originChatType?: 'p2p' | 'group';
  originUserId?: string;
}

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

const SAFE_AUTH_SUBDIRS = ['', 'antigravity-cli', 'antigravity'] as const;

export function isGeminiAuthFilename(filename: string): boolean {
  if (/(\.log|\.db(?:-wal|-shm)?|\.tmp|\.lock)$/i.test(filename)) {
    return false;
  }
  return /^(?:.*(?:oauth|token|cred).*|auth\.json|google_accounts\.json)$/i.test(filename);
}

/**
 * Symlinks host `~/.gemini` OAuth/credential files into an isolated `--gemini-dir` so headless
 * Linux hosts (which store tokens on disk rather than macOS Keychain) authenticate cleanly
 * without exposing host `config/`, `skills/`, `rules/`, `plugins/`, or `projects/`.
 */
export function syncIsolatedGeminiAuthFiles(
  hostGeminiDir: string,
  isolatedGeminiDir: string,
): string[] {
  if (!existsSync(hostGeminiDir) || resolve(hostGeminiDir) === resolve(isolatedGeminiDir)) {
    return [];
  }

  const linked: string[] = [];
  for (const subdir of SAFE_AUTH_SUBDIRS) {
    const srcDir = subdir ? join(hostGeminiDir, subdir) : hostGeminiDir;
    if (!existsSync(srcDir)) continue;

    let entries;
    try {
      entries = readdirSync(srcDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (!isGeminiAuthFilename(entry.name)) continue;

      const srcPath = join(srcDir, entry.name);
      const destDir = subdir ? join(isolatedGeminiDir, subdir) : isolatedGeminiDir;
      const destPath = join(destDir, entry.name);

      try {
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        let destStat: ReturnType<typeof lstatSync> | null = null;
        try {
          destStat = lstatSync(destPath);
        } catch {
          destStat = null;
        }
        if (destStat) {
          if (!destStat.isSymbolicLink()) {
            // Preserve any existing real credential file inside the isolated directory
            continue;
          }
          if (readlinkSync(destPath) === srcPath) {
            continue;
          }
          unlinkSync(destPath);
        }
        symlinkSync(srcPath, destPath);
        linked.push(destPath);
      } catch {
        // Non-fatal: continue linking any remaining auth files
      }
    }
  }
  return linked;
}

/**
 * Repairs directories inside an isolated `agy` state root that were created with `0600` (missing
 * owner execute bit `u+x`), which otherwise prevent `agy` from reading subdirectories like `brain/`.
 */
export function ensureIsolatedDirPermissions(rootDir: string, maxDepth = 6): string[] {
  if (!existsSync(rootDir)) return [];

  const repaired: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;

      const currentMode = st.mode & 0o777;
      const missingOwnerRwx = (currentMode & 0o700) !== 0o700;
      const hasGroupOrOther = (currentMode & 0o077) !== 0;
      if (missingOwnerRwx || hasGroupOrOther) {
        chmodSync(dir, 0o700);
        if (missingOwnerRwx) {
          repaired.push(dir);
        }
      }

      if (depth >= maxDepth) continue;
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
        }
      }
    } catch {
      // Ignore transient/vanished entries during walk
    }
  }

  return repaired;
}

export class WorkspaceSync {
  constructor(private readonly customHome?: string) {}

  syncBotWorkspace(bot: BotConfig): void {
    const paths = getBotPaths(bot.id, this.customHome);
    const homePaths = getHomePaths(this.customHome);

    ensureDir(paths.rootDir);
    ensureDir(paths.evolutionDir);
    ensureDir(paths.proposalsDir);
    mkdirSync(paths.geminiIsolatedDir, { recursive: true, mode: 0o700 });
    ensureDir(paths.workspaceDir);
    ensureDir(paths.agentsDir);
    ensureDir(paths.skillsDir);
    ensureDir(paths.rulesDir);
    ensureDir(paths.inboxDir);
    ensureDir(paths.outboxDir);

    // Ensure isolated .gemini-isolated/config directory exists and stays empty (shields host ~/.gemini/config)
    mkdirSync(join(paths.geminiIsolatedDir, 'config'), { recursive: true, mode: 0o700 });
    if (bot.isolation.shieldHostGeminiConfig) {
      syncIsolatedGeminiAuthFiles(join(homedir(), '.gemini'), paths.geminiIsolatedDir);
    }
    ensureIsolatedDirPermissions(paths.geminiIsolatedDir);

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
      delegationContext?: DelegationMcpContext;
    },
  ): AcpMcpServerEntry[] {
    const homePaths = getHomePaths(this.customHome);
    const pool = new SharedPoolManager(this.customHome).listMcpServers();
    const serversByName = new Map<string, AcpMcpServerEntry>();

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
    const delegationCtx = options?.delegationContext;
    if (delegationCtx?.callChain && delegationCtx.callChain.length > 0) {
      hermesEnv.push({
        name: 'AGY_BOT_CALL_CHAIN',
        value: JSON.stringify(delegationCtx.callChain),
      });
    }
    if (delegationCtx?.parentTaskId) {
      hermesEnv.push({ name: 'AGY_BOT_PARENT_TASK_ID', value: delegationCtx.parentTaskId });
    }
    if (delegationCtx?.originChannelId) {
      hermesEnv.push({
        name: 'AGY_BOT_ORIGIN_CHANNEL_ID',
        value: delegationCtx.originChannelId,
      });
    }
    if (delegationCtx?.originChatId) {
      hermesEnv.push({ name: 'AGY_BOT_ORIGIN_CHAT_ID', value: delegationCtx.originChatId });
    }
    if (delegationCtx?.originChatType) {
      hermesEnv.push({ name: 'AGY_BOT_ORIGIN_CHAT_TYPE', value: delegationCtx.originChatType });
    }
    if (delegationCtx?.originUserId) {
      hermesEnv.push({ name: 'AGY_BOT_ORIGIN_USER_ID', value: delegationCtx.originUserId });
    }
    serversByName.set('hermes-memory', {
      name: 'hermes-memory',
      command: mcpRunner.command,
      args: [...mcpRunner.args, '--bot-id', bot.id, '--home', homePaths.home],
      env: hermesEnv,
    });

    // 2. Mounted shared pool MCP servers
    for (const name of bot.isolation.mountedSharedMcp) {
      if (name === 'hermes-memory') {
        throw new Error(`Bot "${bot.id}" cannot override reserved MCP server "hermes-memory"`);
      }
      const spec = pool[name];
      if (!spec) {
        throw new Error(`Bot "${bot.id}" mounts missing shared MCP server "${name}"`);
      }
      serversByName.set(name, toAcpMcpEntry(name, spec));
    }

    // 3. Bot-local MCP servers (override if same name)
    for (const [name, spec] of Object.entries(bot.isolation.localMcpServers)) {
      if (name === 'hermes-memory') {
        throw new Error(`Bot "${bot.id}" cannot override reserved MCP server "hermes-memory"`);
      }
      serversByName.set(name, toAcpMcpEntry(name, spec));
    }

    return Array.from(serversByName.values());
  }
}
