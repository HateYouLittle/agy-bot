import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { BotRegistry } from '../bots/bot-registry.js';
import { WorkspaceSync, type AcpMcpServerEntry } from '../bots/workspace-sync.js';
import { detectAgyBinary, getBotPaths } from '../config/paths.js';
import { loadGlobalConfig, reloadHomeEnv } from '../config/store.js';
import { composeSystemPromptAppend } from './prompt-composer.js';

export interface AcpProxyTransformContext {
  workspaceDir: string;
  allowedDirs?: string[];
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

const MAX_PROXY_BUFFER_BYTES = 16 * 1024 * 1024;

function resolveRealPathBestEffort(targetPath: string): string {
  const normalized = resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = normalized;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return normalized;
    missingSegments.unshift(relative(parent, cursor));
    cursor = parent;
  }
  try {
    const realBase = realpathSync(cursor);
    return missingSegments.length > 0 ? resolve(realBase, ...missingSegments) : realBase;
  } catch {
    return normalized;
  }
}

function isPathWithinAllowedDirs(
  candidate: string,
  allowedDirs: string[],
  workspaceDir?: string,
): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const lexicalCandidate =
    !isAbsolute(trimmed) && workspaceDir ? resolve(workspaceDir, trimmed) : resolve(trimmed);
  const resolvedCandidate = resolveRealPathBestEffort(lexicalCandidate);
  for (const dir of allowedDirs) {
    if (!dir || !dir.trim()) continue;
    const resolvedBase = resolveRealPathBestEffort(dir);
    const rel = relative(resolvedBase, resolvedCandidate);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function mergeMcpServers(
  baseServers: AcpMcpServerEntry[],
  clientServers: unknown,
): AcpMcpServerEntry[] {
  const merged: AcpMcpServerEntry[] = [];
  const seenNames = new Set<string>();

  // Built-in servers (especially hermes-memory) take priority and cannot be overridden by client
  for (const spec of baseServers) {
    if (spec?.name && !seenNames.has(spec.name)) {
      merged.push(spec);
      seenNames.add(spec.name);
    }
  }

  if (Array.isArray(clientServers)) {
    for (const item of clientServers) {
      if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
        const spec = item as AcpMcpServerEntry;
        if (spec.name && !seenNames.has(spec.name)) {
          merged.push(spec);
          seenNames.add(spec.name);
        }
      }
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

  const allowedDirs = [ctx.workspaceDir, ...(ctx.allowedDirs ?? [])];
  if (
    typeof rawParams.cwd !== 'string' ||
    !isPathWithinAllowedDirs(rawParams.cwd, allowedDirs, ctx.workspaceDir)
  ) {
    rawParams.cwd = ctx.workspaceDir;
  } else if (!isAbsolute(rawParams.cwd.trim())) {
    rawParams.cwd = resolve(ctx.workspaceDir, rawParams.cwd.trim());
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
  const allowedDirs = [paths.workspaceDir, workspaceDir, ...bot.runtime.extraDirs];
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

  child.stdin.on('error', () => {
    // Ignore EPIPE when child exits while forwarding client input
  });

  // Forward child stdout directly to client stdout without mutating framing
  child.stdout.pipe(output);
  child.stderr.pipe(errOut);

  // Line-buffered NDJSON intercept on client -> child stdin
  let decoder = new StringDecoder('utf8');
  let pendingBuf = '';
  const writeToChild = (payload: string) => {
    if (child.stdin && child.stdin.writable) {
      child.stdin.write(payload);
    }
  };

  const forwardLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const transformed = transformClientAcpMessage(parsed, {
        workspaceDir,
        allowedDirs,
        mcpServers,
        systemPromptAppend,
      });
      writeToChild(`${JSON.stringify(transformed)}\n`);
    } catch {
      // Preserve non-JSON lines verbatim
      writeToChild(`${line}\n`);
    }
  };

  const onInputData = (chunk: Buffer | string) => {
    pendingBuf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (Buffer.byteLength(pendingBuf, 'utf8') > MAX_PROXY_BUFFER_BYTES) {
      errOut.write(
        `[agy-bot acp-proxy] Input buffer exceeded ${MAX_PROXY_BUFFER_BYTES} bytes; dropping oversized frame\n`,
      );
      pendingBuf = '';
      decoder = new StringDecoder('utf8');
      return;
    }
    let nl = pendingBuf.indexOf('\n');
    while (nl !== -1) {
      const line = pendingBuf.slice(0, nl);
      pendingBuf = pendingBuf.slice(nl + 1);
      forwardLine(line);
      nl = pendingBuf.indexOf('\n');
    }
  };

  const onInputEnd = () => {
    pendingBuf += decoder.end();
    if (pendingBuf.trim()) {
      forwardLine(pendingBuf);
      pendingBuf = '';
    }
    child.stdin?.end();
  };

  let forceKillTimer: NodeJS.Timeout | null = null;
  const forwardSignal = (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
        // ignore if already exited
      }
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore if already exited
            }
          }
        }, 3000);
        forceKillTimer.unref?.();
      }
    }
  };
  const onSigInt = () => forwardSignal('SIGINT');
  const onSigTerm = () => forwardSignal('SIGTERM');

  const cleanup = () => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    input.off('data', onInputData);
    input.off('end', onInputEnd);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  input.on('data', onInputData);
  input.on('end', onInputEnd);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  return await new Promise<number>((resolve, reject) => {
    child.once('error', (err) => {
      cleanup();
      reject(err);
    });
    child.once('close', (code, signal) => {
      cleanup();
      if (signal) {
        resolve(1);
        return;
      }
      resolve(code ?? 0);
    });
  });
}
