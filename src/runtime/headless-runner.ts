import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { BotRegistry } from '../bots/bot-registry.js';
import { detectAgyBinary, getBotPaths } from '../config/paths.js';
import { loadGlobalConfig } from '../config/store.js';

export interface HeadlessJsonResult<T = unknown> {
  conversation_id: string;
  status: string;
  response: string;
  error?: string;
  duration_seconds?: number;
  structured_output?: T;
}

export interface RunHeadlessOptions {
  botId: string;
  prompt: string;
  jsonSchema?: Record<string, unknown>;
  model?: string;
  mode?: 'plan' | 'accept-edits' | 'auto';
  skipPermissions?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  customHome?: string;
  /** @deprecated ACP-only flags; ignored by `agy -p` which rejects them with exit code 2. */
  geminiDir?: string;
  /** @deprecated ACP-only flags; ignored by `agy -p` which rejects them with exit code 2. */
  appDataDir?: string;
  /** @deprecated ACP-only flags; ignored by `agy -p` which rejects them with exit code 2. */
  includeDefaultCustomizations?: boolean;
  sandbox?: boolean;
  extraDirs?: string[];
}

const MAX_HEADLESS_BUFFER_BYTES = 2 * 1024 * 1024;

function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && proc.pid) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // fall back to direct child kill
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // ignore if already exited
  }
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Headless agy -p aborted');
  err.name = 'AbortError';
  return err;
}

export function buildHeadlessArgs(options: RunHeadlessOptions): string[] {
  const args = [
    '-p',
    options.prompt,
    '--output-format',
    'json',
    '--disable-slash-commands',
  ];
  const effectiveMode = options.mode ?? (options.skipPermissions ? 'accept-edits' : 'plan');
  if (effectiveMode) {
    args.push('--mode', effectiveMode);
  }
  if (options.skipPermissions) {
    args.push('--dangerously-skip-permissions');
  }
  if (options.model) {
    args.push('--model', options.model);
  }
  if (options.jsonSchema) {
    args.push('--json-schema', JSON.stringify(options.jsonSchema));
  }
  // Note: `agy -p` (print mode) does not accept ACP-only isolation flags
  // (`--include-default-customizations`, `--gemini-dir`, `--app-data-dir`);
  // passing them causes `agy` to exit with code 2 ("flags provided but not defined").
  if (options.sandbox) {
    args.push('--sandbox');
  }
  for (const dir of options.extraDirs ?? []) {
    if (dir) {
      args.push('--add-dir', dir);
    }
  }
  return args;
}

function tryParseHeadlessJson<T>(raw: string): HeadlessJsonResult<T> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as HeadlessJsonResult<T>;
    }
  } catch {
    // try trailing line below
  }
  const lastLine = trimmed.split('\n').filter(Boolean).at(-1);
  if (lastLine && lastLine !== trimmed) {
    try {
      const parsed = JSON.parse(lastLine) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as HeadlessJsonResult<T>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function runHeadlessStructured<T = unknown>(
  options: RunHeadlessOptions,
): Promise<HeadlessJsonResult<T>> {
  if (options.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  const globalConfig = loadGlobalConfig(options.customHome);
  const agyBin = detectAgyBinary(globalConfig.agyBinary);
  const botPaths = getBotPaths(options.botId, options.customHome);

  let effectiveOptions: RunHeadlessOptions = options;
  try {
    const bot = new BotRegistry(options.customHome).getBot(options.botId);
    effectiveOptions = {
      ...options,
      sandbox: options.sandbox ?? bot.runtime.sandbox,
      extraDirs: options.extraDirs ?? bot.runtime.extraDirs,
    };
  } catch {
    // Allow running without a persisted bot.json (e.g., standalone tests)
  }

  const args = buildHeadlessArgs(effectiveOptions);

  return await new Promise<HeadlessJsonResult<T>>((resolve, reject) => {
    const proc = spawn(agyBin, args, {
      cwd: botPaths.workspaceDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const killProcTree = () => {
      if (proc.exitCode !== null) return;
      killProcessTree(proc, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (proc.exitCode === null) {
          killProcessTree(proc, 'SIGKILL');
        }
      }, 2000);
      killTimer.unref?.();
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (effectiveOptions.signal) {
        effectiveOptions.signal.removeEventListener('abort', abortListener);
      }
    };

    const finishResolve = (val: HeadlessJsonResult<T>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const abortListener = () => {
      if (settled) return;
      killProcTree();
      finishReject(createAbortError(effectiveOptions.signal));
    };

    const timeoutMs = effectiveOptions.timeoutMs ?? 120_000;
    const timer = setTimeout(() => {
      killProcTree();
      finishReject(new Error(`Headless agy -p timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    if (effectiveOptions.signal) {
      if (effectiveOptions.signal.aborted) {
        abortListener();
        return;
      }
      effectiveOptions.signal.addEventListener('abort', abortListener, { once: true });
    }

    proc.stdout.on('data', (chunk: Buffer) => {
      if (stdoutTruncated) return;
      const remaining = MAX_HEADLESS_BUFFER_BYTES - stdoutBytes;
      if (chunk.length <= remaining) {
        stdoutBytes += chunk.length;
        stdout += stdoutDecoder.write(chunk);
      } else {
        if (remaining > 0) {
          stdoutBytes += remaining;
          stdout += stdoutDecoder.write(chunk.subarray(0, remaining));
        }
        stdout += stdoutDecoder.end();
        stdoutTruncated = true;
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderrTruncated) return;
      const remaining = MAX_HEADLESS_BUFFER_BYTES - stderrBytes;
      if (chunk.length <= remaining) {
        stderrBytes += chunk.length;
        stderr += stderrDecoder.write(chunk);
      } else {
        if (remaining > 0) {
          stderrBytes += remaining;
          stderr += stderrDecoder.write(chunk.subarray(0, remaining));
        }
        stderr += `${stderrDecoder.end()}\n... [stderr truncated at ${MAX_HEADLESS_BUFFER_BYTES} bytes]`;
        stderrTruncated = true;
      }
    });

    proc.on('error', (err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)));
    });

    proc.on('close', (code, signal) => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (!stdoutTruncated) stdout += stdoutDecoder.end();
      if (!stderrTruncated) stderr += stderrDecoder.end();
      if (settled) return;

      const trimmed = stdout.trim();
      const parsed = tryParseHeadlessJson<T>(trimmed);

      if (code !== 0 || signal) {
        if (parsed && parsed.status === 'SUCCESS') {
          finishResolve(parsed);
          return;
        }
        const detail =
          parsed?.error ||
          stderr.trim().slice(0, 500) ||
          trimmed.slice(0, 400);
        finishReject(
          new Error(
            `agy -p failed (code=${code}, signal=${signal})${stdoutTruncated ? ' [stdout truncated]' : ''}${detail ? `: ${detail}` : ''}`,
          ),
        );
        return;
      }

      if (!trimmed) {
        finishReject(
          new Error(`agy -p exited with code ${code} and empty stdout. stderr=${stderr.slice(0, 500)}`),
        );
        return;
      }

      if (!parsed) {
        finishReject(
          new Error(
            `Failed to parse agy -p JSON output${stdoutTruncated ? ' (stdout exceeded 2MB cap and was truncated)' : ''}; raw=${trimmed.slice(0, 400)}`,
          ),
        );
        return;
      }

      finishResolve(parsed);
    });
  });
}
