import { createHmac, timingSafeEqual } from 'node:crypto';
import { BotRegistry } from '../bots/bot-registry.js';
import {
  resolveSecretValue,
  type WebhookEndpointConfig,
} from '../config/schema.js';
import type { WebhookRunRecord } from '../memory/sqlite-store.js';
import type { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import { runEphemeralAcpPrompt } from '../runtime/ephemeral-acp-runner.js';
import { DrainInProgressError, type GatewayDrainer } from '../runtime/gateway-drainer.js';
import { runHeadlessStructured } from '../runtime/headless-runner.js';
import type { ModelRouter } from '../runtime/model-router.js';
import { shouldSuppressCronOutput } from '../scheduler/cron-service.js';
import type { ChannelAdapter, ChannelManager } from '../semantic/channel-adapter.js';
import {
  detectImageFormatFromFile,
  isFeishuUploadableImageMime,
} from '../semantic/image-mime.js';
import type { SessionStore } from '../semantic/session-store.js';
import type { DeliveryTarget, OutboundArtifact } from '../semantic/types.js';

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
  runtimePool?: BotRuntimePool;
  modelRouter?: ModelRouter;
  drainer?: GatewayDrainer;
  runEphemeralAcp?: typeof runEphemeralAcpPrompt;
  runPrompt?: (opts: {
    botId: string;
    prompt: string;
    model?: string;
    customHome?: string;
    signal?: AbortSignal;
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

const HMAC_V2_MAX_SKEW_SECONDS = 300;
const HMAC_V2_REPLAY_TTL_MS = HMAC_V2_MAX_SKEW_SECONDS * 2 * 1000;
const REQUEST_ID_TTL_MS = 60 * 60_000;
const MAX_ENTRIES_PER_HOOK = 1024;
const MAX_HOOK_BUCKETS = 128;
const MAX_CONCURRENT_PROMPTS_PER_BOT = 4;

interface WebhookAuthResult {
  ok: boolean;
  mode?: 'bearer' | 'github-hmac' | 'hmac-v2';
  hmacV2ReplayKey?: string;
}

function verifyWebhookAuthWithDetail(
  endpoint: WebhookEndpointConfig,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  extraEnv?: Record<string, string>,
  nowMs = Date.now(),
): WebhookAuthResult {
  const secret = resolveSecretValue(endpoint.secret, extraEnv);
  if (!secret || !secret.trim()) {
    return { ok: false };
  }

  const checkBearer = (): WebhookAuthResult => {
    const auth = getHeader(headers, 'authorization').trim();
    if (auth.toLowerCase().startsWith('bearer ')) {
      const token = auth.slice(7).trim();
      if (token && safeEqualString(token, secret)) {
        return { ok: true, mode: 'bearer' };
      }
    }
    const direct = getHeader(headers, 'x-webhook-secret').trim();
    if (direct && safeEqualString(direct, secret)) {
      return { ok: true, mode: 'bearer' };
    }
    return { ok: false };
  };

  const checkGithubHmac = (): WebhookAuthResult => {
    const sig = getHeader(headers, 'x-hub-signature-256').trim();
    if (!sig.startsWith('sha256=')) return { ok: false };
    const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    return safeEqualString(sig, expected)
      ? { ok: true, mode: 'github-hmac' }
      : { ok: false };
  };

  const checkHmacV2 = (): WebhookAuthResult => {
    const tsRaw = getHeader(headers, 'x-webhook-timestamp').trim();
    let sig = getHeader(headers, 'x-webhook-signature-v2').trim().toLowerCase();
    if (!tsRaw || !sig) return { ok: false };
    if (sig.startsWith('sha256=')) sig = sig.slice(7);
    if (!/^\d+$/.test(tsRaw) || !/^[0-9a-f]{64}$/.test(sig)) return { ok: false };
    const tsSec = Number(tsRaw);
    const nowSec = Math.floor(nowMs / 1000);
    if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > HMAC_V2_MAX_SKEW_SECONDS) {
      return { ok: false };
    }
    const expected = createHmac('sha256', secret)
      .update(`${tsRaw}.`)
      .update(rawBody)
      .digest('hex');
    if (!safeEqualString(sig, expected)) {
      return { ok: false };
    }
    return {
      ok: true,
      mode: 'hmac-v2',
      hmacV2ReplayKey: `${tsRaw}:${sig}`,
    };
  };

  if (endpoint.authMode === 'bearer') return checkBearer();
  if (endpoint.authMode === 'github-hmac') return checkGithubHmac();
  if (endpoint.authMode === 'hmac-v2') return checkHmacV2();

  const bearerRes = checkBearer();
  if (bearerRes.ok) return bearerRes;
  const ghRes = checkGithubHmac();
  if (ghRes.ok) return ghRes;
  return checkHmacV2();
}

export function verifyWebhookAuth(
  endpoint: WebhookEndpointConfig,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  extraEnv?: Record<string, string>,
  nowMs = Date.now(),
): boolean {
  return verifyWebhookAuthWithDetail(endpoint, rawBody, headers, extraEnv, nowMs).ok;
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

function extractSenderIdentity(
  parsed: Record<string, unknown>,
  notification: Record<string, unknown> | undefined,
  headers: Record<string, string | string[] | undefined>,
): string {
  const headerSender = getHeader(headers, 'x-webhook-sender').trim();
  if (headerSender) return headerSender;

  const pickNested = (obj: unknown): string => {
    if (typeof obj === 'string') return obj.trim();
    if (!obj || typeof obj !== 'object') return '';
    const rec = obj as Record<string, unknown>;
    for (const key of ['login', 'username', 'name', 'email']) {
      if (typeof rec[key] === 'string' && rec[key].trim()) {
        return rec[key].trim();
      }
    }
    return '';
  };

  for (const candidate of [
    pickNested(parsed.sender),
    pickNested(parsed.actor),
    pickNested(notification?.sender),
    pickNested(parsed.user),
    typeof parsed.from === 'string' ? parsed.from.trim() : '',
  ]) {
    if (candidate) return candidate;
  }
  return '';
}

function extractWebhookFields(
  hook: WebhookEndpointConfig,
  rawText: string,
  headers: Record<string, string | string[] | undefined>,
): { event: string; source: string; sender: string; subject: string; payloadText: string } {
  const ghEvent = getHeader(headers, 'x-github-event').trim();
  const headerSource = getHeader(headers, 'x-webhook-source').trim();
  let event = ghEvent || 'webhook';
  let source = headerSource || (ghEvent ? 'github' : 'external');
  let sender = getHeader(headers, 'x-webhook-sender').trim();
  let subject = hook.name;
  let payloadText = rawText;

  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      const notification =
        parsed.notification && typeof parsed.notification === 'object'
          ? (parsed.notification as Record<string, unknown>)
          : undefined;
      sender = extractSenderIdentity(parsed, notification, headers) || sender;

      if (typeof parsed.event === 'string' && parsed.event.trim()) {
        event = parsed.event.trim();
      } else if (typeof parsed.event_type === 'string' && parsed.event_type.trim()) {
        event = parsed.event_type.trim();
      } else if (typeof parsed.action === 'string' && ghEvent) {
        event = `${ghEvent}.${parsed.action}`;
      }
      if (typeof parsed.source === 'string' && parsed.source.trim()) {
        source = parsed.source.trim();
      } else if (typeof notification?.source === 'string' && notification.source.trim()) {
        source = notification.source.trim();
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
      } else if (typeof notification?.title === 'string' && notification.title.trim()) {
        subject = notification.title.trim();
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

      if (typeof notification?.body === 'string' && notification.body.trim()) {
        payloadText = notification.body.trim();
      } else if (
        typeof parsed.body === 'string' &&
        parsed.body.trim() &&
        Object.keys(parsed).length <= 8
      ) {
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

  return { event, source, sender, subject, payloadText };
}

export class WebhookService {
  private readonly log: (msg: string) => void;
  private readonly seenRequestIds = new Map<string, Map<string, number>>();
  private readonly seenHmacV2 = new Map<string, Map<string, number>>();
  private readonly activePromptsByBot = new Map<string, number>();
  private readonly activeTaskControllers = new Map<string, AbortController>();

  constructor(private readonly options: WebhookServiceOptions) {
    this.log = options.onLog ?? (() => {});
  }

  cancelTask(botId: string, taskId: string): boolean {
    const key = `${botId}:${taskId}`;
    const controller = this.activeTaskControllers.get(key);
    if (!controller || controller.signal.aborted) {
      return false;
    }
    controller.abort(new Error(`Webhook task ${taskId} cancelled by user`));
    return true;
  }

  private getOrCreateBucket(
    store: Map<string, Map<string, number>>,
    scopeKey: string,
    now: number,
  ): Map<string, number> {
    let bucket = store.get(scopeKey);
    if (bucket) {
      for (const [k, expiresAt] of bucket) {
        if (expiresAt <= now) bucket.delete(k);
      }
      return bucket;
    }
    bucket = new Map<string, number>();
    store.set(scopeKey, bucket);
    if (store.size > MAX_HOOK_BUCKETS) {
      const oldestScope = store.keys().next().value;
      if (oldestScope && oldestScope !== scopeKey) {
        store.delete(oldestScope);
      }
    }
    return bucket;
  }

  private hasInBucket(
    store: Map<string, Map<string, number>>,
    scopeKey: string,
    entryKey: string,
    now: number,
  ): boolean {
    const bucket = store.get(scopeKey);
    if (!bucket) return false;
    for (const [k, expiresAt] of bucket) {
      if (expiresAt <= now) bucket.delete(k);
    }
    return bucket.has(entryKey);
  }

  private recordInBucket(
    store: Map<string, Map<string, number>>,
    scopeKey: string,
    entryKey: string,
    ttlMs: number,
    now: number,
  ): void {
    const bucket = this.getOrCreateBucket(store, scopeKey, now);
    bucket.delete(entryKey);
    bucket.set(entryKey, now + ttlMs);
    while (bucket.size > MAX_ENTRIES_PER_HOOK) {
      const oldest = bucket.keys().next().value;
      if (oldest === undefined) break;
      bucket.delete(oldest);
    }
  }

  private deleteFromBucket(
    store: Map<string, Map<string, number>>,
    scopeKey: string,
    entryKey: string,
  ): void {
    const bucket = store.get(scopeKey);
    if (!bucket) return;
    bucket.delete(entryKey);
    if (bucket.size === 0) {
      store.delete(scopeKey);
    }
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

    let authResult: WebhookAuthResult;
    try {
      authResult = verifyWebhookAuthWithDetail(hook, rawBody, headers);
    } catch (err) {
      this.log(
        `[webhook:${botId}:${hookId}] secret resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new WebhookHttpError(500, 'Webhook secret configuration error');
    }
    if (!authResult.ok) {
      throw new WebhookHttpError(401, 'Invalid webhook signature or secret');
    }

    if (this.options.drainer?.isDraining()) {
      throw new WebhookHttpError(503, 'Gateway is draining for restart; retry shortly');
    }

    const scopeKey = `${botId}:${hook.id}`;
    const now = Date.now();
    const requestId = getHeader(headers, 'x-request-id').trim();
    if (requestId && this.hasInBucket(this.seenRequestIds, scopeKey, requestId, now)) {
      const store = this.options.sessionStore.getStore(botId);
      const run = store.recordWebhookRun({
        hookId: hook.id,
        event: 'duplicate',
        source: 'idempotency',
        subject: hook.name,
        status: 'suppressed',
        delivered: false,
        summary: `Duplicate X-Request-ID ${requestId} suppressed`,
        error: null,
      });
      return {
        ok: true,
        botId,
        hookId: hook.id,
        status: 'suppressed',
        delivered: false,
        summary: `Duplicate X-Request-ID ${requestId} suppressed`,
        run,
      };
    }

    const hmacV2Key = authResult.mode === 'hmac-v2' ? authResult.hmacV2ReplayKey : undefined;
    if (hmacV2Key && this.hasInBucket(this.seenHmacV2, scopeKey, hmacV2Key, now)) {
      throw new WebhookHttpError(401, 'Replayed HMAC-V2 webhook signature rejected');
    }

    if (requestId) {
      this.recordInBucket(this.seenRequestIds, scopeKey, requestId, REQUEST_ID_TTL_MS, now);
    }
    if (hmacV2Key) {
      this.recordInBucket(this.seenHmacV2, scopeKey, hmacV2Key, HMAC_V2_REPLAY_TTL_MS, now);
    }

    const rollbackIdempotency = () => {
      if (requestId) {
        this.deleteFromBucket(this.seenRequestIds, scopeKey, requestId);
      }
      if (hmacV2Key) {
        this.deleteFromBucket(this.seenHmacV2, scopeKey, hmacV2Key);
      }
    };

    const rawText = rawBody.toString('utf8').trim();
    const { event, source, sender, subject, payloadText } = extractWebhookFields(
      hook,
      rawText,
      headers,
    );

    // Zero-token suppression for configured ignored senders (e.g. own GitHub username / noisy bots)
    const ignoredSet = new Set(
      (hook.ignoreSenders ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
    );
    if (sender && ignoredSet.has(sender.toLowerCase())) {
      const store = this.options.sessionStore.getStore(botId);
      const summary = `Ignored sender "${sender}" (matched ignoreSenders)`;
      const run = store.recordWebhookRun({
        hookId: hook.id,
        event,
        source,
        subject,
        status: 'suppressed',
        delivered: false,
        summary,
        error: null,
      });
      this.options.onEvent?.({
        type: 'webhook_triggered',
        data: {
          botId,
          hookId: hook.id,
          event,
          source,
          sender,
          subject,
          status: 'suppressed',
          delivered: false,
          runId: run.id,
        },
      });
      return {
        ok: true,
        botId,
        hookId: hook.id,
        status: 'suppressed',
        delivered: false,
        summary,
        run,
      };
    }

    const safeHeaderSummary = Object.entries(headers)
      .filter(
        ([k]) =>
          !/authorization|secret|cookie|signature|api[-_]?key|token|password|credential/i.test(k),
      )
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : (v ?? '')}`)
      .join('\n')
      .slice(0, 1500);

    const rendered = renderWebhookTemplate(hook.promptTemplate, {
      event,
      source,
      sender,
      subject,
      payload: payloadText || '(empty payload)',
      headers: safeHeaderSummary,
    });

    let reservedPromptSlot = false;
    if (hook.action === 'prompt') {
      const activeCount = this.activePromptsByBot.get(botId) ?? 0;
      if (activeCount >= MAX_CONCURRENT_PROMPTS_PER_BOT) {
        rollbackIdempotency();
        throw new WebhookHttpError(
          429,
          `Too many concurrent prompt webhooks for bot "${botId}" (max ${MAX_CONCURRENT_PROMPTS_PER_BOT})`,
        );
      }
      this.activePromptsByBot.set(botId, activeCount + 1);
      reservedPromptSlot = true;
    }

    const store = this.options.sessionStore.getStore(botId);
    const startedAt = Date.now();
    const explicitModel = hook.model?.trim() || undefined;
    const initialRequestedModel =
      hook.action === 'prompt'
        ? explicitModel ?? bot.runtime.entrypointModels?.webhook ?? bot.runtime.defaultModel ?? null
        : null;

    const task = store.createTaskRun({
      kind: 'webhook',
      status: 'running',
      title: `${hook.name}: ${subject}`.slice(0, 160),
      sourceChannelId: hook.targetChannelId ?? null,
      sourceChatId: hook.targetChatId ?? null,
      requestedModel: initialRequestedModel,
      startedAt,
    });
    const taskKey = `${botId}:${task.taskId}`;
    const abortController = new AbortController();
    this.activeTaskControllers.set(taskKey, abortController);

    let outputText = rendered;
    let status: 'ok' | 'suppressed' | 'error' = 'ok';
    let errorMsg: string | undefined;
    let actualModel: string | null = null;
    let fallbackReason: string | null = null;
    let toolCallsCount = 0;
    let taskDurationMs: number | undefined;
    let taskCancelled = false;
    let acpCompleted = false;
    const artifactChatKey = `webhook:${hook.id}:${task.taskId}`;

    try {
      if (hook.action === 'prompt') {
        try {
          const useAcp =
            (hook.executionMode ?? 'acp') === 'acp' &&
            Boolean(this.options.runtimePool || this.options.runEphemeralAcp);

          if (useAcp) {
            const acpRunner = this.options.runEphemeralAcp ?? runEphemeralAcpPrompt;
            const runCall = async () =>
              await acpRunner({
                botId,
                prompt: rendered,
                pool: this.options.runtimePool as BotRuntimePool,
                entrypoint: 'webhook',
                model: explicitModel,
                activeTurnChatKey: artifactChatKey,
                modelRouter: this.options.modelRouter,
                customHome: this.options.customHome,
                timeoutMs: 180_000,
                signal: abortController.signal,
                onFallback: (info) => {
                  this.log(
                    `[webhook:${botId}:${hook.id}] model fallback ${info.fromModel ?? 'default'} -> ${info.toModel} (${info.reason})`,
                  );
                },
              });

            const acpResult = this.options.drainer
              ? await this.options.drainer.track(`webhook:${botId}:${hook.id}:${task.taskId}`, runCall)
              : await runCall();

            acpCompleted = true;
            outputText = acpResult.text.trim();
            actualModel = acpResult.actualModel ?? null;
            fallbackReason = acpResult.fallbackReason ?? null;
            toolCallsCount = acpResult.toolCallsCount ?? 0;
            taskDurationMs = acpResult.durationMs;

            store.updateTaskRun(task.taskId, {
              sessionId: acpResult.sessionId || null,
              requestedModel: acpResult.requestedModel ?? initialRequestedModel,
              actualModel,
              fallbackReason,
              toolCallsCount,
            });
          } else {
            const effectiveModel = initialRequestedModel ?? undefined;
            const runner = this.options.runPrompt
              ? this.options.runPrompt
              : async (opts: {
                  botId: string;
                  prompt: string;
                  model?: string;
                  customHome?: string;
                  signal?: AbortSignal;
                }) => {
                  const allowHeadlessTools = bot.runtime.approvalPolicy !== 'strict';
                  const res = await runHeadlessStructured({
                    botId: opts.botId,
                    prompt: opts.prompt,
                    model: opts.model,
                    mode: allowHeadlessTools ? 'accept-edits' : 'plan',
                    skipPermissions: allowHeadlessTools,
                    timeoutMs: 180_000,
                    customHome: opts.customHome,
                    signal: opts.signal,
                  });
                  if (res.error) throw new Error(res.error);
                  if (res.status && res.status !== 'SUCCESS') {
                    throw new Error(
                      res.response || `Headless webhook prompt failed (status=${res.status})`,
                    );
                  }
                  return res.response ?? '';
                };
            const runCall = async () =>
              await runner({
                botId,
                prompt: rendered,
                model: effectiveModel,
                customHome: this.options.customHome,
                signal: abortController.signal,
              });
            outputText = (
              this.options.drainer
                ? await this.options.drainer.track(`webhook:${botId}:${hook.id}:${task.taskId}`, runCall)
                : await runCall()
            ).trim();
            actualModel = effectiveModel ?? null;
          }

          if (abortController.signal.aborted) {
            taskCancelled = true;
          } else if (shouldSuppressCronOutput(outputText, hook.silentToken)) {
            status = 'suppressed';
          }
        } catch (err) {
          if (err instanceof DrainInProgressError) {
            rollbackIdempotency();
            const finishedAt = Date.now();
            store.finishTaskRun(task.taskId, {
              status: 'interrupted',
              durationMs: taskDurationMs ?? Math.max(0, finishedAt - startedAt),
              actualModel,
              fallbackReason,
              toolCallsCount,
              errorMessage: err.message,
              finishedAt,
            });
            throw new WebhookHttpError(503, 'Gateway is draining for restart; retry shortly');
          }
          taskCancelled =
            abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError');
          status = 'error';
          errorMsg = err instanceof Error ? err.message : String(err);
        } finally {
          if (reservedPromptSlot) {
            reservedPromptSlot = false;
            const remaining = (this.activePromptsByBot.get(botId) ?? 1) - 1;
            if (remaining <= 0) {
              this.activePromptsByBot.delete(botId);
            } else {
              this.activePromptsByBot.set(botId, remaining);
            }
          }
        }
      }

      const pendingArtifacts =
        acpCompleted && !taskCancelled ? store.claimPendingOutboundArtifacts(artifactChatKey) : [];

      let delivered = false;
      let channelId: string | undefined;
      let messageId: string | null | undefined;
      const cardTitle = `🪝 Webhook · ${hook.name}`;
      const cardBody =
        status === 'error'
          ? `**事件**: \`${event}\` · **来源**: ${source}\n**主题**: ${subject}\n\n❌ 处理失败：${errorMsg}`
          : `**事件**: \`${event}\` · **来源**: ${source}\n**主题**: ${subject}\n\n${outputText}`;

      const needTextDelivery = status !== 'suppressed' && !taskCancelled;
      const needArtifactDelivery = !taskCancelled && pendingArtifacts.length > 0;
      const route =
        needTextDelivery || needArtifactDelivery ? this.resolveTarget(botId, hook) : null;

      if (route && needTextDelivery) {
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
          status = 'error';
          this.log(
            `Webhook "${hook.id}" delivery failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (!errorMsg) {
            errorMsg = err instanceof Error ? err.message : String(err);
          }
        }
      }

      if (route && needArtifactDelivery) {
        for (const item of pendingArtifacts) {
          const detectedFormat = detectImageFormatFromFile(item.filePath);
          const artifactKind: 'image' | 'file' =
            detectedFormat && isFeishuUploadableImageMime(detectedFormat.mimeType)
              ? 'image'
              : 'file';
          const artifact: OutboundArtifact = {
            filePath: item.filePath,
            fileName: item.filePath.split(/[\\/]/).pop() || 'artifact',
            kind: artifactKind,
            caption: item.caption ?? undefined,
          };
          try {
            await route.adapter.sendArtifact(route.target, artifact);
            delivered = true;
            channelId ??= route.adapter.channelId;
          } catch (artErr) {
            this.log(
              `[webhook:${botId}:${hook.id}] artifact delivery failed (${artifact.fileName}): ${artErr instanceof Error ? artErr.message : String(artErr)}`,
            );
          }
        }
      }

      // Roll back idempotency/replay reservation on transient failure with no delivery so upstream can retry
      if (status === 'error' && !delivered) {
        rollbackIdempotency();
      }

      const summary =
        status === 'suppressed'
          ? pendingArtifacts.length > 0
            ? `[NO_ALERT] suppressed text; delivered ${pendingArtifacts.length} artifact(s)`
            : '[NO_ALERT] suppressed'
          : outputText.slice(0, 800);
      const finishedAt = Date.now();
      store.finishTaskRun(task.taskId, {
        status: taskCancelled ? 'cancelled' : status === 'error' ? 'failed' : 'succeeded',
        durationMs: taskDurationMs ?? Math.max(0, finishedAt - startedAt),
        actualModel,
        fallbackReason,
        toolCallsCount,
        summary,
        errorMessage: errorMsg ?? null,
        finishedAt,
      });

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
        data: {
          botId,
          hookId: hook.id,
          taskId: task.taskId,
          event,
          source,
          subject,
          status,
          delivered,
          runId: run.id,
        },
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
    } finally {
      if (reservedPromptSlot) {
        const remaining = (this.activePromptsByBot.get(botId) ?? 1) - 1;
        if (remaining <= 0) {
          this.activePromptsByBot.delete(botId);
        } else {
          this.activePromptsByBot.set(botId, remaining);
        }
      }
      this.activeTaskControllers.delete(taskKey);
    }
  }
}
