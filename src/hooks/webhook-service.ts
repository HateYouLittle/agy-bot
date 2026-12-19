import { createHmac, timingSafeEqual } from 'node:crypto';
import { BotRegistry } from '../bots/bot-registry.js';
import {
  resolveSecretValue,
  type WebhookEndpointConfig,
} from '../config/schema.js';
import type { WebhookRunRecord } from '../memory/sqlite-store.js';
import { runHeadlessStructured } from '../runtime/headless-runner.js';
import { shouldSuppressCronOutput } from '../scheduler/cron-service.js';
import type { ChannelAdapter, ChannelManager } from '../semantic/channel-adapter.js';
import type { SessionStore } from '../semantic/session-store.js';
import type { DeliveryTarget } from '../semantic/types.js';

export class WebhookHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'WebhookHttpError';
  }
}

export interface WebhookTriggerResult {
  ok: boolean;
  botId: string;
  hookId: string;
  status: 'ok' | 'suppressed' | 'error';
  delivered: boolean;
  channelId?: string;
  messageId?: string | null;
  summary?: string;
  error?: string;
  run: WebhookRunRecord;
}

export interface WebhookServiceOptions {
  customHome?: string;
  sessionStore: SessionStore;
  channelManager: ChannelManager;
  runPrompt?: (opts: {
    botId: string;
    prompt: string;
    model?: string;
    customHome?: string;
  }) => Promise<string>;
  onEvent?: (evt: { type: string; data: unknown }) => void;
  onLog?: (msg: string) => void;
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string {
  const raw = headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0] ?? '';
  return raw ?? '';
}

export function verifyWebhookAuth(
  endpoint: WebhookEndpointConfig,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  extraEnv?: Record<string, string>,
): boolean {
  const secret = resolveSecretValue(endpoint.secret, extraEnv);

  const checkBearer = (): boolean => {
    const auth = getHeader(headers, 'authorization').trim();
    if (auth.toLowerCase().startsWith('bearer ')) {
      const token = auth.slice(7).trim();
      if (token && safeEqualString(token, secret)) return true;
    }
    const direct = getHeader(headers, 'x-webhook-secret').trim();
    if (direct && safeEqualString(direct, secret)) return true;
    return false;
  };

  const checkGithubHmac = (): boolean => {
    const sig = getHeader(headers, 'x-hub-signature-256').trim();
    if (!sig.startsWith('sha256=')) return false;
    const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    return safeEqualString(sig, expected);
  };

  if (endpoint.authMode === 'bearer') return checkBearer();
  if (endpoint.authMode === 'github-hmac') return checkGithubHmac();
  return checkBearer() || checkGithubHmac();
}

export function renderWebhookTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    return vars[key] ?? '';
  });
}

function parseChatKey(chatKey: string): {
  channelId: string;
  chatType: 'p2p' | 'group';
  chatId: string;
  threadId?: string;
} | null {
  const parts = chatKey.split(':');
  if (parts.length < 3) return null;
  return {
    channelId: parts[0],
    chatType: parts[1] === 'group' ? 'group' : 'p2p',
    chatId: parts[2],
    threadId: parts.length > 3 ? parts.slice(3).join(':') : undefined,
  };
}

function extractWebhookFields(
  hook: WebhookEndpointConfig,
  rawText: string,
  headers: Record<string, string | string[] | undefined>,
): { event: string; source: string; subject: string; payloadText: string } {
  const ghEvent = getHeader(headers, 'x-github-event').trim();
  const headerSource = getHeader(headers, 'x-webhook-source').trim();
  let event = ghEvent || 'webhook';
  let source = headerSource || (ghEvent ? 'github' : 'external');
  let subject = hook.name;
  let payloadText = rawText;

  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.event === 'string' && parsed.event.trim()) {
        event = parsed.event.trim();
      } else if (typeof parsed.action === 'string' && ghEvent) {
        event = `${ghEvent}.${parsed.action}`;
      }
      if (typeof parsed.source === 'string' && parsed.source.trim()) {
        source = parsed.source.trim();
      } else if (typeof parsed.from === 'string' && parsed.from.trim()) {
        source = parsed.from.trim();
      } else if (
        parsed.repository &&
        typeof parsed.repository === 'object' &&
        typeof (parsed.repository as { full_name?: unknown }).full_name === 'string'
      ) {
        source = String((parsed.repository as { full_name: string }).full_name);
      }

      if (typeof parsed.subject === 'string' && parsed.subject.trim()) {
        subject = parsed.subject.trim();
      } else if (typeof parsed.title === 'string' && parsed.title.trim()) {
        subject = parsed.title.trim();
      } else if (
        parsed.issue &&
        typeof parsed.issue === 'object' &&
        typeof (parsed.issue as { title?: unknown }).title === 'string'
      ) {
        subject = String((parsed.issue as { title: string }).title);
      } else if (
        parsed.pull_request &&
        typeof parsed.pull_request === 'object' &&
        typeof (parsed.pull_request as { title?: unknown }).title === 'string'
      ) {
        subject = String((parsed.pull_request as { title: string }).title);
      }

      if (typeof parsed.body === 'string' && parsed.body.trim() && Object.keys(parsed).length <= 8) {
        payloadText = parsed.body.trim();
      } else {
        payloadText = JSON.stringify(parsed, null, 2);
      }
    }
  } catch {
    // Keep raw text payload
  }

  if (payloadText.length > hook.maxPayloadChars) {
    payloadText = `${payloadText.slice(0, hook.maxPayloadChars)}\n... [truncated]`;
  }

  return { event, source, subject, payloadText };
}

export class WebhookService {
  private readonly log: (msg: string) => void;

  constructor(private readonly options: WebhookServiceOptions) {
    this.log = options.onLog ?? (() => {});
  }

  private resolveTarget(
    botId: string,
    hook: WebhookEndpointConfig,
  ): { adapter: ChannelAdapter; target: DeliveryTarget } | null {
    if (hook.targetChannelId && hook.targetChatId) {
      const adapter = this.options.channelManager.get(hook.targetChannelId);
      if (adapter && adapter.botId === botId && adapter.getStatus().connected) {
        const chatType = hook.targetChatType ?? 'p2p';
        return {
          adapter,
          target: {
            channelId: adapter.channelId,
            channelType: adapter.type,
            chatId: hook.targetChatId,
            chatType,
            chatKey: `${adapter.channelId}:${chatType}:${hook.targetChatId}`,
          },
        };
      }
    }

    const connected = this.options.channelManager
      .listByBot(botId)
      .filter((a) => a.getStatus().connected);
    if (connected.length === 0) return null;

    // Prefer rich card channels first: feishu -> telegram -> weixin
    const priority = (t: string): number => (t === 'feishu' ? 0 : t === 'telegram' ? 1 : 2);
    const ordered = [...connected].sort((a, b) => priority(a.type) - priority(b.type));
    const sessions = this.options.sessionStore.listSessions(botId, 40);

    for (const adapter of ordered) {
      const recent = sessions.find((s) => s.channelId === adapter.channelId);
      if (!recent) continue;
      const parsed = parseChatKey(recent.chatKey);
      if (!parsed) continue;
      return {
        adapter,
        target: {
          channelId: adapter.channelId,
          channelType: adapter.type,
          chatId: parsed.chatId,
          chatType: parsed.chatType,
          threadId: parsed.threadId,
          chatKey: recent.chatKey,
        },
      };
    }

    return null;
  }

  async trigger(
    botId: string,
    hookId: string,
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<WebhookTriggerResult> {
    const registry = new BotRegistry(this.options.customHome);
    let bot;
    try {
      bot = registry.getBot(botId);
    } catch {
      throw new WebhookHttpError(404, `Bot "${botId}" not found`);
    }

    const hook = bot.webhooks.find((w) => w.id === hookId);
    if (!hook) {
      throw new WebhookHttpError(404, `Webhook "${hookId}" not found on bot "${botId}"`);
    }
    if (!hook.enabled) {
      throw new WebhookHttpError(403, `Webhook "${hookId}" is disabled`);
    }

    let authed = false;
    try {
      authed = verifyWebhookAuth(hook, rawBody, headers);
    } catch (err) {
      throw new WebhookHttpError(
        500,
        err instanceof Error ? err.message : 'Webhook secret configuration error',
      );
    }
    if (!authed) {
      throw new WebhookHttpError(401, 'Invalid webhook signature or secret');
    }

    const rawText = rawBody.toString('utf8').trim();
    const { event, source, subject, payloadText } = extractWebhookFields(hook, rawText, headers);

    const safeHeaderSummary = Object.entries(headers)
      .filter(([k]) => !/authorization|secret|cookie|signature/i.test(k))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : (v ?? '')}`)
      .join('\n')
      .slice(0, 1500);

    const rendered = renderWebhookTemplate(hook.promptTemplate, {
      event,
      source,
      subject,
      payload: payloadText || '(empty payload)',
      headers: safeHeaderSummary,
    });

    const store = this.options.sessionStore.getStore(botId);
    let outputText = rendered;
    let status: 'ok' | 'suppressed' | 'error' = 'ok';
    let errorMsg: string | undefined;

    if (hook.action === 'prompt') {
      try {
        const runner = this.options.runPrompt
          ? this.options.runPrompt
          : async (opts: { botId: string; prompt: string; model?: string; customHome?: string }) => {
              const res = await runHeadlessStructured({
                botId: opts.botId,
                prompt: opts.prompt,
                model: opts.model,
                customHome: opts.customHome,
              });
              if (res.error) throw new Error(res.error);
              return res.response ?? '';
            };
        outputText = (
          await runner({
            botId,
            prompt: rendered,
            model: hook.model,
            customHome: this.options.customHome,
          })
        ).trim();
        if (shouldSuppressCronOutput(outputText, hook.silentToken)) {
          status = 'suppressed';
        }
      } catch (err) {
        status = 'error';
        errorMsg = err instanceof Error ? err.message : String(err);
      }
    }

    let delivered = false;
    let channelId: string | undefined;
    let messageId: string | null | undefined;
    const cardTitle = `🪝 Webhook · ${hook.name}`;
    const cardBody =
      status === 'error'
        ? `**事件**: \`${event}\` · **来源**: ${source}\n**主题**: ${subject}\n\n❌ 处理失败：${errorMsg}`
        : `**事件**: \`${event}\` · **来源**: ${source}\n**主题**: ${subject}\n\n${outputText}`;

    if (status !== 'suppressed') {
      const route = this.resolveTarget(botId, hook);
      if (route) {
        try {
          const sentId = await route.adapter.sendStatusCard(
            route.target,
            cardTitle,
            cardBody.slice(0, 3800),
          );
          delivered = true;
          channelId = route.adapter.channelId;
          messageId = typeof sentId === 'string' ? sentId : null;
          if (messageId) {
            store.recordBroadcastMessage({
              messageId,
              channelId: route.adapter.channelId,
              chatId: route.target.chatId,
              kind: 'webhook',
              sourceId: hook.id,
              title: cardTitle,
              summary: cardBody.slice(0, 2000),
              meta: { event, source, subject, hookId: hook.id },
            });
          }
        } catch (err) {
          this.log(
            `Webhook "${hook.id}" delivery failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (!errorMsg) {
            errorMsg = err instanceof Error ? err.message : String(err);
          }
        }
      }
    }

    const summary = status === 'suppressed' ? '[NO_ALERT] suppressed' : outputText.slice(0, 800);
    const run = store.recordWebhookRun({
      hookId: hook.id,
      event,
      source,
      subject,
      status,
      delivered,
      summary,
      error: errorMsg ?? null,
    });

    this.options.onEvent?.({
      type: 'webhook_triggered',
      data: { botId, hookId: hook.id, event, source, subject, status, delivered, runId: run.id },
    });

    return {
      ok: status !== 'error',
      botId,
      hookId: hook.id,
      status,
      delivered,
      channelId,
      messageId,
      summary,
      error: errorMsg,
      run,
    };
  }
}
