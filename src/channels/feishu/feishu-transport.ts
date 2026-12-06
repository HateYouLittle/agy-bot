import * as lark from '@larksuiteoapi/node-sdk';
import type { FeishuChannelBinding } from '../../config/schema.js';
import { resolveSecretValue } from '../../config/schema.js';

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
    if (prev !== undefined && now - prev < this.ttlMs) {
      return true;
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
  private connected = false;
  private state = 'idle';
  private lastError: string | null = null;
  private readonly dedup = new TtlDeduplicator();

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

  getStatus(): { connected: boolean; state: string; lastError: string | null } {
    return {
      connected: this.connected,
      state: this.state,
      lastError: this.lastError,
    };
  }

  async start(callbacks: FeishuTransportCallbacks): Promise<void> {
    const appSecret = resolveSecretValue(this.binding.appSecret);
    const domain = this.binding.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;

    // Fetch bot open_id once for accurate @mention matching in group chats
    try {
      const info = (await this.client.request({
        method: 'GET',
        url: '/open-apis/bot/v3/info',
      })) as { bot?: { open_id?: string }; data?: { bot?: { open_id?: string } } };
      this.botOpenId = info?.bot?.open_id ?? info?.data?.bot?.open_id;
    } catch (err) {
      callbacks.onLog?.(
        `[feishu:${this.binding.id}] unable to fetch bot info: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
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
        const evt = (data ?? {}) as Record<string, unknown>;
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

    this.state = 'connecting';
    this.wsClient = new lark.WSClient({
      appId: this.binding.appId,
      appSecret,
      domain,
      loggerLevel: lark.LoggerLevel.warn,
    });

    await this.wsClient.start({ eventDispatcher: dispatcher });
    this.connected = true;
    this.state = 'connected';
    this.lastError = null;
  }

  async stop(): Promise<void> {
    this.connected = false;
    this.state = 'stopped';
    try {
      (this.wsClient as unknown as { close?: () => void })?.close?.();
    } catch {
      // ignore
    }
    this.wsClient = null;
  }
}
