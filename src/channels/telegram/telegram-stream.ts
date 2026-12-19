import type {
  ChannelStreamHandle,
  DeliveryTarget,
  ProgressEvent,
} from '../../semantic/types.js';
import type { TelegramApiClient } from './telegram-api.js';
import {
  escapeTelegramHtml,
  renderTelegramHtml,
  splitTelegramText,
} from './telegram-render.js';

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
      await this.ensurePlaceholder(this.opts.initialText);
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

  async setContent(content: string, opts?: { transient?: boolean; final?: boolean }): Promise<void> {
    if (this.closed) return;
    this.latestContent = content;
    if (opts?.final) {
      this.progressLine = '';
      await this.flushNow();
      return;
    }
    this.scheduleFlush();
  }

  async pushProgress(event: ProgressEvent): Promise<void> {
    if (this.closed || !this.opts.showProgress) return;
    if (event.kind === 'thought') {
      this.progressLine = `💭 <i>${escapeTelegramHtml(event.title.slice(0, 120))}</i>`;
    } else if (event.kind === 'tool_start') {
      this.progressLine = `🔧 <i>正在执行: ${escapeTelegramHtml(event.title.slice(0, 120))}</i>`;
    } else if (event.kind === 'tool_end') {
      const icon = event.isError ? '⚠️' : '✅';
      this.progressLine = `${icon} <i>${escapeTelegramHtml(event.title.slice(0, 120))}</i>`;
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.closed) return;
    const elapsed = Date.now() - this.lastEditAt;
    const delay = Math.max(0, this.opts.editIntervalMs - elapsed);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.pendingFlush = this.pendingFlush.then(() => this.flushNow()).catch(() => undefined);
    }, delay);
    this.flushTimer.unref?.();
  }

  private buildStreamHtml(): string {
    const body = this.latestContent.trim();
    const maxPreview = Math.max(400, this.opts.maxChars - 160);
    const clippedBody =
      body.length > maxPreview ? `${body.slice(0, maxPreview)}\n\n…` : body;
    const parts: string[] = [];
    if (clippedBody) {
      parts.push(renderTelegramHtml(clippedBody));
    }
    if (this.progressLine) {
      parts.push(this.progressLine);
    }
    return parts.join('\n\n') || '⏳ 思考中…';
  }

  private async flushNow(): Promise<void> {
    if (this.closed) return;
    const html = this.buildStreamHtml();
    if (html === this.lastEditedHtml && this.currentMessageId !== null) {
      return;
    }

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
  }

  async rotate(): Promise<void> {
    if (this.closed) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.pendingFlush;
    if (this.latestContent.trim() || this.progressLine) {
      await this.flushNow().catch(() => undefined);
    }
    // Detach current message so subsequent content opens a fresh message below the interactive card
    this.currentMessageId = null;
    this.latestContent = '';
    this.progressLine = '';
    this.lastEditedHtml = '';
  }

  interactionPresented(): void {
    this.progressLine = '';
  }

  async finish(finalContent: string): Promise<{ providerMessageIds: string[] }> {
    this.closed = true;
    this.stopTimers();
    await this.pendingFlush;

    const text = finalContent.trim() || this.latestContent.trim();
    if (!text) {
      return { providerMessageIds: [...this.sentMessageIds] };
    }

    const chunks = splitTelegramText(text, this.opts.maxChars);
    for (let i = 0; i < chunks.length; i++) {
      const html = renderTelegramHtml(chunks[i]);
      if (i === 0 && this.currentMessageId !== null) {
        await this.opts.api.editMessageText({
          chat_id: this.opts.target.chatId,
          message_id: this.currentMessageId,
          text: html,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        });
      } else {
        const sent = await this.opts.api.sendMessage({
          chat_id: this.opts.target.chatId,
          text: html,
          parse_mode: 'HTML',
          message_thread_id: this.numericThreadId,
          reply_to_message_id: this.sentMessageIds.length === 0 ? this.numericReplyId : undefined,
          disable_web_page_preview: true,
        });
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
