import {
  rejectedProviderResponse,
  WeixinApiError,
  weixinMessageId,
  type WeixinApi,
  type WeixinMessage,
} from './weixin-api.js';
import type { WeixinChannelStateStore } from './weixin-state.js';

export const WEIXIN_START_RETRY_DELAYS_MS = Object.freeze([250, 1_000, 3_000] as const);
export const WEIXIN_RECONNECT_DELAYS_MS = Object.freeze([2_000, 4_000, 8_000, 15_000, 30_000] as const);

export interface WeixinPollerStatus {
  connected: boolean;
  state: string;
  lastError: string | null;
}

export interface WeixinPollerOptions {
  api: Pick<WeixinApi, 'notifyStart' | 'notifyStop' | 'getUpdates'>;
  baseUrl: string;
  token: string;
  state: WeixinChannelStateStore;
  onMessage: (message: WeixinMessage) => Promise<boolean | void> | boolean | void;
  onLog?: (message: string) => void;
  logger?: { warn?: (message: string) => void; info?: (message: string) => void };
  startRetryDelaysMs?: readonly number[];
  reconnectDelaysMs?: readonly number[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function orderWeixinMessages(messages: unknown): WeixinMessage[] {
  if (!Array.isArray(messages)) return [];
  const list = messages as WeixinMessage[];
  if (list.length < 2) return list;
  const orderField = (['seq', 'create_time_ms'] as const).find((field) =>
    list.every((message) => {
      const value = (message as Record<string, unknown> | null | undefined)?.[field];
      return (
        (typeof value === 'number' && Number.isFinite(value)) ||
        (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
      );
    }),
  );
  if (!orderField) return list;
  return list
    .map((message, index) => ({
      message,
      index,
      order: Number((message as Record<string, unknown>)[orderField]),
    }))
    .sort((left, right) => left.order - right.order || left.index - right.index)
    .map(({ message }) => message);
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException('The operation was aborted', 'AbortError');
}

export function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function redact(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join('***');
}

function isRetryableStartError(error: unknown): boolean {
  if (!(error instanceof WeixinApiError)) return false;
  if (error.code === 'network-error' || error.code === 'timeout') return true;
  return (
    error.code === 'http-error' &&
    (error.status === 408 ||
      error.status === 425 ||
      error.status === 429 ||
      (error.status !== undefined && error.status >= 500))
  );
}

function isStaleTokenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { code?: unknown; providerCode?: unknown };
  return rec.code === 'stale-token' || String(rec.providerCode ?? '') === '-14';
}

const STALE_TOKEN_MESSAGE = '微信登录凭据已失效（-14），请重新执行终端扫码绑定';
const MAX_POISON_MESSAGE_RETRIES = 3;
const MAX_TRACKED_FAILED_MESSAGES = 200;

export class WeixinPoller {
  private readonly api: WeixinPollerOptions['api'];
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly state: WeixinChannelStateStore;
  private readonly onMessage: WeixinPollerOptions['onMessage'];
  private readonly onLog: (message: string) => void;
  private readonly loggerWarn?: (message: string) => void;
  private readonly startRetryDelaysMs: readonly number[];
  private readonly reconnectDelaysMs: readonly number[];
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private readonly messageFailureCounts = new Map<string, number>();
  private started = false;
  private status: WeixinPollerStatus = {
    connected: false,
    state: 'idle',
    lastError: null,
  };

  constructor(options: WeixinPollerOptions) {
    this.api = options.api;
    this.baseUrl = options.baseUrl;
    this.token = options.token;
    this.state = options.state;
    this.onMessage = options.onMessage;
    this.onLog = options.onLog ?? (() => {});
    this.loggerWarn = options.logger?.warn;
    this.startRetryDelaysMs = options.startRetryDelaysMs ?? WEIXIN_START_RETRY_DELAYS_MS;
    this.reconnectDelaysMs = options.reconnectDelaysMs ?? WEIXIN_RECONNECT_DELAYS_MS;
    this.sleep = options.sleep ?? delayWithAbort;
  }

  getStatus(): WeixinPollerStatus {
    return { ...this.status };
  }

  private log(level: 'info' | 'warn', message: string): void {
    const safe = redact(message, this.token);
    if (level === 'warn') {
      if (this.loggerWarn) this.loggerWarn(safe);
      else this.onLog(safe);
    } else {
      this.onLog(safe);
    }
  }

  async start(): Promise<void> {
    if (this.abortController) return;
    this.started = true;
    const controller = new AbortController();
    this.abortController = controller;
    this.status = { connected: false, state: 'connecting', lastError: null };

    const startResult = await this.notifyStartWithRetry(controller.signal);
    if (startResult === 'stale') {
      if (this.abortController === controller) {
        this.abortController = null;
        this.started = false;
      }
      return;
    }
    if (controller.signal.aborted || this.abortController !== controller) {
      if (this.abortController === controller) {
        this.abortController = null;
        this.started = false;
        this.status = { connected: false, state: 'stopped', lastError: null };
      }
      return;
    }
    if (startResult === 'ready') {
      this.status = { connected: true, state: 'connected', lastError: null };
    }
    // Even when notifyStart failed transiently, keep long-polling so the poller self-heals.
    const loop = this.runLoop(controller)
      .catch((error) => {
        if (controller.signal.aborted || this.abortController !== controller) return;
        const message = error instanceof Error ? error.message : String(error);
        this.status = {
          connected: false,
          state: 'reconnecting',
          lastError: redact(message, this.token),
        };
        this.log('warn', `[weixin] poller loop failed: ${message}`);
      })
      .finally(() => {
        if (this.loopPromise === loop) {
          this.loopPromise = null;
        }
      });
    this.loopPromise = loop;
  }

  private async notifyStartWithRetry(
    signal: AbortSignal,
  ): Promise<'ready' | 'stale' | 'failed'> {
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) return 'failed';
      try {
        await this.api.notifyStart({
          baseUrl: this.baseUrl,
          token: this.token,
          signal,
        });
        return 'ready';
      } catch (error) {
        if (signal.aborted) return 'failed';
        if (isStaleTokenError(error)) {
          this.status = { connected: false, state: 'stale-token', lastError: STALE_TOKEN_MESSAGE };
          this.log('warn', `[weixin] ${STALE_TOKEN_MESSAGE}`);
          return 'stale';
        }
        const wait = this.startRetryDelaysMs[attempt];
        if (wait === undefined || !isRetryableStartError(error)) {
          const msg = error instanceof Error ? error.message : String(error);
          this.status = {
            connected: false,
            state: 'reconnecting',
            lastError: redact(msg, this.token),
          };
          this.log('warn', `[weixin] notifyStart failed: ${msg}`);
          return 'failed';
        }
        this.log(
          'warn',
          `[weixin] notifyStart transient failure, retrying in ${wait}ms: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        try {
          await this.sleep(wait, signal);
        } catch {
          return 'failed';
        }
      }
    }
  }

  private async runLoop(controller: AbortController): Promise<void> {
    const { signal } = controller;
    let consecutiveFailures = 0;
    while (!signal.aborted) {
      try {
        const response = await this.api.getUpdates({
          baseUrl: this.baseUrl,
          token: this.token,
          getUpdatesBuf: this.state.getUpdatesBuf(),
          signal,
        });
        if (signal.aborted) return;

        const providerCode = rejectedProviderResponse(response, ['errcode', 'ret']);
        if (providerCode) {
          if (providerCode === '-14') {
            throw new WeixinApiError('stale-token', STALE_TOKEN_MESSAGE, {
              providerCode: '-14',
            });
          }
          throw new WeixinApiError('updates-rejected', '微信消息同步请求被拒绝。', {
            providerCode,
          });
        }

        consecutiveFailures = 0;
        this.status = { connected: true, state: 'connected', lastError: null };

        const messages = orderWeixinMessages(response?.msgs);
        let hasRetryableMessageError = false;
        for (const message of messages) {
          if (signal.aborted) return;
          if (!message || typeof message !== 'object') continue;
          if (message.message_type === 2) continue;
          const id = weixinMessageId(message);
          if (id && this.state.hasSeenMessage(id)) continue;

          try {
            const handled = await this.onMessage(message);
            if (id) {
              this.messageFailureCounts.delete(id);
              if (handled !== false) {
                await this.state.markSeenMessage(id);
              }
            }
          } catch (msgError) {
            if (signal.aborted) return;
            const errText = msgError instanceof Error ? msgError.message : String(msgError);
            this.log('warn', `[weixin] onMessage failed for ${id ?? 'unknown'}: ${errText}`);
            if (id) {
              const failures = (this.messageFailureCounts.get(id) ?? 0) + 1;
              if (failures >= MAX_POISON_MESSAGE_RETRIES) {
                this.messageFailureCounts.delete(id);
                await this.state.markSeenMessage(id);
                this.log(
                  'warn',
                  `[weixin] skipping poison message ${id} after ${failures} consecutive failures`,
                );
              } else {
                this.messageFailureCounts.delete(id);
                this.messageFailureCounts.set(id, failures);
                while (this.messageFailureCounts.size > MAX_TRACKED_FAILED_MESSAGES) {
                  const oldest = this.messageFailureCounts.keys().next().value;
                  if (oldest === undefined) break;
                  this.messageFailureCounts.delete(oldest);
                }
                hasRetryableMessageError = true;
              }
            } else {
              const noIdKey = '__no_id__';
              const failures = (this.messageFailureCounts.get(noIdKey) ?? 0) + 1;
              if (failures >= MAX_POISON_MESSAGE_RETRIES) {
                this.messageFailureCounts.delete(noIdKey);
                this.log(
                  'warn',
                  `[weixin] skipping unidentifiable poison message after ${failures} consecutive failures`,
                );
              } else {
                this.messageFailureCounts.set(noIdKey, failures);
                hasRetryableMessageError = true;
              }
            }
          }
        }

        if (typeof response?.get_updates_buf === 'string' && !hasRetryableMessageError) {
          // Persist the cursor only after every message in this batch has been handled.
          await this.state.setUpdatesBuf(response.get_updates_buf);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (isStaleTokenError(error)) {
          if (this.abortController === controller) {
            this.abortController = null;
            this.started = false;
          }
          this.status = { connected: false, state: 'stale-token', lastError: STALE_TOKEN_MESSAGE };
          this.log('warn', `[weixin] ${STALE_TOKEN_MESSAGE}`);
          return;
        }
        consecutiveFailures += 1;
        const message = error instanceof Error ? error.message : String(error);
        const safeMessage = redact(message, this.token);
        this.status.lastError = safeMessage;
        if (consecutiveFailures >= 3) {
          this.status.connected = false;
          this.status.state = 'reconnecting';
        } else if (this.status.state === 'connecting' && !this.status.connected) {
          this.status.state = 'connecting';
        }
        const delayIndex = Math.min(consecutiveFailures - 1, this.reconnectDelaysMs.length - 1);
        const wait = this.reconnectDelaysMs[Math.max(0, delayIndex)] ?? 30_000;
        this.log(
          'warn',
          `[weixin] getUpdates failed (attempt ${consecutiveFailures}), reconnecting in ${wait}ms: ${safeMessage}`,
        );
        try {
          await this.sleep(wait, signal);
        } catch {
          return;
        }
      }
    }
  }

  async stop(): Promise<void> {
    const controller = this.abortController;
    const wasStarted = this.started;
    if (this.abortController === controller) {
      this.abortController = null;
    }
    this.started = false;
    controller?.abort();
    const loop = this.loopPromise;
    this.loopPromise = null;
    if (loop) {
      await loop.catch(() => undefined);
    }

    if (wasStarted) {
      try {
        await this.api.notifyStop({
          baseUrl: this.baseUrl,
          token: this.token,
          signal: AbortSignal.timeout(5_000),
        });
      } catch {
        // best effort notifyStop; never surface token-bearing errors
      }
    }
    if (this.abortController === null) {
      this.status = { connected: false, state: 'stopped', lastError: null };
    }
  }
}
