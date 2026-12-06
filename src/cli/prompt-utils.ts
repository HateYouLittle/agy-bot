import { createInterface, type Interface } from 'node:readline/promises';

export type CancelReason = 'SIGINT' | 'ESC';

/**
 * Interactive CLI cancellation error thrown when the user presses Esc or Ctrl+C.
 */
export class UserCancelledError extends Error {
  readonly reason: CancelReason;

  constructor(reason: CancelReason = 'SIGINT', message?: string) {
    super(message ?? (reason === 'ESC' ? '已按 Esc 取消操作' : '已按 Ctrl+C 取消操作'));
    this.name = 'UserCancelledError';
    this.reason = reason;
  }
}

export function isUserCancelledError(err: unknown): err is UserCancelledError {
  return (
    err instanceof UserCancelledError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { name?: unknown }).name === 'UserCancelledError')
  );
}

export interface CancelWatcherOptions {
  stdin?: {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
    resume?: () => void;
    pause?: () => void;
    on: (event: 'data', listener: (chunk: Buffer | string) => void) => void;
    off: (event: 'data', listener: (chunk: Buffer | string) => void) => void;
  };
  sigintTarget?: {
    on: (event: 'SIGINT', listener: () => void) => void;
    off: (event: 'SIGINT', listener: () => void) => void;
  };
  onCancel: (reason: CancelReason) => void;
}

/**
 * Watches for Ctrl+C (SIGINT) and bare Esc key presses during async waits (e.g. QR polling).
 * Returns an idempotent disposer that removes listeners and restores TTY raw mode.
 */
export function watchCancelKeys(options: CancelWatcherOptions): () => void {
  const stdin = options.stdin ?? process.stdin;
  const sigintTarget = options.sigintTarget ?? process;

  let disposed = false;
  let triggered = false;
  let ttyAttached = false;
  const wasRaw = Boolean(stdin.isRaw);

  const onData = (chunk: Buffer | string) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (str === '\u0003') {
      trigger('SIGINT');
    } else if (str === '\u001b') {
      trigger('ESC');
    }
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    sigintTarget.off('SIGINT', onSigint);
    if (ttyAttached) {
      stdin.off('data', onData);
      try {
        stdin.setRawMode?.(wasRaw);
      } catch {
        // ignore if stdin is already closed
      }
      try {
        stdin.pause?.();
      } catch {
        // ignore if pause unavailable
      }
    }
  };

  const trigger = (reason: CancelReason) => {
    if (triggered) return;
    triggered = true;
    cleanup();
    options.onCancel(reason);
  };

  const onSigint = () => {
    trigger('SIGINT');
  };

  sigintTarget.on('SIGINT', onSigint);

  if (stdin.isTTY) {
    ttyAttached = true;
    try {
      stdin.setRawMode?.(true);
      stdin.resume?.();
    } catch {
      // ignore if TTY mode switch fails
    }
    stdin.on('data', onData);
  }

  return cleanup;
}

export function formatPromptLabel(label: string, defaultValue?: string): string {
  const suffix = defaultValue !== undefined ? ` [${defaultValue}]` : '';
  return `${label}${suffix}: `;
}

/**
 * Prompts for a single line of text with Esc and Ctrl+C cancellation support.
 */
export async function promptText(
  label: string,
  defaultValue?: string,
  existingRl?: Interface,
): Promise<string> {
  const rl = existingRl ?? createInterface({ input: process.stdin, output: process.stdout });
  const ownRl = !existingRl;
  const ac = new AbortController();
  let cancelReason: CancelReason | null = null;

  const triggerCancel = (reason: CancelReason) => {
    if (cancelReason !== null) return;
    cancelReason = reason;
    ac.abort();
  };

  const onSigint = () => triggerCancel('SIGINT');
  const onData = (chunk: Buffer | string) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (str === '\u0003') {
      triggerCancel('SIGINT');
    } else if (str === '\u001b') {
      triggerCancel('ESC');
    }
  };

  rl.on('SIGINT', onSigint);
  process.on('SIGINT', onSigint);
  if (process.stdin.isTTY) {
    process.stdin.on('data', onData);
  }

  try {
    const answer = (await rl.question(formatPromptLabel(label, defaultValue), { signal: ac.signal })).trim();
    return answer || defaultValue || '';
  } catch (err) {
    if (cancelReason !== null) {
      throw new UserCancelledError(cancelReason);
    }
    throw err;
  } finally {
    rl.off('SIGINT', onSigint);
    process.off('SIGINT', onSigint);
    if (process.stdin.isTTY) {
      process.stdin.off('data', onData);
    }
    if (ownRl) {
      rl.close();
    }
  }
}

/**
 * Prompts for a masked secret line with Esc and Ctrl+C cancellation support.
 */
export async function promptSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ac = new AbortController();
    let cancelReason: CancelReason | null = null;
    const onSigint = () => {
      if (cancelReason !== null) return;
      cancelReason = 'SIGINT';
      ac.abort();
    };
    rl.on('SIGINT', onSigint);
    process.on('SIGINT', onSigint);
    try {
      return (await rl.question(question, { signal: ac.signal })).trim();
    } catch (err) {
      if (cancelReason !== null) {
        throw new UserCancelledError(cancelReason);
      }
      throw err;
    } finally {
      rl.off('SIGINT', onSigint);
      process.off('SIGINT', onSigint);
      rl.close();
    }
  }

  return await new Promise<string>((resolve, reject) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();

    let value = '';
    let settled = false;

    const cleanup = () => {
      stdin.off('data', onData);
      process.off('SIGINT', onSigint);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // ignore
      }
      try {
        stdin.pause();
      } catch {
        // ignore
      }
    };

    const cancel = (reason: CancelReason) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new UserCancelledError(reason));
    };

    const onSigint = () => cancel('SIGINT');

    const onData = (buf: Buffer) => {
      const ch = buf.toString('utf8');
      if (ch === '\r' || ch === '\n') {
        if (settled) return;
        settled = true;
        cleanup();
        process.stdout.write('\n');
        resolve(value.trim());
      } else if (ch === '\u0003') {
        cancel('SIGINT');
      } else if (ch === '\u001b') {
        cancel('ESC');
      } else if (ch.startsWith('\u001b')) {
        // Ignore ANSI escape sequences (e.g. arrow keys)
      } else if (ch === '\u007f' || ch === '\b') {
        if (value.length > 0) {
          value = value.slice(0, -1);
          process.stdout.write('\b \b');
        }
      } else {
        value += ch;
        process.stdout.write('*'.repeat(ch.length));
      }
    };

    process.on('SIGINT', onSigint);
    stdin.on('data', onData);
  });
}
