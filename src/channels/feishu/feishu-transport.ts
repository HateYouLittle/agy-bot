import * as lark from '@larksuiteoapi/node-sdk';
import type { FeishuChannelBinding } from '../../config/schema.js';
import { resolveSecretValue } from '../../config/schema.js';
import { withTimeout } from './feishu-stream-card.js';

const BOT_INFO_TIMEOUT_MS = 15_000;

export class TtlDeduplicator {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly maxSize = 4096,
  ) {}

  isDuplicate(key: string): boolean {
    if (!key) return false;
    const now = Date.now();
    const prev = this.seen.get(key);
    if (prev !== undefined) {
      if (now - prev < this.ttlMs) {
        return true;
      }
      this.seen.delete(key);
    }
    this.seen.set(key, now);
    if (this.seen.size > this.maxSize) {
      const cutoff = now - this.ttlMs;
      for (const [k, ts] of this.seen) {
        if (ts < cutoff || this.seen.size > this.maxSize) {
          this.seen.delete(k);
        } else {
          break;
        }
      }
    }
    return false;
  }
}

export interface FeishuTransportCallbacks {
  onMessageEvent: (event: Record<string, unknown>) => Promise<void>;
  onCardActionEvent: (event: Record<string, unknown>) => Promise<Record<string, unknown> | void>;
  onLog?: (msg: string) => void;
}

export class FeishuTransport {
  readonly client: lark.Client;
  private wsClient: lark.WSClient | null = null;
  private botOpenId: string | undefined;
  private lastBotInfoAttemptAt = 0;
  private connected = false;
  private state = 'idle';
  private lastError: string | null = null;
  private generation = 0;
  private startPromise: Promise<void> | null = null;
  private readonly dedup = new TtlDeduplicator();
  private readonly cardEventDedup = new TtlDeduplicator(60_000, 2048);
  private readonly cardActionDedup = new TtlDeduplicator(5_000, 1024);

  constructor(private readonly binding: FeishuChannelBinding) {
    const appSecret = resolveSecretValue(binding.appSecret);
    const domain = binding.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;

    this.client = new lark.Client({
      appId: binding.appId,
      appSecret,
      domain,
      loggerLevel: lark.LoggerLevel.warn,
    });
  }

  getBotOpenId(): string | undefined {
    return this.botOpenId;
  }

  async ensureBotOpenId(onLog?: (msg: string) => void): Promise<string | undefined> {
    if (this.botOpenId) return this.botOpenId;
    const now = Date.now();
    if (now - this.lastBotInfoAttemptAt < 60_000) return undefined;
    this.lastBotInfoAttemptAt = now;
    try {
      const info = (await withTimeout(
        this.client.request({
          method: 'GET',
          url: '/open-apis/bot/v3/info',
        }),
        BOT_INFO_TIMEOUT_MS,
        'bot/v3/info',
      )) as { bot?: { open_id?: string }; data?: { bot?: { open_id?: string } } };
      this.botOpenId = info?.bot?.open_id ?? info?.data?.bot?.open_id;
      return this.botOpenId;
    } catch (err) {
      onLog?.(
        `[feishu:${this.binding.id}] lazy bot/v3/info fetch failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  getStatus(): { connected: boolean; state: string; lastError: string | null } {
    return {
      connected: this.connected,
      state: this.state,
      lastError: this.lastError,
    };
  }

  private closeWsClient(ws: lark.WSClient | null): void {
    if (!ws) return;
    try {
      (ws as unknown as { close?: () => void })?.close?.();
    } catch {
      // ignore
    }
  }

  async start(callbacks: FeishuTransportCallbacks): Promise<void> {
    if (this.startPromise) {
      return await this.startPromise;
    }
    if (this.wsClient && this.connected) {
      return;
    }

    const gen = ++this.generation;
    const run = this.startInternal(gen, callbacks).finally(() => {
      if (this.generation === gen) {
        this.startPromise = null;
      }
    });
    this.startPromise = run;
    return await run;
  }

  private async startInternal(gen: number, callbacks: FeishuTransportCallbacks): Promise<void> {
    const appSecret = resolveSecretValue(this.binding.appSecret);
    const domain = this.binding.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;

    this.state = 'connecting';
    this.connected = false;

    // Fetch bot open_id once for accurate @mention matching in group chats
    try {
      const info = (await withTimeout(
        this.client.request({
          method: 'GET',
          url: '/open-apis/bot/v3/info',
        }),
        BOT_INFO_TIMEOUT_MS,
        'bot/v3/info',
      )) as { bot?: { open_id?: string }; data?: { bot?: { open_id?: string } } };
      if (gen !== this.generation) return;
      this.botOpenId = info?.bot?.open_id ?? info?.data?.bot?.open_id;
    } catch (err) {
      if (gen !== this.generation) return;
      callbacks.onLog?.(
        `[feishu:${this.binding.id}] unable to fetch bot info: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (gen !== this.generation) return;

    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
        if (gen !== this.generation) return;
        const evt = (data ?? {}) as Record<string, unknown>;
        const msg = (evt.message ?? {}) as Record<string, unknown>;
        const eventId = String((evt.header as Record<string, unknown> | undefined)?.event_id ?? '');
        const messageId = String(msg.message_id ?? '');

        if (
          (eventId && this.dedup.isDuplicate(`evt:${eventId}`)) ||
          (messageId && this.dedup.isDuplicate(`msg:${messageId}`))
        ) {
          return;
        }

        // Process asynchronously so Feishu event ack returns immediately
        void callbacks.onMessageEvent(evt).catch((err) => {
          this.lastError = err instanceof Error ? err.message : String(err);
          callbacks.onLog?.(`[feishu:${this.binding.id}] message handler error: ${this.lastError}`);
        });
      },
      'card.action.trigger': async (data: unknown) => {
        if (gen !== this.generation) {
          return { toast: { type: 'info', content: '连接已停止' } };
        }
        const evt = (data ?? {}) as Record<string, unknown>;
        const header = (evt.header ?? {}) as Record<string, unknown>;
        const eventId = String(header.event_id ?? evt.event_id ?? '');
        const token = typeof evt.token === 'string' ? evt.token : '';
        if (
          (eventId && this.cardEventDedup.isDuplicate(`card_evt:${eventId}`)) ||
          (token && this.cardEventDedup.isDuplicate(`card_tok:${token}`))
        ) {
          return { toast: { type: 'info', content: '操作已收到，请稍候' } };
        }
        if (!eventId && !token) {
          const context = (evt.context ?? {}) as Record<string, unknown>;
          const operator = (evt.operator ?? {}) as Record<string, unknown>;
          const operatorIdObj = (operator.operator_id ?? {}) as Record<string, unknown>;
          const operatorId = String(operator.open_id ?? operatorIdObj.open_id ?? '');
          const action = (evt.action ?? {}) as Record<string, unknown>;
          let serializedValue = '';
          try {
            serializedValue = JSON.stringify(action.value ?? {});
          } catch {
            serializedValue = '';
          }
          const fallbackKey = `card_act:${String(context.open_message_id ?? '')}:${operatorId}:${String(action.tag ?? '')}:${String(action.option ?? '')}:${serializedValue}`;
          if (this.cardActionDedup.isDuplicate(fallbackKey)) {
            return { toast: { type: 'info', content: '操作已收到，请稍候' } };
          }
        }
        try {
          const result = await callbacks.onCardActionEvent(evt);
          return result ?? { toast: { type: 'info', content: '已处理' } };
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
          return {
            toast: {
              type: 'error',
              content: `操作失败: ${this.lastError.slice(0, 60)}`,
            },
          };
        }
      },
      'im.message.reaction.created_v1': async () => undefined,
      'im.message.reaction.deleted_v1': async () => undefined,
    });

    if (this.wsClient) {
      this.closeWsClient(this.wsClient);
      this.wsClient = null;
    }

    const wsClient = new lark.WSClient({
      appId: this.binding.appId,
      appSecret,
      domain,
      loggerLevel: lark.LoggerLevel.warn,
    });
    this.wsClient = wsClient;

    try {
      await wsClient.start({ eventDispatcher: dispatcher });
    } catch (err) {
      this.closeWsClient(wsClient);
      if (this.wsClient === wsClient) {
        this.wsClient = null;
      }
      if (gen === this.generation) {
        this.connected = false;
        this.state = 'error';
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
      return;
    }

    if (gen !== this.generation) {
      this.closeWsClient(wsClient);
      if (this.wsClient === wsClient) {
        this.wsClient = null;
      }
      return;
    }

    this.connected = true;
    this.state = 'connected';
    this.lastError = null;
  }

  async stop(): Promise<void> {
    this.generation += 1;
    this.startPromise = null;
    this.connected = false;
    this.state = 'stopped';
    const ws = this.wsClient;
    this.wsClient = null;
    this.closeWsClient(ws);
  }
}
