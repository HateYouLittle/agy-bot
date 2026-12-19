import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { BotRegistry } from '../bots/bot-registry.js';
import { WorkspaceSync, type AcpMcpServerEntry } from '../bots/workspace-sync.js';
import { detectAgyBinary, getBotPaths } from '../config/paths.js';
import { loadGlobalConfig, reloadHomeEnv } from '../config/store.js';
import { composeSystemPromptAppend } from './prompt-composer.js';

export interface AcpProxyTransformContext {
  workspaceDir: string;
  mcpServers: AcpMcpServerEntry[];
  systemPromptAppend?: string;
}

export interface RunBotAcpProxyOptions {
  botId: string;
  customHome?: string;
  cwdOverride?: string;
  injectSystemPrompt?: boolean;
  /** Override spawned command & args (primarily for unit testing with mock ACP backends). */
  spawnOverride?: { command: string; args: string[] };
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
}

function mergeMcpServers(
  baseServers: AcpMcpServerEntry[],
  clientServers: unknown,
): AcpMcpServerEntry[] {
  const merged: AcpMcpServerEntry[] = [];
  const seenNames = new Set<string>();

  if (Array.isArray(clientServers)) {
    for (const item of clientServers) {
      if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
        const spec = item as AcpMcpServerEntry;
        merged.push(spec);
        seenNames.add(spec.name);
      }
    }
  }

  for (const spec of baseServers) {
    if (!seenNames.has(spec.name)) {
      merged.push(spec);
      seenNames.add(spec.name);
    }
  }

  return merged;
}

/**
 * Pure JSON-RPC message transformer for client -> agy acp traffic.
 * Injects the bot's isolated workspace, hermes-memory MCP servers, and SOUL/USER/MEMORY system prompt
 * while keeping all other ACP traffic 100% transparent.
 */
export function transformClientAcpMessage(
  msg: Record<string, unknown>,
  ctx: AcpProxyTransformContext,
): Record<string, unknown> {
  const method = typeof msg.method === 'string' ? msg.method : '';
  if (method !== 'session/new' && method !== 'session/load' && method !== 'session/resume') {
    return msg;
  }

  const rawParams =
    msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? ({ ...(msg.params as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  if (!rawParams.cwd || typeof rawParams.cwd !== 'string') {
    rawParams.cwd = ctx.workspaceDir;
  }

  rawParams.mcpServers = mergeMcpServers(ctx.mcpServers, rawParams.mcpServers);

  if (method === 'session/new' && ctx.systemPromptAppend?.trim()) {
    const existingMeta =
      rawParams._meta && typeof rawParams._meta === 'object' && !Array.isArray(rawParams._meta)
        ? ({ ...(rawParams._meta as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    const existingAgy =
      existingMeta.antigravity &&
      typeof existingMeta.antigravity === 'object' &&
      !Array.isArray(existingMeta.antigravity)
        ? ({ ...(existingMeta.antigravity as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    const existingPrompt =
      existingAgy.systemPrompt &&
      typeof existingAgy.systemPrompt === 'object' &&
      !Array.isArray(existingAgy.systemPrompt)
        ? ({ ...(existingAgy.systemPrompt as Record<string, unknown>) } as Record<string, unknown>)
        : {};

    const clientAppend =
      typeof existingPrompt.append === 'string' ? existingPrompt.append.trim() : '';
    const combinedAppend = clientAppend
      ? `${ctx.systemPromptAppend.trim()}\n\n---\n\n${clientAppend}`
      : ctx.systemPromptAppend.trim();

    rawParams._meta = {
      ...existingMeta,
      antigravity: {
        ...existingAgy,
        systemPrompt: {
          ...existingPrompt,
          append: combinedAppend,
        },
      },
    };
  }

  return {
    ...msg,
    params: rawParams,
  };
}

export async function runBotAcpProxy(options: RunBotAcpProxyOptions): Promise<number> {
  reloadHomeEnv(options.customHome);
  const globalConfig = loadGlobalConfig(options.customHome);
  const registry = new BotRegistry(options.customHome);
  const bot = registry.getBot(options.botId);
  const paths = getBotPaths(options.botId, options.customHome);
  const wsSync = new WorkspaceSync(options.customHome);
  wsSync.syncBotWorkspace(bot);

  const controlUrl = globalConfig.controlPlane.enabled
    ? `http://${globalConfig.controlPlane.host}:${globalConfig.controlPlane.port}`
    : undefined;

  const mcpServers = wsSync.buildAcpMcpServers(bot, {
    controlUrl,
    controlToken: globalConfig.controlPlane.token,
  });

  const workspaceDir = options.cwdOverride?.trim() || paths.workspaceDir;
  const systemPromptAppend =
    options.injectSystemPrompt === false
      ? undefined
      : composeSystemPromptAppend(options.botId, {
          customHome: options.customHome,
          extraSection:
            '# ACP Proxy Mode\nYou are connected via `agy-bot acp-proxy` to a desktop/IDE ACP client while sharing the exact same workspace, SOUL/USER/MEMORY, skills, and `hermes-memory` database as your IM channels.',
        });

  let command: string;
  let args: string[];
  if (options.spawnOverride) {
    command = options.spawnOverride.command;
    args = options.spawnOverride.args;
  } else {
    command = detectAgyBinary(globalConfig.agyBinary);
    args = ['acp'];
    if (bot.isolation.includeDefaultCustomizations === false) {
      args.push('--include-default-customizations=false');
    }
    if (bot.isolation.shieldHostGeminiConfig) {
      args.push('--gemini-dir', paths.geminiIsolatedDir);
    } else {
      args.push('--app-data-dir', join(paths.geminiIsolatedDir, 'antigravity-cli'));
    }
    if (bot.runtime.sandbox) {
      args.push('--sandbox');
    }
    for (const dir of bot.runtime.extraDirs) {
      args.push('--add-dir', dir);
    }
  }

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errOut = options.errorOutput ?? process.stderr;

  errOut.write(
    `[agy-bot acp-proxy] Starting shared-brain ACP proxy for bot "${bot.id}" (cwd=${workspaceDir}, mcp=${mcpServers.map((m) => m.name).join(',') || 'none'})\n`,
  );

  const child: ChildProcess = spawn(command, args, {
    cwd: workspaceDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });

  if (!child.stdin || !child.stdout || !child.stderr) {
    throw new Error('Failed to open stdio pipes for agy acp child process');
  }

  // Forward child stdout directly to client stdout without mutating framing
  child.stdout.pipe(output);
  child.stderr.pipe(errOut);

  // Line-buffered NDJSON intercept on client -> child stdin
  let pendingBuf = '';
  const forwardLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const transformed = transformClientAcpMessage(parsed, {
        workspaceDir,
        mcpServers,
        systemPromptAppend,
      });
      child.stdin!.write(`${JSON.stringify(transformed)}\n`);
    } catch {
      // Preserve non-JSON lines verbatim
      child.stdin!.write(`${line}\n`);
    }
  };

  const onInputData = (chunk: Buffer | string) => {
    pendingBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl = pendingBuf.indexOf('\n');
    while (nl !== -1) {
      const line = pendingBuf.slice(0, nl);
      pendingBuf = pendingBuf.slice(nl + 1);
      forwardLine(line);
      nl = pendingBuf.indexOf('\n');
    }
  };

  const onInputEnd = () => {
    if (pendingBuf.trim()) {
      forwardLine(pendingBuf);
      pendingBuf = '';
    }
    child.stdin?.end();
  };

  input.on('data', onInputData);
  input.on('end', onInputEnd);

  return await new Promise<number>((resolve, reject) => {
    child.once('error', (err) => {
      input.off('data', onInputData);
      input.off('end', onInputEnd);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      input.off('data', onInputData);
      input.off('end', onInputEnd);
      if (signal) {
        resolve(1);
        return;
      }
      resolve(code ?? 0);
    });
  });
}
