import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpNewSessionParams,
  AcpNewSessionResult,
  AcpQuestionParams,
  AcpRequestPermissionParams,
  AcpStreamEvent,
  JsonRpcResponse,
} from './acp-protocol.js';

export interface AcpClientOptions {
  agyBinary: string;
  cwd: string;
  geminiDir?: string;
  appDataDir?: string;
  includeDefaultCustomizations?: boolean;
  sandbox?: boolean;
  addDirs?: string[];
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
}

export type PermissionHandler = (
  params: AcpRequestPermissionParams,
) => Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }>;

export type QuestionHandler = (
  method: string,
  params: AcpQuestionParams,
) => Promise<Record<string, unknown>>;

export interface SessionInteractionHandlers {
  onPermission?: PermissionHandler;
  onQuestion?: QuestionHandler;
}

interface PendingRequestEntry {
  method: string;
  sessionId?: string;
  idleTimeoutMs: number;
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
  pauseCount: number;
}

export class AcpClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startingPromise: Promise<void> | null = null;
  private nextId = 1;
  private buffer = '';
  private stderrTail: string[] = [];
  private readonly pending = new Map<number, PendingRequestEntry>();
  private initialized = false;
  private permissionHandler: PermissionHandler | null = null;
  private questionHandler: QuestionHandler | null = null;
  private readonly sessionHandlers = new Map<string, SessionInteractionHandlers>();
  private static readonly MAX_STDOUT_BUFFER_CHARS = 16 * 1024 * 1024;

  constructor(private readonly options: AcpClientOptions) {
    super();
  }

  get isRunning(): boolean {
    return this.proc !== null && !this.proc.killed && this.proc.exitCode === null;
  }

  get diagnosticStderr(): string {
    return this.stderrTail.join('\n');
  }

  setPermissionHandler(handler: PermissionHandler): void {
    this.permissionHandler = handler;
  }

  setQuestionHandler(handler: QuestionHandler): void {
    this.questionHandler = handler;
  }

  /**
   * Registers per-session permission/question handlers that take precedence over global handlers.
   * Returns an idempotent disposer that only removes this registration if it is still active.
   */
  registerSessionHandlers(sessionId: string, handlers: SessionInteractionHandlers): () => void {
    const entry: SessionInteractionHandlers = { ...handlers };
    this.sessionHandlers.set(sessionId, entry);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.sessionHandlers.get(sessionId) === entry) {
        this.sessionHandlers.delete(sessionId);
      }
    };
  }

  async start(): Promise<void> {
    if (this.proc && this.initialized) return;
    if (this.startingPromise) {
      await this.startingPromise;
      return;
    }

    this.startingPromise = (async () => {
      const args = ['acp'];
      if (this.options.includeDefaultCustomizations === false) {
        args.push('--include-default-customizations=false');
      }
      if (this.options.geminiDir) {
        args.push('--gemini-dir', this.options.geminiDir);
      }
      if (this.options.appDataDir) {
        args.push('--app-data-dir', this.options.appDataDir);
      }
      if (this.options.sandbox) {
        args.push('--sandbox');
      }
      for (const dir of this.options.addDirs ?? []) {
        args.push('--add-dir', dir);
      }

      const proc = spawn(this.options.agyBinary, args, {
        cwd: this.options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...(this.options.env ?? {}) },
      });
      this.proc = proc;
      this.buffer = '';
      this.stderrTail = [];

      const rejectAllPending = (reason: Error) => {
        for (const [, entry] of this.pending) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.reject(reason);
        }
        this.pending.clear();
      };

      proc.stdin.on('error', () => {
        // Ignore EPIPE when child exits mid-write; exit/error handlers reject pending requests
      });
      proc.on('error', (err) => {
        if (this.proc !== proc) return;
        this.proc = null;
        this.initialized = false;
        rejectAllPending(new Error(`agy acp spawn error: ${err.message}`));
      });
      proc.stdout.on('data', (chunk: Buffer) => {
        if (this.proc !== proc) return;
        this.handleStdout(chunk);
      });
      proc.stderr.on('data', (chunk: Buffer) => {
        if (this.proc !== proc) return;
        const lines = chunk.toString('utf8').split('\n').filter(Boolean);
        this.stderrTail.push(...lines);
        if (this.stderrTail.length > 100) {
          this.stderrTail.splice(0, this.stderrTail.length - 100);
        }
      });
      proc.on('exit', (code, signal) => {
        if (this.proc !== proc) return;
        this.proc = null;
        this.initialized = false;
        this.sessionHandlers.clear();
        const reason = new Error(
          `agy acp exited (code=${code}, signal=${signal})${this.stderrTail.length ? `: ${this.stderrTail.slice(-5).join(' | ')}` : ''}`,
        );
        rejectAllPending(reason);
        this.emit('exit', { code, signal });
      });

      try {
        await this.initialize();
      } catch (err) {
        if (this.proc === proc) {
          this.proc = null;
          this.initialized = false;
          this.sessionHandlers.clear();
          rejectAllPending(
            err instanceof Error ? err : new Error(`ACP initialize failed: ${String(err)}`),
          );
        }
        if (proc.exitCode === null) {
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
        }
        throw err;
      }
    })();

    try {
      await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  private async initialize(): Promise<unknown> {
    if (this.initialized) return;
    const result = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'agy-bot', version: '0.1.0' },
    });
    this.initialized = true;
    return result;
  }

  async newSession(params: AcpNewSessionParams): Promise<AcpNewSessionResult> {
    await this.start();
    return (await this.request('session/new', params)) as AcpNewSessionResult;
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: AcpNewSessionParams['mcpServers'],
  ): Promise<AcpNewSessionResult> {
    await this.start();
    return (await this.request('session/load', { sessionId, cwd, mcpServers })) as AcpNewSessionResult;
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    mcpServers: AcpNewSessionParams['mcpServers'],
  ): Promise<AcpNewSessionResult> {
    await this.start();
    return (await this.request('session/resume', { sessionId, cwd, mcpServers })) as AcpNewSessionResult;
  }

  async prompt(
    sessionId: string,
    prompt: AcpContentBlock[],
    timeoutMs = 10 * 60_000,
  ): Promise<{ stopReason?: string; [key: string]: unknown }> {
    await this.start();
    return (await this.request('session/prompt', { sessionId, prompt }, timeoutMs, sessionId)) as {
      stopReason?: string;
    };
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.isRunning) return;
    this.notify('session/cancel', { sessionId });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<{ configOptions?: AcpConfigOption[] }> {
    await this.start();
    return (await this.request('session/set_config_option', { sessionId, configId, value })) as {
      configOptions?: AcpConfigOption[];
    };
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.start();
    await this.request('session/set_mode', { sessionId, modeId });
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    this.initialized = false;
    this.buffer = '';
    this.sessionHandlers.clear();
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error('ACP client stopped'));
    }
    this.pending.clear();
    if (proc.exitCode !== null) return;
    proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2000);
      timer.unref?.();
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.proc?.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    sessionId?: string,
  ): Promise<unknown> {
    const proc = this.proc;
    if (!proc || !proc.stdin.writable) {
      return Promise.reject(new Error(`ACP process is not running (method=${method})`));
    }
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.options.requestTimeoutMs ?? 60_000;
    return new Promise((resolve, reject) => {
      const entry: PendingRequestEntry = {
        method,
        sessionId,
        idleTimeoutMs: effectiveTimeout,
        resolve,
        reject,
        timer: null,
        pauseCount: 0,
      };
      this.pending.set(id, entry);
      this.armPendingTimer(id, entry);
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  private armPendingTimer(id: number, entry: PendingRequestEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.pauseCount > 0 || entry.idleTimeoutMs <= 0) return;

    entry.timer = setTimeout(() => {
      if (!this.pending.has(id)) return;
      this.pending.delete(id);
      if (entry.method === 'session/prompt' && entry.sessionId) {
        this.notify('session/cancel', { sessionId: entry.sessionId });
      }
      entry.reject(new Error(`ACP request timeout after ${entry.idleTimeoutMs}ms: ${entry.method}`));
    }, entry.idleTimeoutMs);
  }

  private touchSessionPending(sessionId: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.sessionId === sessionId && entry.pauseCount === 0) {
        this.armPendingTimer(id, entry);
      }
    }
  }

  private pauseSessionPending(sessionId: string): void {
    for (const [, entry] of this.pending) {
      if (entry.sessionId === sessionId) {
        entry.pauseCount += 1;
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
      }
    }
  }

  private resumeSessionPending(sessionId: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.sessionId === sessionId) {
        entry.pauseCount = Math.max(0, entry.pauseCount - 1);
        if (entry.pauseCount === 0) {
          this.armPendingTimer(id, entry);
        }
      }
    }
  }

  private handleStdout(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    if (this.buffer.length > AcpClient.MAX_STDOUT_BUFFER_CHARS) {
      const lastNewline = this.buffer.lastIndexOf('\n');
      this.buffer = lastNewline === -1 ? '' : this.buffer.slice(lastNewline + 1);
    }
    let idx = this.buffer.indexOf('\n');
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) {
        this.dispatchLine(line);
      }
      idx = this.buffer.indexOf('\n');
    }
  }

  private dispatchLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to our outbound request
    if (typeof msg.id === 'number' && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      const resp = msg as unknown as JsonRpcResponse;
      if (resp.error) {
        entry.reject(new Error(`ACP error (${resp.error.code}): ${resp.error.message}`));
      } else {
        entry.resolve(resp.result);
      }
      return;
    }

    // Incoming request from agent -> client (permission / elicitation)
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      void this.handleAgentRequest(msg.id as number | string, msg.method, msg.params);
      return;
    }

    // Notification (session/update)
    if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
      this.handleSessionUpdate(msg.params as Record<string, unknown>);
    }
  }

  private async handleAgentRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    const sendReply = (result: unknown) => {
      if (this.proc?.stdin.writable) {
        this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
      }
    };
    const sendError = (code: number, message: string) => {
      if (this.proc?.stdin.writable) {
        this.proc.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`,
        );
      }
    };

    const reqSessionId =
      params &&
      typeof params === 'object' &&
      typeof (params as Record<string, unknown>).sessionId === 'string'
        ? ((params as Record<string, unknown>).sessionId as string)
        : undefined;

    try {
      if (method === 'session/request_permission') {
        const permParams = params as AcpRequestPermissionParams;
        const sessionHandler = reqSessionId
          ? this.sessionHandlers.get(reqSessionId)?.onPermission
          : undefined;
        const handler = sessionHandler ?? this.permissionHandler;
        if (handler) {
          if (reqSessionId) this.pauseSessionPending(reqSessionId);
          try {
            const outcome = await handler(permParams);
            sendReply(outcome);
          } finally {
            if (reqSessionId) this.resumeSessionPending(reqSessionId);
          }
          return;
        }
        const firstReject = permParams.options.find((o) => o.kind.startsWith('reject'));
        sendReply(
          firstReject
            ? { outcome: { outcome: 'selected', optionId: firstReject.optionId } }
            : { outcome: { outcome: 'cancelled' } },
        );
        return;
      }

      if (method === 'elicitation/create' || method.includes('question') || method.includes('elicit')) {
        const sessionHandler = reqSessionId
          ? this.sessionHandlers.get(reqSessionId)?.onQuestion
          : undefined;
        const handler = sessionHandler ?? this.questionHandler;
        if (handler) {
          if (reqSessionId) this.pauseSessionPending(reqSessionId);
          try {
            const answer = await handler(method, (params ?? {}) as AcpQuestionParams);
            sendReply(answer);
          } finally {
            if (reqSessionId) this.resumeSessionPending(reqSessionId);
          }
          return;
        }
        sendReply({ action: 'cancel' });
        return;
      }

      sendError(-32601, `Unsupported client method: ${method}`);
    } catch (err) {
      sendError(-32000, err instanceof Error ? err.message : String(err));
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (sessionId) {
      this.touchSessionPending(sessionId);
    }
    const update = (params.update ?? {}) as Record<string, unknown>;
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

    const emitEvent = (evt: AcpStreamEvent) => {
      this.emit('session_update', evt);
    };

    if (kind === 'agent_message_chunk') {
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') {
        emitEvent({ type: 'text_delta', sessionId, text: content.text });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') {
        emitEvent({ type: 'thought_delta', sessionId, text: content.text });
      }
      return;
    }

    if (kind === 'tool_call') {
      emitEvent({
        type: 'tool_call',
        sessionId,
        toolCallId: String(update.toolCallId ?? ''),
        title: String(update.title ?? 'tool'),
        kind: typeof update.kind === 'string' ? update.kind : undefined,
        status: String(update.status ?? 'in_progress'),
        rawInput:
          update.rawInput && typeof update.rawInput === 'object'
            ? (update.rawInput as Record<string, unknown>)
            : undefined,
        locations: Array.isArray(update.locations)
          ? (update.locations as Array<{ path?: string; line?: number }>)
          : undefined,
        content: update.content,
        rawOutput: update.rawOutput,
      });
      return;
    }

    if (kind === 'tool_call_update') {
      emitEvent({
        type: 'tool_call_update',
        sessionId,
        toolCallId: String(update.toolCallId ?? ''),
        title: typeof update.title === 'string' ? update.title : undefined,
        kind: typeof update.kind === 'string' ? update.kind : undefined,
        status: typeof update.status === 'string' ? update.status : undefined,
        rawInput:
          update.rawInput && typeof update.rawInput === 'object'
            ? (update.rawInput as Record<string, unknown>)
            : undefined,
        locations: Array.isArray(update.locations)
          ? (update.locations as Array<{ path?: string; line?: number }>)
          : undefined,
        content: update.content,
        rawOutput: update.rawOutput,
      });
      return;
    }

    if (kind === 'config_options_update' && Array.isArray(update.configOptions)) {
      emitEvent({
        type: 'config_options_update',
        sessionId,
        configOptions: update.configOptions as AcpConfigOption[],
      });
      return;
    }

    if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
      emitEvent({
        type: 'mode_update',
        sessionId,
        currentModeId: update.currentModeId,
      });
      return;
    }

    emitEvent({ type: 'raw_update', sessionId, update });
  }
}
