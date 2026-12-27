import { spawn } from 'node:child_process';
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
  return args;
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
  const args = buildHeadlessArgs(options);

  return await new Promise<HeadlessJsonResult<T>>((resolve, reject) => {
    const proc = spawn(agyBin, args, {
      cwd: botPaths.workspaceDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeoutMs = options.timeoutMs ?? 120_000;

    const killProc = () => {
      if (proc.exitCode !== null) return;
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 2000);
      killTimer.unref?.();
      proc.once('exit', () => clearTimeout(killTimer));
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', abortListener);
      }
    };

    const abortListener = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killProc();
      reject(createAbortError(options.signal));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killProc();
      reject(new Error(`Headless agy -p timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    if (options.signal) {
      if (options.signal.aborted) {
        abortListener();
        return;
      }
      options.signal.addEventListener('abort', abortListener, { once: true });
    }

    proc.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    proc.on('exit', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const trimmed = stdout.trim();
      if (!trimmed) {
        reject(new Error(`agy -p exited with code ${code} and empty stdout. stderr=${stderr.slice(0, 500)}`));
        return;
      }
      try {
        // agy -p --output-format json prints one JSON object on stdout
        const lastLine = trimmed.split('\n').filter(Boolean).at(-1) ?? trimmed;
        const parsed = JSON.parse(lastLine) as HeadlessJsonResult<T>;
        resolve(parsed);
      } catch (err) {
        reject(
          new Error(
            `Failed to parse agy -p JSON output: ${(err as Error).message}; raw=${trimmed.slice(0, 400)}`,
          ),
        );
      }
    });
  });
}
