import type * as lark from '@larksuiteoapi/node-sdk';
import type { ChannelStreamHandle, DeliveryTarget, StreamOptions } from '../../semantic/types.js';
import type { FeishuProgressReporter } from './feishu-progress.js';

export const STREAM_ELEMENT_ID = 'stream_md';
export const MAX_STREAM_CHARS = 28_000;
const CARD_OPERATION_TIMEOUT_MS = 15_000;

export function streamTextPrefix(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // Keep UTF-16 surrogate pair intact when boundary lands inside an emoji
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function splitStreamContent(text: string, maxChars = MAX_STREAM_CHARS): string[] {
  if (!text) return ['…'];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    const prefix = streamTextPrefix(remaining, maxChars);
    let end = prefix.lastIndexOf('\n') + 1;
    if (end < maxChars * 0.6) end = prefix.length;
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function streamPreview(text: string): string {
  if (text.length <= MAX_STREAM_CHARS) return text;
  const notice = '\n\n内容较长，生成完成后将分段发送完整回答。';
  return streamTextPrefix(text, MAX_STREAM_CHARS - notice.length) + notice;
}

function summaryOf(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '回答完成';
  return clean.length > 60 ? `${clean.slice(0, 57)}…` : clean;
}

function buildStreamingCardJson(initialText: string) {
  return {
    schema: '2.0',
    config: {
      streaming_mode: true,
      summary: { content: '正在生成…' },
      streaming_config: {
        print_frequency_ms: { default: 70 },
        print_step: { default: 1 },
        print_strategy: 'fast',
      },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          element_id: STREAM_ELEMENT_ID,
          content: initialText,
        },
      ],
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
}

export interface FeishuStreamDeps {
  client: lark.Client;
  target: DeliveryTarget;
  options?: StreamOptions;
  progress?: FeishuProgressReporter;
  minUpdateIntervalMs?: number;
}

export class FeishuStreamSession implements ChannelStreamHandle {
  private readonly client: lark.Client;
  private readonly target: DeliveryTarget;
  private readonly signal?: AbortSignal;
  private readonly initialText: string;
  private readonly progress?: FeishuProgressReporter;
  private readonly minUpdateIntervalMs: number;
  private readonly cards: CardInstance[] = [];
  private activeCard!: CardInstance;
  private rotating = false;
  private awaitingPresentation = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastContent: string;
  private lastContentIsTransient = true;
  private activeView: string;
  private activeTextPrefix: string | null = null;
  private frozenContent: string | null = null;
  private finished = false;
  private lastFlushAt = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private pendingSnapshot: { content: string; transient: boolean } | null = null;

  private constructor(deps: FeishuStreamDeps, firstCard: CardInstance, initialText: string) {
    this.client = deps.client;
    this.target = deps.target;
    this.signal = deps.options?.signal;
    this.progress = deps.progress;
    this.minUpdateIntervalMs = deps.minUpdateIntervalMs ?? 180;
    this.initialText = initialText;
    this.lastContent = initialText;
    this.activeView = initialText;
    this.activeCard = firstCard;
    this.cards.push(firstCard);
  }

  static async create(deps: FeishuStreamDeps): Promise<FeishuStreamSession> {
    const initialText = deps.options?.initialText?.trim() || '已连接 Antigravity，正在思考…';
    const firstCard = await FeishuStreamSession.createCard(
      deps.client,
      deps.target,
      streamPreview(initialText),
      deps.options?.signal,
    );
    return new FeishuStreamSession(deps, firstCard, initialText);
  }

  get messageId(): string {
    return this.activeCard.messageId;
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
    return text.length <= MAX_STREAM_CHARS
      ? text
      : streamTextPrefix(text, MAX_STREAM_CHARS - notice.length);
  }

  private async ensureActiveCard(): Promise<CardInstance> {
    if (!this.rotating) return this.activeCard;
    const card = await FeishuStreamSession.createCard(
      this.client,
      this.target,
      streamPreview(this.initialText),
      this.signal,
    );
    this.activeCard = card;
    this.activeView = this.initialText;
    this.activeTextPrefix = null;
    this.cards.push(card);
    this.rotating = false;
    return card;
  }

  async pushProgress(event: {
    kind: 'thought' | 'tool_start' | 'tool_end';
    title: string;
    detail?: string;
  }): Promise<void> {
    if (this.progress) {
      await this.progress.push(event);
    }
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private async flushSnapshot(content: string, transient: boolean): Promise<void> {
    if (this.finished) return;
    this.lastContent = content;
    this.lastContentIsTransient = transient;

    const visible = transient ? content : this.applyFrozenDedup(content);
    if (visible === '') return;
    if (this.awaitingPresentation) return;

    const card = await this.ensureActiveCard();
    const preview = streamPreview(visible);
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
    if (this.finished) return;
    const transient = opts?.transient ?? false;
    const next = String(content ?? '') || '…';
    this.lastContent = next;
    this.lastContentIsTransient = transient;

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
        if (snap && !this.finished) {
          void this.enqueue(() => this.flushSnapshot(snap.content, snap.transient));
        }
      }, waitMs);
    }
  }

  async rotate(): Promise<void> {
    this.clearFlushTimer();
    const pending = this.pendingSnapshot;
    this.pendingSnapshot = null;
    return this.enqueue(async () => {
      if (this.rotating || this.finished) return;
      if (pending) {
        await this.flushSnapshot(pending.content, pending.transient).catch(() => undefined);
      }
      this.rotating = true;
      this.awaitingPresentation = true;
      const shownPrefix = this.shownPrefixOf(this.activeView);
      try {
        await this.updateCardContent(
          this.activeCard,
          `${streamPreview(shownPrefix)}\n\n⤵️ 最终结果见下方`,
        );
        if (this.activeTextPrefix !== null) {
          this.frozenContent = this.activeTextPrefix;
        }
        await this.finishCard(this.activeCard);
      } catch {
        // Non-fatal: do not block approval/question presentation
      }
    });
  }

  interactionPresented(): void {
    this.awaitingPresentation = false;
  }

  async finish(finalContent: string): Promise<{ providerMessageIds: string[] }> {
    this.clearFlushTimer();
    this.pendingSnapshot = null;
    await this.progress?.finish('completed');
    return await this.enqueue(async () => {
      this.finished = true;
      this.awaitingPresentation = false;
      this.lastContent = finalContent || this.lastContent;
      this.lastContentIsTransient = false;

      const finalView = this.applyFrozenDedup(this.lastContent) || this.lastContent;
      const chunks = splitStreamContent(finalView);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const card =
          i === 0
            ? await this.ensureActiveCard()
            : await FeishuStreamSession.createCard(
                this.client,
                this.target,
                chunk,
                this.signal,
              );
        if (i > 0) this.cards.push(card);
        await this.updateCardContent(card, chunk);
        await this.finishCard(card);
      }
      return {
        providerMessageIds: this.cards.map((c) => c.messageId),
      };
    });
  }

  async abort(reason?: string): Promise<void> {
    await this.progress?.finish('error', reason);
    await this.enqueue(async () => {
      if (this.finished) return;
      this.finished = true;
      this.awaitingPresentation = false;
      try {
        const card = await this.ensureActiveCard();
        const prefix = this.lastContentIsTransient ? '' : `${this.activeView}\n\n`;
        await this.updateCardContent(card, `${prefix}⚠️ 任务已中止：${reason || '已取消'}`);
        await this.finishCard(card);
      } catch {
        // ignore cleanup failure
      }
    });
  }

  private async updateCardContent(card: CardInstance, content: string): Promise<void> {
    if (content === card.content) return;
    const seq = ++card.sequence;
    const resp = await withTimeout(
      this.client.cardkit.v1.cardElement.content({
        path: { card_id: card.cardId, element_id: STREAM_ELEMENT_ID },
        data: {
          content,
          sequence: seq,
          uuid: `content_${card.cardId}_${seq}`,
        },
      }),
      CARD_OPERATION_TIMEOUT_MS,
      'cardElement.content',
      this.signal,
    );
    assertFeishuOk('cardElement.content', resp);
    card.content = content;
  }

  private async finishCard(card: CardInstance): Promise<void> {
    const seq = ++card.sequence;
    const resp = await withTimeout(
      this.client.cardkit.v1.card.settings({
        path: { card_id: card.cardId },
        data: {
          settings: JSON.stringify({
            config: {
              streaming_mode: false,
              summary: { content: summaryOf(card.content) },
            },
          }),
          sequence: seq,
          uuid: `settings_${card.cardId}_${seq}`,
        },
      }),
      CARD_OPERATION_TIMEOUT_MS,
      'card.settings',
      this.signal,
    );
    assertFeishuOk('card.settings', resp);
  }

  private static async createCard(
    client: lark.Client,
    target: DeliveryTarget,
    initialContent: string,
    signal?: AbortSignal,
  ): Promise<CardInstance> {
    const createResp = await withTimeout(
      client.cardkit.v1.card.create({
        data: {
          type: 'card_json',
          data: JSON.stringify(buildStreamingCardJson(initialContent)),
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

    return { cardId, messageId, content: initialContent, sequence: 0 };
  }
}
