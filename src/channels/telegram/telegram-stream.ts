import type {
  ChannelStreamHandle,
  DeliveryTarget,
  ProgressEvent,
} from '../../semantic/types.js';
import { TelegramApiError, type TelegramApiClient } from './telegram-api.js';
import {
  escapeTelegramHtml,
  renderTelegramHtml,
  splitTelegramText,
} from './telegram-render.js';

function clipSafeUtf16(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && end < text.length) {
    const before = text.charCodeAt(end - 1);
    const after = text.charCodeAt(end);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

export interface TelegramStreamOptions {
  api: TelegramApiClient;
  target: DeliveryTarget;
  editIntervalMs: number;
  maxChars: number;
  showProgress: boolean;
  initialText?: string;
}

export class TelegramStreamHandle implements ChannelStreamHandle {
  private currentMessageId: number | null = null;
  private readonly sentMessageIds: string[] = [];
  private latestContent = '';
  private contentGeneration = 0;
  private progressLine = '';
  private lastEditedHtml = '';
  private lastEditAt = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private typingTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private pendingFlush: Promise<void> = Promise.resolve();

  constructor(private readonly opts: TelegramStreamOptions) {}

  get messageId(): string {
    return this.currentMessageId ? String(this.currentMessageId) : '';
  }

  private get numericThreadId(): number | undefined {
    if (!this.opts.target.threadId) return undefined;
    const n = Number(this.opts.target.threadId);
    return Number.isFinite(n) ? n : undefined;
  }

  private get numericReplyId(): number | undefined {
    if (!this.opts.target.replyToMessageId) return undefined;
    const n = Number(this.opts.target.replyToMessageId);
    return Number.isFinite(n) ? n : undefined;
  }

  async open(): Promise<void> {
    this.startTypingLoop();
    if (this.opts.initialText) {
      try {
        await this.ensurePlaceholder(this.opts.initialText);
      } catch (err) {
        this.closed = true;
        this.stopTimers();
        throw err;
      }
    }
  }

  private startTypingLoop(): void {
    const sendTyping = () => {
      if (this.closed) return;
      void this.opts.api
        .sendChatAction({
          chat_id: this.opts.target.chatId,
          action: 'typing',
          message_thread_id: this.numericThreadId,
        })
        .catch(() => undefined);
    };
    sendTyping();
    this.typingTimer = setInterval(sendTyping, 4000);
    this.typingTimer.unref?.();
  }

  private stopTimers(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.typingTimer) {
      clearInterval(this.typingTimer);
      this.typingTimer = null;
    }
  }

  private async ensurePlaceholder(initialText: string): Promise<void> {
    if (this.currentMessageId !== null) return;
    const sent = await this.opts.api.sendMessage({
      chat_id: this.opts.target.chatId,
      text: renderTelegramHtml(initialText),
      parse_mode: 'HTML',
      message_thread_id: this.numericThreadId,
      reply_to_message_id: this.sentMessageIds.length === 0 ? this.numericReplyId : undefined,
      disable_web_page_preview: true,
    });
    this.currentMessageId = sent.message_id;
    this.sentMessageIds.push(String(sent.message_id));
    this.lastEditAt = Date.now();
  }

  private enqueueFlush<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.pendingFlush.then(fn, fn);
    this.pendingFlush = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async setContent(content: string, opts?: { transient?: boolean; final?: boolean }): Promise<void> {
    if (this.closed) return;
    this.latestContent = content;
    this.contentGeneration += 1;
    if (opts?.final) {
      this.progressLine = '';
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      await this.enqueueFlush(() => this.flushNow());
      return;
    }
    this.scheduleFlush();
  }

  async pushProgress(event: ProgressEvent): Promise<void> {
    if (this.closed || !this.opts.showProgress) return;
    const clippedTitle = clipSafeUtf16(event.title, 120);
    if (event.kind === 'thought') {
      this.progressLine = `💭 <i>${escapeTelegramHtml(clippedTitle)}</i>`;
    } else if (event.kind === 'tool_start') {
      this.progressLine = `🔧 <i>正在执行: ${escapeTelegramHtml(clippedTitle)}</i>`;
    } else if (event.kind === 'tool_end') {
      const icon = event.isError ? '⚠️' : '✅';
      this.progressLine = `${icon} <i>${escapeTelegramHtml(clippedTitle)}</i>`;
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.closed) return;
    const now = Date.now();
    const delay = Math.max(0, this.lastEditAt + this.opts.editIntervalMs - now);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.enqueueFlush(() => this.flushNow()).catch(() => undefined);
    }, delay);
    this.flushTimer.unref?.();
  }

  private buildStreamHtml(): string {
    const body = this.latestContent.trim();
    const maxPreview = Math.max(400, this.opts.maxChars - 160);
    const clippedBody =
      body.length > maxPreview ? `${clipSafeUtf16(body, maxPreview)}\n\n…` : body;
    const parts: string[] = [];
    if (clippedBody) {
      parts.push(renderTelegramHtml(clippedBody));
    }
    if (this.progressLine) {
      parts.push(this.progressLine);
    }
    return parts.join('\n\n') || '⏳ 思考中…';
  }

  private applyRateLimitBackoff(err: TelegramApiError): number {
    const retrySec =
      typeof err.retryAfterSeconds === 'number' &&
      Number.isFinite(err.retryAfterSeconds) &&
      err.retryAfterSeconds > 0
        ? err.retryAfterSeconds
        : 3;
    const delayMs = retrySec * 1000;
    this.lastEditAt = Math.max(this.lastEditAt, Date.now() + delayMs);
    return delayMs;
  }

  private async flushNow(): Promise<void> {
    if (this.closed) return;
    const html = this.buildStreamHtml();
    if (html === this.lastEditedHtml && this.currentMessageId !== null) {
      return;
    }

    try {
      if (this.currentMessageId === null) {
        const sent = await this.opts.api.sendMessage({
          chat_id: this.opts.target.chatId,
          text: html,
          parse_mode: 'HTML',
          message_thread_id: this.numericThreadId,
          reply_to_message_id: this.sentMessageIds.length === 0 ? this.numericReplyId : undefined,
          disable_web_page_preview: true,
        });
        this.currentMessageId = sent.message_id;
        this.sentMessageIds.push(String(sent.message_id));
      } else {
        await this.opts.api.editMessageText({
          chat_id: this.opts.target.chatId,
          message_id: this.currentMessageId,
          text: html,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        });
      }
      this.lastEditedHtml = html;
      this.lastEditAt = Date.now();
    } catch (err) {
      if (err instanceof TelegramApiError && err.errorCode === 429) {
        this.applyRateLimitBackoff(err);
        if (!this.closed) {
          this.scheduleFlush();
        }
        return;
      }
      throw err;
    }
  }

  async rotate(): Promise<void> {
    if (this.closed) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const genAtRotate = this.contentGeneration;
    await this.enqueueFlush(async () => {
      if (this.closed) return;
      if (this.latestContent.trim() || this.progressLine) {
        await this.flushNow().catch(() => undefined);
      }
      // Detach current message so subsequent content opens a fresh message below the interactive card
      this.currentMessageId = null;
      if (this.contentGeneration === genAtRotate) {
        this.latestContent = '';
      }
      this.progressLine = '';
      this.lastEditedHtml = '';
    });
  }

  interactionPresented(): void {
    this.progressLine = '';
  }

  private async withRateLimitRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await fn();
      } catch (err) {
        if (attempt < maxRetries && err instanceof TelegramApiError && err.errorCode === 429) {
          attempt += 1;
          const rawDelay = this.applyRateLimitBackoff(err);
          const boundedDelay = Math.min(rawDelay, 30_000);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, boundedDelay);
            timer.unref?.();
          });
          continue;
        }
        throw err;
      }
    }
  }

  async finish(finalContent: string): Promise<{ providerMessageIds: string[] }> {
    this.closed = true;
    this.stopTimers();
    await this.pendingFlush;

    const text = finalContent.trim() || this.latestContent.trim();
    if (!text) {
      if (this.currentMessageId !== null) {
        await this.withRateLimitRetry(() =>
          this.opts.api.editMessageText({
            chat_id: this.opts.target.chatId,
            message_id: this.currentMessageId!,
            text: '✅ 已完成',
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          }),
        ).catch(() => undefined);
      }
      return { providerMessageIds: [...this.sentMessageIds] };
    }

    const chunks = splitTelegramText(text, this.opts.maxChars);
    for (let i = 0; i < chunks.length; i++) {
      const html = renderTelegramHtml(chunks[i]);
      if (i === 0 && this.currentMessageId !== null) {
        await this.withRateLimitRetry(() =>
          this.opts.api.editMessageText({
            chat_id: this.opts.target.chatId,
            message_id: this.currentMessageId!,
            text: html,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          }),
        );
      } else {
        const sent = await this.withRateLimitRetry(() =>
          this.opts.api.sendMessage({
            chat_id: this.opts.target.chatId,
            text: html,
            parse_mode: 'HTML',
            message_thread_id: this.numericThreadId,
            reply_to_message_id: this.sentMessageIds.length === 0 ? this.numericReplyId : undefined,
            disable_web_page_preview: true,
          }),
        );
        this.sentMessageIds.push(String(sent.message_id));
      }
    }

    return { providerMessageIds: [...this.sentMessageIds] };
  }

  async abort(reason?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopTimers();
    await this.pendingFlush;
    const text = reason ? `⚠️ ${reason}` : '⚠️ 已取消';
    if (this.currentMessageId !== null) {
      await this.opts.api
        .editMessageText({
          chat_id: this.opts.target.chatId,
          message_id: this.currentMessageId,
          text: escapeTelegramHtml(text),
          parse_mode: 'HTML',
        })
        .catch(() => undefined);
    }
  }
}
