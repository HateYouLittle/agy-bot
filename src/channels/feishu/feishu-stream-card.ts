import type * as lark from '@larksuiteoapi/node-sdk';
import type {
  ChannelStreamHandle,
  DeliveryTarget,
  ProgressEvent,
  StreamFinishMeta,
  StreamOptions,
} from '../../semantic/types.js';
import type { FeishuProgressReporter } from './feishu-progress.js';

export const STREAM_ELEMENT_ID = 'stream_md';
export const STOP_BAR_ELEMENT_ID = 'stop_bar';
export const STOP_BTN_ELEMENT_ID = 'stop_btn';
export const FOOTER_ELEMENT_ID = 'footer_stats';
export const MAX_STREAM_CHARS = 28_000;
export const MAX_STREAM_BYTES = 26_000;
const CARD_OPERATION_TIMEOUT_MS = 15_000;
const COMPLETION_NOTIFY_TIMEOUT_MS = 8_000;
export const ERR_STREAM_TIMEOUT_CLOSED = 200850;
export const ERR_CARD_STREAMING_CLOSED = 300309;
export const ERR_SEQUENCE_CONFLICT = 300317;
export const ERR_RATE_LIMITED = 99991400;

export function extractFeishuErrorInfo(input: unknown): {
  code?: number;
  httpStatus?: number;
  msg: string;
} {
  if (!input || typeof input !== 'object') {
    return { msg: String(input ?? '') };
  }
  const obj = input as Record<string, unknown>;
  const response =
    obj.response && typeof obj.response === 'object'
      ? (obj.response as Record<string, unknown>)
      : undefined;
  const respData =
    response?.data && typeof response.data === 'object'
      ? (response.data as Record<string, unknown>)
      : undefined;
  const rawCode = obj.code ?? respData?.code;
  const code = typeof rawCode === 'number' ? rawCode : Number(rawCode);
  const rawStatus = obj.status ?? response?.status;
  const httpStatus = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus);
  const rawMsg =
    (typeof obj.msg === 'string' && obj.msg) ||
    (typeof respData?.msg === 'string' && respData.msg) ||
    (typeof obj.message === 'string' && obj.message) ||
    '';
  return {
    code: Number.isFinite(code) ? code : undefined,
    httpStatus: Number.isFinite(httpStatus) ? httpStatus : undefined,
    msg: rawMsg,
  };
}

export function isStreamingModeClosedError(input: unknown): boolean {
  const { code, msg } = extractFeishuErrorInfo(input);
  if (code === ERR_STREAM_TIMEOUT_CLOSED) return true;
  return msg.toLowerCase().includes('streaming mode is closed');
}

export function isTransientCardKitError(input: unknown): boolean {
  const { code, httpStatus, msg } = extractFeishuErrorInfo(input);
  if (httpStatus === 429 || (httpStatus !== undefined && httpStatus >= 500 && httpStatus <= 599)) {
    return true;
  }
  if (code === ERR_RATE_LIMITED || code === 99991403 || code === 230020) {
    return true;
  }
  const lower = msg.toLowerCase();
  return (
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('temporarily unavailable')
  );
}

function isSequenceConflictError(input: unknown): boolean {
  const { code } = extractFeishuErrorInfo(input);
  return code === ERR_SEQUENCE_CONFLICT;
}

/**
 * Slices text safely within a UTF-8 byte budget (and char budget) without splitting
 * UTF-16 surrogate pairs — critical for CJK replies against Feishu CardKit's ~30 KB JSON limit.
 */
export function streamTextPrefix(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 0) return '';

  // Binary search the largest UTF-16 code-unit index whose UTF-8 byte length fits maxBytes
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0 && end < text.length) {
    const before = text.charCodeAt(end - 1);
    const after = text.charCodeAt(end);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

export function splitStreamContent(text: string, maxBytes = MAX_STREAM_BYTES): string[] {
  if (!text) return ['…'];
  const chunks: string[] = [];
  let remaining = text;
  while (Buffer.byteLength(remaining, 'utf8') > maxBytes) {
    const prefix = streamTextPrefix(remaining, maxBytes);
    let end = prefix.lastIndexOf('\n') + 1;
    if (end < prefix.length * 0.6) end = prefix.length;
    if (end <= 0) end = Math.max(1, prefix.length);
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function streamPreview(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_STREAM_BYTES) return text;
  const notice = '\n\n内容较长，生成完成后将分段发送完整回答。';
  const budget = MAX_STREAM_BYTES - Buffer.byteLength(notice, 'utf8');
  return streamTextPrefix(text, budget) + notice;
}

export function formatTurnDuration(durationMs: number): string {
  const safeMs = Math.max(0, Math.round(durationMs));
  if (safeMs < 1000) return `${safeMs}ms`;
  const totalSec = safeMs / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatRuntimeFooter(meta?: StreamFinishMeta): string | null {
  if (!meta) return null;
  const parts: string[] = [];
  if (typeof meta.durationMs === 'number' && Number.isFinite(meta.durationMs) && meta.durationMs > 0) {
    parts.push(`⏱ ${formatTurnDuration(meta.durationMs)}`);
  }
  if (typeof meta.toolCallCount === 'number' && meta.toolCallCount > 0) {
    parts.push(`🔧 ${meta.toolCallCount} 次工具`);
  }
  if (meta.model && meta.model.trim()) {
    parts.push(`🤖 ${meta.model.trim()}`);
  }
  if (parts.length === 0) return null;
  // Feishu Card 2.0 markdown treats `<digit` as an HTML tag; sanitize defensively.
  return parts.join(' · ').replace(/<(?=\d)/g, '≤');
}

export function summaryOf(text: string): string {
  const clean = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}|>+)[ \t]*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '回答完成';
  return clean.length > 60 ? `${clean.slice(0, 57)}…` : clean;
}

function buildStopButtonBar(target: DeliveryTarget) {
  return {
    tag: 'column_set',
    element_id: STOP_BAR_ELEMENT_ID,
    horizontal_spacing: '8px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        horizontal_align: 'right',
        vertical_align: 'center',
        elements: [
          {
            tag: 'button',
            element_id: STOP_BTN_ELEMENT_ID,
            text: { tag: 'plain_text', content: '■ 停止' },
            type: 'default',
            size: 'tiny',
            behaviors: [
              {
                type: 'callback',
                value: {
                  kind: 'stream_stop',
                  chatKey: target.chatKey,
                  chatId: target.chatId,
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

function buildStreamingCardJson(
  initialText: string,
  opts?: { showStopButton?: boolean; target?: DeliveryTarget },
) {
  const elements: unknown[] = [
    {
      tag: 'markdown',
      element_id: STREAM_ELEMENT_ID,
      content: initialText,
    },
  ];
  if (opts?.showStopButton && opts.target?.chatKey) {
    elements.push(buildStopButtonBar(opts.target));
  }
  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      update_multi: true,
      streaming_mode: true,
      summary: { content: summaryOf(initialText) || '正在生成…' },
      streaming_config: {
        print_frequency_ms: { default: 70 },
        print_step: { default: 1 },
        print_strategy: 'fast',
      },
    },
    body: {
      elements,
    },
  };
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  stage: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new Error(`Aborted before ${stage}`);
  }
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Feishu ${stage} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(`Feishu ${stage} aborted`));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (val) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function assertFeishuOk<T extends { code?: number; msg?: string }>(op: string, resp: T): T {
  if (resp?.code && resp.code !== 0) {
    throw new Error(`${op} failed (code=${resp.code}): ${resp.msg ?? 'unknown'}`);
  }
  return resp;
}

interface CardInstance {
  cardId: string;
  messageId: string;
  content: string;
  sequence: number;
  streamingClosedByServer: boolean;
  hasStopButton: boolean;
}

export interface FeishuStreamDeps {
  client: lark.Client;
  target: DeliveryTarget;
  options?: StreamOptions;
  progress?: FeishuProgressReporter;
  minUpdateIntervalMs?: number;
  showStopButton?: boolean;
  showFooterStats?: boolean;
  completionNotify?: boolean;
  completionNotifyMinSeconds?: number;
  transientRetryBaseDelayMs?: number;
}

export class FeishuStreamSession implements ChannelStreamHandle {
  private readonly client: lark.Client;
  private readonly target: DeliveryTarget;
  private readonly signal?: AbortSignal;
  private readonly initialText: string;
  private readonly progress?: FeishuProgressReporter;
  private readonly minUpdateIntervalMs: number;
  private readonly showStopButton: boolean;
  private readonly showFooterStats: boolean;
  private readonly completionNotify: boolean;
  private readonly completionNotifyMinSeconds: number;
  private readonly transientRetryBaseDelayMs: number;
  private readonly startedAt = Date.now();
  private readonly cards: CardInstance[] = [];
  private activeCard: CardInstance | null = null;
  private rotating = false;
  private awaitingPresentation = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastContent: string;
  private lastContentIsTransient = true;
  private activeView: string;
  private activeTextPrefix: string | null = null;
  private frozenContent: string | null = null;
  private closing = false;
  private finished = false;
  private rotatedForCot = false;
  private lastFlushAt = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private pendingSnapshot: { content: string; transient: boolean } | null = null;

  private constructor(deps: FeishuStreamDeps, firstCard: CardInstance | null, initialText: string) {
    this.client = deps.client;
    this.target = deps.target;
    this.signal = deps.options?.signal;
    this.progress = deps.progress;
    this.minUpdateIntervalMs = deps.minUpdateIntervalMs ?? 180;
    this.showStopButton = deps.showStopButton ?? true;
    this.showFooterStats = deps.showFooterStats ?? true;
    this.completionNotify = deps.completionNotify ?? false;
    this.completionNotifyMinSeconds = deps.completionNotifyMinSeconds ?? 30;
    this.transientRetryBaseDelayMs = deps.transientRetryBaseDelayMs ?? 250;
    this.initialText = initialText;
    this.lastContent = initialText;
    this.activeView = initialText;
    this.activeCard = firstCard;
    if (firstCard) {
      this.cards.push(firstCard);
    }
  }

  static async create(deps: FeishuStreamDeps): Promise<FeishuStreamSession> {
    const initialText = deps.options?.initialText?.trim() || '已连接 Antigravity，正在思考…';
    const showStopButton = deps.showStopButton ?? true;
    // When native live CoT is enabled, defer creating the answer card until non-transient
    // answer text or finish() arrives so `message_cot` sits above the final reply in chat
    // and Feishu's chat list preview shows the final reply instead of "任务已完成".
    const firstCard = deps.progress?.isEnabled
      ? null
      : await FeishuStreamSession.createCard(
          deps.client,
          deps.target,
          streamPreview(initialText),
          deps.options?.signal,
          showStopButton,
        );
    return new FeishuStreamSession(deps, firstCard, initialText);
  }

  get messageId(): string {
    return this.activeCard?.messageId ?? '';
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(job, job);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private applyFrozenDedup(next: string): string {
    if (this.frozenContent === null || !next.startsWith(this.frozenContent)) {
      return next;
    }
    const rest = next.slice(this.frozenContent.length);
    return rest.trim().length > 0 ? rest : '';
  }

  private shownPrefixOf(text: string): string {
    const notice = '\n\n内容较长，生成完成后将分段发送完整回答。';
    return Buffer.byteLength(text, 'utf8') <= MAX_STREAM_BYTES
      ? text
      : streamTextPrefix(text, MAX_STREAM_BYTES - Buffer.byteLength(notice, 'utf8'));
  }

  private async ensureActiveCard(
    initialContent?: string,
    includeStopButton = this.showStopButton,
    signal: AbortSignal | null = this.signal ?? null,
  ): Promise<CardInstance> {
    if (this.activeCard && !this.rotating) return this.activeCard;
    const cardInitial = streamPreview(initialContent ?? this.initialText);
    const card = await FeishuStreamSession.createCard(
      this.client,
      this.target,
      cardInitial,
      signal ?? undefined,
      includeStopButton,
    );
    this.activeCard = card;
    this.activeView = initialContent ?? this.initialText;
    this.activeTextPrefix = null;
    this.cards.push(card);
    this.rotating = false;
    return card;
  }

  async pushProgress(event: ProgressEvent): Promise<void> {
    if (!this.progress) return;
    await this.progress.push(event);
    if (!this.rotatedForCot && this.progress.hasOpened && !this.finished && !this.closing) {
      this.rotatedForCot = true;
      this.clearFlushTimer();
      const pending = this.pendingSnapshot;
      this.pendingSnapshot = null;
      await this.enqueue(async () => {
        if (this.finished || this.closing) return;
        if (!this.activeCard || this.rotating) {
          if (pending) {
            await this.flushSnapshot(pending.content, pending.transient).catch(() => undefined);
          }
          return;
        }
        await this.rotateLocked(pending);
        this.awaitingPresentation = false;
      });
    }
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private async flushSnapshot(content: string, transient: boolean): Promise<void> {
    if (this.finished || this.closing) return;
    this.lastContent = content;
    this.lastContentIsTransient = transient;

    if (transient && !this.activeCard && (this.progress?.isEnabled || this.progress?.hasOpened)) {
      return;
    }

    const visible = transient ? content : this.applyFrozenDedup(content);
    if (visible === '') return;
    if (this.awaitingPresentation) return;

    const preview = streamPreview(visible);
    const card = await this.ensureActiveCard();
    await this.updateCardContent(card, preview);
    this.lastFlushAt = Date.now();
    this.activeView = visible;
    const prevPrefix =
      this.frozenContent !== null && content.startsWith(this.frozenContent)
        ? this.frozenContent
        : '';
    this.activeTextPrefix = transient ? null : prevPrefix + this.shownPrefixOf(visible);
  }

  async setContent(
    content: string,
    opts?: { transient?: boolean; final?: boolean },
  ): Promise<void> {
    if (this.finished || this.closing) return;
    const transient = opts?.transient ?? false;
    const next = String(content ?? '') || '…';

    if (this.minUpdateIntervalMs <= 0 || opts?.final) {
      this.clearFlushTimer();
      this.pendingSnapshot = null;
      return this.enqueue(() => this.flushSnapshot(next, transient));
    }

    const elapsed = Date.now() - this.lastFlushAt;
    if (elapsed >= this.minUpdateIntervalMs && !this.flushTimer) {
      this.pendingSnapshot = null;
      return this.enqueue(() => this.flushSnapshot(next, transient));
    }

    this.pendingSnapshot = { content: next, transient };
    if (!this.flushTimer) {
      const waitMs = Math.max(10, this.minUpdateIntervalMs - elapsed);
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        const snap = this.pendingSnapshot;
        this.pendingSnapshot = null;
        if (snap && !this.finished && !this.closing) {
          void this.enqueue(() => this.flushSnapshot(snap.content, snap.transient));
        }
      }, waitMs);
      this.flushTimer.unref?.();
    }
  }

  private async rotateLocked(
    pending: { content: string; transient: boolean } | null,
  ): Promise<void> {
    if (this.rotating || this.finished || this.closing) return;
    if (!this.activeCard) {
      this.awaitingPresentation = true;
      return;
    }
    if (pending) {
      await this.flushSnapshot(pending.content, pending.transient).catch(() => undefined);
    }
    this.rotating = true;
    this.awaitingPresentation = true;
    const cardToClose = this.activeCard;
    const shownPrefix = this.shownPrefixOf(this.activeView);
    try {
      await this.updateCardContent(
        cardToClose,
        `${streamPreview(shownPrefix)}\n\n⤵️ 最终结果见下方`,
      );
      if (this.activeTextPrefix !== null) {
        this.frozenContent = this.activeTextPrefix;
      }
    } catch {
      // Non-fatal: do not block approval/question presentation
    } finally {
      await this.finishCard(cardToClose, null, null).catch(() => undefined);
    }
  }

  async rotate(): Promise<void> {
    if (this.finished || this.closing) return;
    this.clearFlushTimer();
    const pending = this.pendingSnapshot;
    this.pendingSnapshot = null;
    return this.enqueue(() => this.rotateLocked(pending));
  }

  interactionPresented(): void {
    this.awaitingPresentation = false;
  }

  async finish(
    finalContent: string,
    meta?: StreamFinishMeta,
  ): Promise<{ providerMessageIds: string[] }> {
    this.closing = true;
    this.clearFlushTimer();
    const pending = this.pendingSnapshot;
    this.pendingSnapshot = null;
    await this.progress?.finish('completed');
    const result = await this.enqueue(async () => {
      if (this.finished) {
        return {
          providerMessageIds: this.cards.map((c) => c.messageId),
        };
      }
      this.finished = true;
      this.awaitingPresentation = false;
      this.lastContent = finalContent || pending?.content || this.lastContent;
      this.lastContentIsTransient = false;

      const finalView = this.applyFrozenDedup(this.lastContent) || this.lastContent;
      const chunks = splitStreamContent(finalView);
      const footerText = this.showFooterStats ? formatRuntimeFooter(meta) : null;

      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const isLastChunk = i === chunks.length - 1;
        let card: CardInstance;
        if (i === 0) {
          const isNewCard = !this.activeCard || this.rotating;
          card = await this.ensureActiveCard(chunk, false, null);
          if (!isNewCard) {
            try {
              await this.updateCardContent(card, chunk, null);
            } catch (err) {
              await this.finishCard(card, isLastChunk ? footerText : null, null).catch(() => undefined);
              throw err;
            }
          }
        } else {
          card = await FeishuStreamSession.createCard(
            this.client,
            this.target,
            chunk,
            undefined,
            false,
          );
          this.cards.push(card);
          try {
            await this.updateCardContent(card, chunk, null);
          } catch (err) {
            await this.finishCard(card, isLastChunk ? footerText : null, null).catch(() => undefined);
            throw err;
          }
        }
        await this.finishCard(card, isLastChunk ? footerText : null, null);
      }
      return {
        providerMessageIds: this.cards.map((c) => c.messageId),
      };
    });

    if (this.completionNotify) {
      const elapsedMs = meta?.durationMs ?? Date.now() - this.startedAt;
      if (elapsedMs >= this.completionNotifyMinSeconds * 1000) {
        await this.sendCompletionNotify(elapsedMs);
      }
    }

    return result;
  }

  async abort(reason?: string): Promise<void> {
    this.closing = true;
    this.clearFlushTimer();
    this.pendingSnapshot = null;
    await this.progress?.finish('error', reason);
    await this.enqueue(async () => {
      if (this.finished) return;
      this.finished = true;
      this.awaitingPresentation = false;
      let card: CardInstance | null = null;
      try {
        const prefix =
          !this.activeCard || this.rotating || this.lastContentIsTransient
            ? ''
            : `${this.activeView}\n\n`;
        const abortText = `${prefix}⚠️ 任务已中止：${reason || '已取消'}`;
        const isNewCard = !this.activeCard || this.rotating;
        card = await this.ensureActiveCard(abortText, false, null);
        if (!isNewCard) {
          await this.updateCardContent(card, abortText, null).catch(() => undefined);
        }
        await this.finishCard(card, null, null);
      } catch {
        if (card) {
          await this.finishCard(card, null, null).catch(() => undefined);
        }
      }
    });
  }

  private async delayMs(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  private async callCardKitWithSequenceRetry<T extends { code?: number; msg?: string }>(
    card: CardInstance,
    op: string,
    fn: (seq: number) => Promise<T>,
    signal: AbortSignal | null = this.signal ?? null,
  ): Promise<T> {
    let seqRetries = 0;
    let transientRetries = 0;
    while (true) {
      const seq = ++card.sequence;
      try {
        const resp = await withTimeout(fn(seq), CARD_OPERATION_TIMEOUT_MS, op, signal ?? undefined);
        if (resp?.code && resp.code !== 0) {
          if (seqRetries === 0 && isSequenceConflictError(resp)) {
            card.sequence += 10;
            seqRetries += 1;
            continue;
          }
          if (transientRetries < 2 && isTransientCardKitError(resp)) {
            transientRetries += 1;
            await this.delayMs(this.transientRetryBaseDelayMs * transientRetries);
            continue;
          }
          return resp;
        }
        return resp;
      } catch (err) {
        if (seqRetries === 0 && isSequenceConflictError(err)) {
          card.sequence += 10;
          seqRetries += 1;
          continue;
        }
        if (transientRetries < 2 && isTransientCardKitError(err)) {
          transientRetries += 1;
          await this.delayMs(this.transientRetryBaseDelayMs * transientRetries);
          continue;
        }
        throw err;
      }
    }
  }

  private async patchCardElementContent(
    card: CardInstance,
    content: string,
    signal: AbortSignal | null = this.signal ?? null,
  ): Promise<void> {
    const resp = await this.callCardKitWithSequenceRetry(
      card,
      'cardElement.patch',
      (seq) =>
        this.client.cardkit.v1.cardElement.patch({
          path: { card_id: card.cardId, element_id: STREAM_ELEMENT_ID },
          data: {
            partial_element: JSON.stringify({ content }),
            sequence: seq,
            uuid: `patch_${card.cardId}_${seq}`,
          },
        }),
      signal,
    );
    assertFeishuOk('cardElement.patch', resp);
    card.content = content;
  }

  private async tryReopenStreamingMode(
    card: CardInstance,
    signal: AbortSignal | null = this.signal ?? null,
  ): Promise<boolean> {
    try {
      const resp = await this.callCardKitWithSequenceRetry(
        card,
        'card.settings(reopen)',
        (seq) =>
          this.client.cardkit.v1.card.settings({
            path: { card_id: card.cardId },
            data: {
              settings: JSON.stringify({
                config: {
                  update_multi: true,
                  streaming_mode: true,
                },
              }),
              sequence: seq,
              uuid: `reopen_${card.cardId}_${seq}`,
            },
          }),
        signal,
      );
      return !resp?.code || resp.code === 0;
    } catch {
      return false;
    }
  }

  private async updateCardContent(
    card: CardInstance,
    content: string,
    signal: AbortSignal | null = this.signal ?? null,
  ): Promise<void> {
    if (content === card.content) return;

    if (card.streamingClosedByServer) {
      await this.patchCardElementContent(card, content, signal);
      return;
    }

    const sendStreamContent = () =>
      this.callCardKitWithSequenceRetry(
        card,
        'cardElement.content',
        (seq) =>
          this.client.cardkit.v1.cardElement.content({
            path: { card_id: card.cardId, element_id: STREAM_ELEMENT_ID },
            data: {
              content,
              sequence: seq,
              uuid: `content_${card.cardId}_${seq}`,
            },
          }),
        signal,
      );

    let firstFailure: unknown = null;
    try {
      const resp = await sendStreamContent();
      if (!resp?.code || resp.code === 0) {
        card.content = content;
        return;
      }
      firstFailure = resp;
    } catch (err) {
      firstFailure = err;
    }

    if (!isStreamingModeClosedError(firstFailure)) {
      if (firstFailure instanceof Error) throw firstFailure;
      assertFeishuOk('cardElement.content', firstFailure as { code?: number; msg?: string });
      return;
    }

    // Feishu auto-closes streaming mode after ~10 minutes. Try reopening once; if that
    // fails (or streaming update still rejects), switch this card to in-place element PATCH.
    const reopened = await this.tryReopenStreamingMode(card, signal);
    if (reopened) {
      try {
        const retryResp = await sendStreamContent();
        if (!retryResp?.code || retryResp.code === 0) {
          card.content = content;
          return;
        }
        if (!isStreamingModeClosedError(retryResp)) {
          assertFeishuOk('cardElement.content', retryResp);
          return;
        }
      } catch (err) {
        if (!isStreamingModeClosedError(err)) throw err;
      }
    }

    card.streamingClosedByServer = true;
    await this.patchCardElementContent(card, content, signal);
  }

  private async removeStopButton(
    card: CardInstance,
    signal: AbortSignal | null = null,
  ): Promise<void> {
    if (!card.hasStopButton) return;
    const delFn = this.client.cardkit?.v1?.cardElement?.delete;
    if (typeof delFn !== 'function') {
      card.hasStopButton = false;
      return;
    }
    try {
      await this.callCardKitWithSequenceRetry(
        card,
        'cardElement.delete(stop)',
        (seq) =>
          delFn.call(this.client.cardkit.v1.cardElement, {
            path: { card_id: card.cardId, element_id: STOP_BAR_ELEMENT_ID },
            data: {
              sequence: seq,
              uuid: `del_stop_${card.cardId}_${seq}`,
            },
          }),
        signal,
      );
    } catch {
      // Non-fatal: removing the stop bar must never break card finalization
    } finally {
      card.hasStopButton = false;
    }
  }

  private async appendFooterStats(
    card: CardInstance,
    footerText: string,
    signal: AbortSignal | null = null,
  ): Promise<void> {
    const createFn = this.client.cardkit?.v1?.cardElement?.create;
    if (typeof createFn !== 'function') return;
    try {
      await this.callCardKitWithSequenceRetry(
        card,
        'cardElement.create(footer)',
        (seq) =>
          createFn.call(this.client.cardkit.v1.cardElement, {
            path: { card_id: card.cardId },
            data: {
              type: 'insert_after',
              target_element_id: STREAM_ELEMENT_ID,
              elements: JSON.stringify([
                {
                  tag: 'markdown',
                  element_id: FOOTER_ELEMENT_ID,
                  content: `<font color='grey'>${footerText}</font>`,
                },
              ]),
              sequence: seq,
              uuid: `footer_${card.cardId}_${seq}`,
            },
          }),
        signal,
      );
    } catch {
      // Non-fatal: footer stats are decorative
    }
  }

  private async sendCompletionNotify(elapsedMs: number): Promise<void> {
    const text = `✅ 回复已完成（耗时 ${formatTurnDuration(elapsedMs)}）`;
    try {
      await withTimeout(
        this.target.replyToMessageId
          ? this.client.im.v1.message.reply({
              path: { message_id: this.target.replyToMessageId },
              data: {
                msg_type: 'text',
                content: JSON.stringify({ text }),
                ...(this.target.replyInThread ? { reply_in_thread: true } : {}),
              },
            })
          : this.client.im.v1.message.create({
              params: { receive_id_type: 'chat_id' },
              data: {
                receive_id: this.target.chatId,
                msg_type: 'text',
                content: JSON.stringify({ text }),
              },
            }),
        COMPLETION_NOTIFY_TIMEOUT_MS,
        'completionNotify',
      );
    } catch {
      // Non-fatal: completion push must never fail the turn
    }
  }

  private async finishCard(
    card: CardInstance,
    footerText?: string | null,
    signal: AbortSignal | null = null,
  ): Promise<void> {
    await this.removeStopButton(card, signal);
    if (footerText) {
      await this.appendFooterStats(card, footerText, signal);
    }
    const configPayload = card.streamingClosedByServer
      ? { summary: { content: summaryOf(card.content) } }
      : {
          streaming_mode: false,
          summary: { content: summaryOf(card.content) },
        };
    try {
      const resp = await this.callCardKitWithSequenceRetry(
        card,
        'card.settings',
        (seq) =>
          this.client.cardkit.v1.card.settings({
            path: { card_id: card.cardId },
            data: {
              settings: JSON.stringify({ config: configPayload }),
              sequence: seq,
              uuid: `settings_${card.cardId}_${seq}`,
            },
          }),
        signal,
      );
      if (resp?.code && resp.code !== 0) {
        if (isStreamingModeClosedError(resp)) {
          card.streamingClosedByServer = true;
          return;
        }
        assertFeishuOk('card.settings', resp);
      }
    } catch (err) {
      if (isStreamingModeClosedError(err)) {
        card.streamingClosedByServer = true;
        return;
      }
      throw err;
    }
  }

  private static async createCard(
    client: lark.Client,
    target: DeliveryTarget,
    initialContent: string,
    signal?: AbortSignal,
    showStopButton = true,
  ): Promise<CardInstance> {
    const includeStop = Boolean(showStopButton && target.chatKey);
    const createResp = await withTimeout(
      client.cardkit.v1.card.create({
        data: {
          type: 'card_json',
          data: JSON.stringify(
            buildStreamingCardJson(initialContent, {
              showStopButton: includeStop,
              target,
            }),
          ),
        },
      }),
      CARD_OPERATION_TIMEOUT_MS,
      'card.create',
      signal,
    );
    assertFeishuOk('card.create', createResp);
    const cardId = createResp.data?.card_id;
    if (!cardId) {
      throw new Error('Feishu card.create returned no card_id');
    }

    const msgContent = JSON.stringify({ type: 'card', data: { card_id: cardId } });
    const msgResp = await withTimeout(
      target.replyToMessageId
        ? client.im.v1.message.reply({
            path: { message_id: target.replyToMessageId },
            data: {
              msg_type: 'interactive',
              content: msgContent,
              ...(target.replyInThread ? { reply_in_thread: true } : {}),
            },
          })
        : client.im.v1.message.create({
            params: { receive_id_type: 'chat_id' },
            data: {
              receive_id: target.chatId,
              msg_type: 'interactive',
              content: msgContent,
            },
          }),
      CARD_OPERATION_TIMEOUT_MS,
      'card.send',
      signal,
    );
    assertFeishuOk('card.send', msgResp);
    const messageId = msgResp.data?.message_id;
    if (!messageId) {
      throw new Error('Feishu card.send returned no message_id');
    }

    return {
      cardId,
      messageId,
      content: initialContent,
      sequence: 0,
      streamingClosedByServer: false,
      hasStopButton: includeStop,
    };
  }
}
