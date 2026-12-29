import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, resolve, sep } from 'node:path';
import { getBotPaths } from '../../config/paths.js';
import {
  resolveSecretValue,
  type QuotaAlertConfig,
  type TelegramChannelBinding,
} from '../../config/schema.js';
import type { CronJobRecord } from '../../memory/sqlite-store.js';
import type { AgyUsageResult } from '../../runtime/usage-fetcher.js';
import type { QuotaAlertFinding } from '../../scheduler/quota-monitor.js';
import type {
  CardActionHandler,
  ChannelAdapter,
  InboundMessageHandler,
} from '../../semantic/channel-adapter.js';
import {
  detectImageFormatFromBuffer,
  isAcpSupportedImageMime,
  looksLikeErrorPayload,
} from '../../semantic/image-mime.js';
import { evaluateInboundPreflightAccess } from '../../semantic/router.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  ChannelStreamHandle,
  DeliveryTarget,
  EvolutionProposalView,
  InboundAttachment,
  InboundMessage,
  InteractiveCardRef,
  MenuState,
  OutboundArtifact,
  QuestionAnswer,
  QuestionPrompt,
  StreamOptions,
} from '../../semantic/types.js';
import {
  TelegramApiClient,
  TelegramApiError,
  type FetchLike,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
  type TelegramUser,
} from './telegram-api.js';
import {
  renderApprovalMessage,
  renderCronListMessage,
  renderEvolutionProposalMessage,
  renderMenuMessage,
  renderQuestionMessage,
  renderQuotaAlertMessage,
  renderQuotaConfigMessage,
  renderTelegramHtml,
  renderUsageMessage,
  splitTelegramText,
  TelegramCallbackRegistry,
} from './telegram-render.js';
import { TelegramStreamHandle } from './telegram-stream.js';

export interface TelegramChannelAdapterOptions {
  customHome?: string;
  onLog?: (message: string) => void;
  fetchImpl?: FetchLike;
  pollTimeoutSeconds?: number;
}

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TELEGRAM_MEDIA_BYTES = 25 * 1024 * 1024;
const TELEGRAM_BOT_COMMANDS = [
  { command: 'menu', description: '打开交互控制台' },
  { command: 'new', description: '开始新会话' },
  { command: 'status', description: '查看当前会话与状态' },
  { command: 'usage', description: '查看订阅剩余额度' },
  { command: 'model', description: '查看或切换模型' },
  { command: 'cron', description: '管理定时任务' },
  { command: 'quota', description: '管理额度提醒规则' },
  { command: 'skills', description: '查看技能或审计' },
  { command: 'evolve', description: '触发一次自进化反思' },
  { command: 'stop', description: '停止当前任务' },
  { command: 'help', description: '查看全部斜杠命令' },
];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'attachment';
  }
  return cleaned;
}

function resolveWithinDir(baseDir: string, ...segments: string[]): string {
  const resolvedBase = resolve(baseDir);
  const target = resolve(resolvedBase, ...segments);
  if (target !== resolvedBase && !target.startsWith(`${resolvedBase}${sep}`)) {
    throw new Error(`Refusing to write media outside inbox directory: ${segments.join('/')}`);
  }
  return target;
}

export class TelegramChannelAdapter implements ChannelAdapter {
  readonly channelId: string;
  readonly botId: string;
  readonly type = 'telegram';

  private api: TelegramApiClient | null = null;
  private botUser: TelegramUser | null = null;
  private abortController: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private readonly inFlightUpdates = new Set<Promise<void>>();
  private static readonly MAX_CONCURRENT_UPDATES = 16;
  private nextOffset = 0;
  private state = 'stopped';
  private connected = false;
  private lastError: string | null = null;
  private readonly callbacks = new TelegramCallbackRegistry();
  private readonly log: (msg: string) => void;

  private onMessageHandler: InboundMessageHandler | null = null;
  private onCardActionHandler: CardActionHandler | null = null;

  constructor(
    botId: string,
    private readonly binding: TelegramChannelBinding,
    private readonly options: TelegramChannelAdapterOptions = {},
  ) {
    this.botId = botId;
    this.channelId = binding.id;
    this.log = options.onLog ?? (() => {});
  }

  getStatus(): { connected: boolean; state: string; lastError?: string | null } {
    return {
      connected: this.connected,
      state: this.state,
      lastError: this.lastError,
    };
  }

  private getApi(): TelegramApiClient {
    if (!this.api) {
      const token = resolveSecretValue(this.binding.botToken);
      this.api = new TelegramApiClient({
        botToken: token,
        apiBaseUrl: this.binding.apiBaseUrl,
        fetchImpl: this.options.fetchImpl,
      });
    }
    return this.api;
  }

  async start(handlers: {
    onMessage: InboundMessageHandler;
    onCardAction: CardActionHandler;
  }): Promise<void> {
    if (this.abortController) return;
    this.onMessageHandler = handlers.onMessage;
    this.onCardActionHandler = handlers.onCardAction;
    this.state = 'starting';
    this.lastError = null;

    const api = this.getApi();
    const controller = new AbortController();
    this.abortController = controller;

    try {
      const me = await api.getMe(controller.signal);
      if (controller.signal.aborted || this.abortController !== controller) {
        return;
      }
      this.botUser = me;
      this.connected = true;
      this.state = 'connected';
      this.log(
        `Telegram channel "${this.channelId}" connected as @${this.botUser.username ?? this.botUser.id}`,
      );
      void api.setMyCommands(TELEGRAM_BOT_COMMANDS).catch(() => undefined);
    } catch (err) {
      if (controller.signal.aborted || this.abortController !== controller) {
        return;
      }
      this.connected = false;
      this.state = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      this.abortController = null;
      throw err;
    }

    if (controller.signal.aborted || this.abortController !== controller) {
      return;
    }

    this.pollLoopPromise = this.runPollLoop(controller.signal);
  }

  async stop(): Promise<void> {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.pollLoopPromise) {
      await this.pollLoopPromise.catch(() => undefined);
      this.pollLoopPromise = null;
    }
    if (this.inFlightUpdates.size > 0) {
      let drainTimer: NodeJS.Timeout | null = null;
      await Promise.race([
        Promise.allSettled([...this.inFlightUpdates]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(() => {
            this.log(
              `Telegram channel "${this.channelId}" stop timed out with ${this.inFlightUpdates.size} in-flight update(s)`,
            );
            resolve();
          }, 5000);
          drainTimer.unref?.();
        }),
      ]);
      if (drainTimer) clearTimeout(drainTimer);
    }
    this.connected = false;
    this.state = 'stopped';
  }

  private async runPollLoop(signal: AbortSignal): Promise<void> {
    const api = this.getApi();
    const timeout = this.options.pollTimeoutSeconds ?? 25;
    let backoffMs = 1000;

    while (!signal.aborted) {
      try {
        const updates = await api.getUpdates(
          {
            offset: this.nextOffset > 0 ? this.nextOffset : undefined,
            timeout,
            allowed_updates: ['message', 'callback_query'],
          },
          signal,
        );
        if (signal.aborted) break;
        this.connected = true;
        this.state = 'connected';
        this.lastError = null;
        backoffMs = 1000;

        for (const update of updates) {
          if (signal.aborted) break;
          if (update.update_id >= this.nextOffset) {
            this.nextOffset = update.update_id + 1;
          }
          while (this.inFlightUpdates.size >= TelegramChannelAdapter.MAX_CONCURRENT_UPDATES) {
            if (signal.aborted) break;
            await Promise.race(this.inFlightUpdates);
          }
          if (signal.aborted) break;
          const task = this.handleUpdate(update, signal)
            .catch((err) => {
              if (signal.aborted) return;
              this.log(
                `Telegram update #${update.update_id} failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            })
            .finally(() => {
              this.inFlightUpdates.delete(task);
            });
          this.inFlightUpdates.add(task);
        }
      } catch (err) {
        if (signal.aborted) break;
        this.connected = false;
        this.state = 'reconnecting';
        this.lastError = err instanceof Error ? err.message : String(err);
        const retryWait =
          err instanceof TelegramApiError && err.retryAfterSeconds
            ? err.retryAfterSeconds * 1000
            : backoffMs;
        await sleep(retryWait, signal);
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  /** Exposed for deterministic unit testing without spawning a real polling loop. */
  async handleUpdate(update: TelegramUpdate, signal?: AbortSignal): Promise<void> {
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) {
      await this.handleInboundMessage(update.message, signal);
    }
  }

  private isBotMentioned(msg: TelegramMessage): boolean {
    const username = this.botUser?.username;
    const text = msg.text ?? msg.caption ?? '';
    const entities = msg.entities ?? msg.caption_entities ?? [];
    if (!username) return false;

    const lowerUsername = username.toLowerCase();
    for (const ent of entities) {
      if (ent.type === 'mention' || ent.type === 'bot_command') {
        const slice = text.slice(ent.offset, ent.offset + ent.length).toLowerCase();
        if (slice === `@${lowerUsername}` || slice.endsWith(`@${lowerUsername}`)) {
          return true;
        }
      }
    }

    const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mentionRe = new RegExp(`(?:^|[^a-zA-Z0-9_.-])@${escaped}(?![a-zA-Z0-9_])`, 'i');
    const commandRe = new RegExp(`(?:^|\\s)/[a-zA-Z0-9_]+@${escaped}(?![a-zA-Z0-9_])`, 'i');
    return mentionRe.test(text) || commandRe.test(text);
  }

  private stripPrivateCommandMention(text: string): string {
    const username = this.botUser?.username;
    if (!username) return text.trim();
    const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text
      .replace(new RegExp(`^(/[a-zA-Z0-9_]+)@${escaped}(?![a-zA-Z0-9_])`, 'i'), '$1')
      .trim();
  }

  private stripBotMention(text: string): string {
    const username = this.botUser?.username;
    if (!username) return text.trim();
    const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text
      .replace(new RegExp(`^(/[a-zA-Z0-9_]+)@${escaped}(?![a-zA-Z0-9_])`, 'i'), '$1')
      .replace(new RegExp(`(^|[^a-zA-Z0-9_.-])@${escaped}(?![a-zA-Z0-9_])`, 'gi'), '$1')
      .trim();
  }

  private async handleInboundMessage(msg: TelegramMessage, signal?: AbortSignal): Promise<void> {
    if (!this.onMessageHandler) return;
    if (!msg.from || msg.from.is_bot) return;
    if (msg.chat.type === 'channel') return;

    const chatType: 'p2p' | 'group' = msg.chat.type === 'private' ? 'p2p' : 'group';
    const chatId = String(msg.chat.id);
    const senderId = String(msg.from.id);
    const mentionsBot = this.isBotMentioned(msg);
    const isReplyToBot = Boolean(
      msg.reply_to_message?.from &&
        this.botUser &&
        msg.reply_to_message.from.id === this.botUser.id,
    );

    // Preflight authorization BEFORE calling getFile or downloading any attachments
    const preflight = evaluateInboundPreflightAccess(this.binding, {
      chatType,
      chatId,
      senderId,
      mentionsBot: mentionsBot || isReplyToBot,
      hasParentId: isReplyToBot,
    });
    if (!preflight.allowed) {
      return;
    }

    const threadId = msg.message_thread_id ? String(msg.message_thread_id) : undefined;
    const chatKey = threadId
      ? `${this.channelId}:${chatType}:${chatId}:${threadId}`
      : `${this.channelId}:${chatType}:${chatId}`;

    const rawText = msg.text ?? msg.caption ?? '';
    const cleanedText =
      chatType === 'group'
        ? this.stripBotMention(rawText)
        : this.stripPrivateCommandMention(rawText);

    const warnings: string[] = [];
    const attachments = await this.downloadInboundAttachments(msg, chatKey, warnings, signal);

    if (!cleanedText && attachments.length === 0 && warnings.length === 0) {
      return;
    }

    const effectiveText =
      cleanedText ||
      (attachments.length > 0
        ? ''
        : `[媒体处理提示]\n${warnings.map((w) => `- ${w}`).join('\n')}`);

    const quoteText = msg.reply_to_message?.text ?? msg.reply_to_message?.caption ?? '';
    const quote =
      msg.reply_to_message && quoteText
        ? {
            messageId: String(msg.reply_to_message.message_id),
            text: quoteText,
            senderId: msg.reply_to_message.from ? String(msg.reply_to_message.from.id) : undefined,
          }
        : undefined;

    const senderName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || msg.from.username;
    const target: DeliveryTarget = {
      channelId: this.channelId,
      channelType: this.type,
      chatId,
      chatType,
      replyToMessageId: String(msg.message_id),
      threadId,
      chatKey,
    };

    const inbound: InboundMessage = {
      eventId: `tg_${msg.chat.id}_${msg.message_id}`,
      messageId: String(msg.message_id),
      channelId: this.channelId,
      channelType: this.type,
      chatId,
      chatType,
      threadId,
      senderId,
      senderName,
      text: effectiveText,
      mentionsBot,
      isReplyToBot,
      quote,
      attachments,
      warnings: warnings.length > 0 ? warnings : undefined,
      receivedAt: msg.date * 1000,
      target,
    };

    await this.onMessageHandler(inbound);
  }

  private async downloadInboundAttachments(
    msg: TelegramMessage,
    chatKey: string,
    warnings: string[],
    signal?: AbortSignal,
  ): Promise<InboundAttachment[]> {
    const api = this.getApi();
    const inboxRoot = getBotPaths(this.botId, this.options.customHome).inboxDir;
    const inboxDir = resolveWithinDir(inboxRoot, sanitizeFilename(chatKey));
    const out: InboundAttachment[] = [];

    const saveFile = async (
      fileId: string,
      fallbackName: string,
      kind: 'image' | 'file',
      mediaKind?: 'file' | 'audio' | 'video',
      declaredMime?: string,
    ): Promise<void> => {
      try {
        const info = await api.getFile(fileId, signal);
        if (!info.file_path) {
          warnings.push(`附件 ${fallbackName} 下载失败：Telegram 未返回文件路径`);
          return;
        }
        if (typeof info.file_size === 'number' && info.file_size > MAX_TELEGRAM_MEDIA_BYTES) {
          const sizeMb = (info.file_size / (1024 * 1024)).toFixed(1);
          this.log(
            `Telegram attachment skipped (fileId=${fileId}): size ${info.file_size} exceeds ${MAX_TELEGRAM_MEDIA_BYTES} bytes`,
          );
          warnings.push(`附件 ${fallbackName} 体积 ${sizeMb} MB 超过上限（25 MB），已跳过下载`);
          return;
        }
        const buf = await api.downloadFile(info.file_path, signal, MAX_TELEGRAM_MEDIA_BYTES);
        if (buf.length === 0) {
          this.log(`Telegram attachment skipped (fileId=${fileId}): empty payload`);
          warnings.push(`附件 ${fallbackName} 下载失败：返回内容为空`);
          return;
        }
        if (buf.length > MAX_TELEGRAM_MEDIA_BYTES) {
          this.log(
            `Telegram attachment skipped (fileId=${fileId}): downloaded ${buf.length} bytes exceeds ${MAX_TELEGRAM_MEDIA_BYTES} bytes`,
          );
          warnings.push(`附件 ${fallbackName} 体积超过上限（25 MB），已跳过下载`);
          return;
        }

        const rawRemoteExt = extname(info.file_path);
        const safeRemoteExt = /^\.[a-z0-9]{1,10}$/i.test(rawRemoteExt) ? rawRemoteExt.toLowerCase() : '';
        const base = sanitizeFilename(fallbackName);
        const fileName = extname(base) ? base : `${base}${safeRemoteExt}`;

        if (kind === 'image') {
          if (looksLikeErrorPayload(buf)) {
            this.log(`Telegram image rejected (fileId=${fileId}): looks like error or empty payload`);
            warnings.push(`图片 ${fileName} 下载失败：返回了非图片内容`);
            return;
          }
          if (!existsSync(inboxDir)) {
            mkdirSync(inboxDir, { recursive: true });
          }
          const localPath = resolveWithinDir(inboxDir, `${msg.message_id}_${fileName}`);
          writeFileSync(localPath, buf);

          const magicDetected = detectImageFormatFromBuffer(buf);
          if (magicDetected && isAcpSupportedImageMime(magicDetected.mimeType)) {
            if (buf.length <= MAX_INLINE_IMAGE_BYTES) {
              out.push({
                kind: 'image',
                fileName,
                mimeType: magicDetected.mimeType,
                localPath,
                base64Data: buf.toString('base64'),
                source: 'message',
              });
            } else {
              const sizeMb = (buf.length / (1024 * 1024)).toFixed(1);
              const note = `图片体积 ${sizeMb} MB 超过内联上限，已保存为本地文件`;
              warnings.push(`${fileName}：${note}`);
              out.push({
                kind: 'image',
                fileName,
                mimeType: magicDetected.mimeType,
                localPath,
                note,
                source: 'message',
              });
            }
          } else if (magicDetected) {
            const note = `格式 ${magicDetected.mimeType} 不直接支持多模态视觉块，已保存为本地文件`;
            warnings.push(`${fileName}：${note}`);
            out.push({
              kind: 'image',
              fileName,
              mimeType: magicDetected.mimeType,
              localPath,
              note,
              source: 'message',
            });
          } else {
            const note = '未能识别有效图片格式，已按普通文件保存';
            warnings.push(`${fileName}：${note}`);
            out.push({
              kind: 'file',
              fileName,
              mimeType: declaredMime,
              localPath,
              mediaKind: 'file',
              note,
              source: 'message',
            });
          }
          return;
        }

        if (!existsSync(inboxDir)) {
          mkdirSync(inboxDir, { recursive: true });
        }
        const localPath = resolveWithinDir(inboxDir, `${msg.message_id}_${fileName}`);
        writeFileSync(localPath, buf);

        out.push({
          kind: 'file',
          fileName,
          mimeType: declaredMime,
          localPath,
          source: 'message',
          mediaKind: mediaKind ?? 'file',
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.log(`Telegram attachment download failed (fileId=${fileId}): ${errMsg}`);
        warnings.push(`附件 ${fallbackName} 下载失败：${errMsg}`);
      }
    };

    if (msg.photo && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1];
      await saveFile(largest.file_id, `photo_${largest.file_unique_id}.jpg`, 'image', undefined, 'image/jpeg');
    }
    if (msg.document) {
      const isImageDoc = Boolean(msg.document.mime_type?.startsWith('image/'));
      await saveFile(
        msg.document.file_id,
        msg.document.file_name ?? `doc_${msg.document.file_unique_id}`,
        isImageDoc ? 'image' : 'file',
        isImageDoc ? undefined : 'file',
        msg.document.mime_type,
      );
    }
    if (msg.audio) {
      await saveFile(
        msg.audio.file_id,
        msg.audio.file_name ?? `audio_${msg.audio.file_unique_id}.mp3`,
        'file',
        'audio',
        msg.audio.mime_type,
      );
    }
    if (msg.voice) {
      await saveFile(
        msg.voice.file_id,
        `voice_${msg.voice.file_unique_id}.ogg`,
        'file',
        'audio',
        msg.voice.mime_type ?? 'audio/ogg',
      );
    }
    if (msg.video) {
      await saveFile(
        msg.video.file_id,
        msg.video.file_name ?? `video_${msg.video.file_unique_id}.mp4`,
        'file',
        'video',
        msg.video.mime_type ?? 'video/mp4',
      );
    }

    return out;
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    const api = this.getApi();
    let answered = false;
    const answer = async (text?: string, showAlert?: boolean): Promise<void> => {
      if (answered) return;
      answered = true;
      await api
        .answerCallbackQuery({
          callback_query_id: query.id,
          text: text ? text.slice(0, 180) : undefined,
          ...(showAlert ? { show_alert: true } : {}),
        })
        .catch(() => undefined);
    };

    try {
      if (!this.onCardActionHandler || !query.data || !query.message) {
        await answer();
        return;
      }
      if (query.message.chat.type === 'channel') {
        await answer();
        return;
      }

      const chatId = String(query.message.chat.id);
      const messageId = String(query.message.message_id);
      const entry = this.callbacks.resolve(query.data, { chatId, messageId });
      if (!entry) {
        await answer('按钮已过期，请重新触发命令');
        return;
      }

      const chatType: 'p2p' | 'group' = query.message.chat.type === 'private' ? 'p2p' : 'group';
      const preflight = evaluateInboundPreflightAccess(this.binding, {
        chatType,
        chatId,
        senderId: String(query.from.id),
        mentionsBot: true,
      });
      if (!preflight.allowed) {
        await answer('无权限操作此 Bot', true);
        return;
      }

      const result = await this.onCardActionHandler({
        actionId: query.id,
        channelId: this.channelId,
        chatId,
        messageId,
        operatorId: String(query.from.id),
        value: entry.value,
        selectedOption: entry.selectedOption,
      });

      const toastObj = (result as { toast?: { content?: string } } | undefined)?.toast;
      await answer(toastObj?.content);
    } catch (err) {
      this.log(
        `Telegram callback_query (${query.id}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      await answer('操作处理失败，请重试');
    } finally {
      if (!answered) {
        await answer();
      }
    }
  }

  async openStream(target: DeliveryTarget, options?: StreamOptions): Promise<ChannelStreamHandle> {
    const handle = new TelegramStreamHandle({
      api: this.getApi(),
      target,
      editIntervalMs: this.binding.ux.streamEditIntervalMs,
      maxChars: this.binding.ux.maxChars,
      showProgress: this.binding.ux.showProgress,
      initialText: options?.initialText,
    });
    await handle.open();
    return handle;
  }

  async sendText(target: DeliveryTarget, text: string): Promise<string | null> {
    const api = this.getApi();
    const chunks = splitTelegramText(text, this.binding.ux.maxChars);
    const threadId = target.threadId ? Number(target.threadId) : undefined;
    const replyId = target.replyToMessageId ? Number(target.replyToMessageId) : undefined;
    let firstId: string | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const sent = await api.sendMessage({
        chat_id: target.chatId,
        text: renderTelegramHtml(chunks[i]),
        parse_mode: 'HTML',
        message_thread_id: Number.isFinite(threadId) ? threadId : undefined,
        reply_to_message_id: i === 0 && Number.isFinite(replyId) ? replyId : undefined,
        disable_web_page_preview: true,
      });
      if (i === 0) firstId = String(sent.message_id);
    }
    return firstId;
  }

  async sendApprovalCard(target: DeliveryTarget, req: ApprovalPrompt): Promise<InteractiveCardRef> {
    const rendered = renderApprovalMessage(this.callbacks, req);
    const sent = await this.getApi().sendMessage({
      chat_id: target.chatId,
      text: rendered.html,
      parse_mode: 'HTML',
      message_thread_id: target.threadId ? Number(target.threadId) : undefined,
      reply_markup: rendered.replyMarkup,
    });
    const messageId = String(sent.message_id);
    this.callbacks.bindMarkupScope(rendered.replyMarkup, { chatId: target.chatId, messageId });
    return { channelId: this.channelId, chatId: target.chatId, messageId };
  }

  async updateApprovalCard(
    ref: InteractiveCardRef,
    req: ApprovalPrompt,
    decision: ApprovalDecision,
  ): Promise<void> {
    const rendered = renderApprovalMessage(this.callbacks, req, decision);
    await this.getApi().editMessageText({
      chat_id: ref.chatId,
      message_id: Number(ref.messageId),
      text: rendered.html,
      parse_mode: 'HTML',
    });
  }

  async sendQuestionCard(target: DeliveryTarget, req: QuestionPrompt): Promise<InteractiveCardRef> {
    const rendered = renderQuestionMessage(this.callbacks, req);
    const sent = await this.getApi().sendMessage({
      chat_id: target.chatId,
      text: rendered.html,
      parse_mode: 'HTML',
      message_thread_id: target.threadId ? Number(target.threadId) : undefined,
      reply_markup: rendered.replyMarkup,
    });
    const messageId = String(sent.message_id);
    this.callbacks.bindMarkupScope(rendered.replyMarkup, { chatId: target.chatId, messageId });
    return { channelId: this.channelId, chatId: target.chatId, messageId };
  }

  async updateQuestionCard(
    ref: InteractiveCardRef,
    req: QuestionPrompt,
    answer: QuestionAnswer,
  ): Promise<void> {
    const rendered = renderQuestionMessage(this.callbacks, req, answer);
    await this.getApi().editMessageText({
      chat_id: ref.chatId,
      message_id: Number(ref.messageId),
      text: rendered.html,
      parse_mode: 'HTML',
    });
  }

  async sendEvolutionProposalCard(
    target: DeliveryTarget,
    proposal: EvolutionProposalView,
  ): Promise<InteractiveCardRef> {
    const rendered = renderEvolutionProposalMessage(this.callbacks, proposal);
    const sent = await this.getApi().sendMessage({
      chat_id: target.chatId,
      text: rendered.html,
      parse_mode: 'HTML',
      message_thread_id: target.threadId ? Number(target.threadId) : undefined,
      reply_markup: rendered.replyMarkup,
    });
    const messageId = String(sent.message_id);
    this.callbacks.bindMarkupScope(rendered.replyMarkup, { chatId: target.chatId, messageId });
    return { channelId: this.channelId, chatId: target.chatId, messageId };
  }

  async updateEvolutionProposalCard(
    ref: InteractiveCardRef,
    proposal: EvolutionProposalView,
    status: 'applied' | 'rejected',
    detail?: string,
  ): Promise<void> {
    const rendered = renderEvolutionProposalMessage(this.callbacks, proposal, { status, detail });
    await this.getApi().editMessageText({
      chat_id: ref.chatId,
      message_id: Number(ref.messageId),
      text: rendered.html,
      parse_mode: 'HTML',
    });
  }

  async sendMenuCard(target: DeliveryTarget, state: MenuState): Promise<void> {
    const rendered = renderMenuMessage(this.callbacks, state);
    const sent = await this.getApi().sendMessage({
      chat_id: target.chatId,
      text: rendered.html,
      parse_mode: 'HTML',
      message_thread_id: target.threadId ? Number(target.threadId) : undefined,
      reply_markup: rendered.replyMarkup,
    });
    this.callbacks.bindMarkupScope(rendered.replyMarkup, {
      chatId: target.chatId,
      messageId: String(sent.message_id),
    });
  }

  async sendStatusCard(
    target: DeliveryTarget,
    title: string,
    markdown: string,
  ): Promise<string | null> {
    const combined = `**${title}**\n\n${markdown}`;
    return await this.sendText(target, combined);
  }

  async sendUsageCard(target: DeliveryTarget, usage: AgyUsageResult): Promise<InteractiveCardRef> {
    const rendered = renderUsageMessage(this.callbacks, usage);
    const sent = await this.getApi().sendMessage({
      chat_id: target.chatId,
      text: rendered.html,
      parse_mode: 'HTML',
      message_thread_id: target.threadId ? Number(target.threadId) : undefined,
      reply_markup: rendered.replyMarkup,
    });
    const messageId = String(sent.message_id);
    this.callbacks.bindMarkupScope(rendered.replyMarkup, { chatId: target.chatId, messageId });
    return { channelId: this.channelId, chatId: target.chatId, messageId };
  }

  async updateUsageCard(ref: InteractiveCardRef, usage: AgyUsageResult): Promise<void> {
    const rendered = renderUsageMessage(this.callbacks, usage);
    await this.getApi().editMessageText({
      chat_id: ref.chatId,
      message_id: Number(ref.messageId),
      text: rendered.html,
      parse_mode: 'HTML',
      reply_markup: rendered.replyMarkup,
    });
    this.callbacks.bindMarkupScope(rendered.replyMarkup, {
      chatId: ref.chatId,
      messageId: ref.messageId,
    });
  }

  async sendCronListCard(
    target: DeliveryTarget,
    jobs: CronJobRecord[],
    botName: string,
  ): Promise<InteractiveCardRef> {
    const rendered = renderCronListMessage(this.callbacks, jobs, botName);
    const sent = await this.getApi().sendMessage({
      chat_id: target.chatId,
      text: rendered.html,
      parse_mode: 'HTML',
      message_thread_id: target.threadId ? Number(target.threadId) : undefined,
      reply_markup: rendered.replyMarkup,
    });
    const messageId = String(sent.message_id);
    this.callbacks.bindMarkupScope(rendered.replyMarkup, { chatId: target.chatId, messageId });
    return { channelId: this.channelId, chatId: target.chatId, messageId };
  }

  async updateCronListCard(
    ref: InteractiveCardRef,
    jobs: CronJobRecord[],
    botName: string,
  ): Promise<void> {
    const rendered = renderCronListMessage(this.callbacks, jobs, botName);
    await this.getApi().editMessageText({
      chat_id: ref.chatId,
      message_id: Number(ref.messageId),
      text: rendered.html,
      parse_mode: 'HTML',
      reply_markup: rendered.replyMarkup,
    });
    this.callbacks.bindMarkupScope(rendered.replyMarkup, {
      chatId: ref.chatId,
      messageId: ref.messageId,
    });
  }

  async sendQuotaAlertCard(
    target: DeliveryTarget,
    findings: QuotaAlertFinding[],
  ): Promise<InteractiveCardRef> {
    const rendered = renderQuotaAlertMessage(this.callbacks, findings);
    const sent = await this.getApi().sendMessage({
      chat_id: target.chatId,
      text: rendered.html,
      parse_mode: 'HTML',
      message_thread_id: target.threadId ? Number(target.threadId) : undefined,
      reply_markup: rendered.replyMarkup,
    });
    const messageId = String(sent.message_id);
    this.callbacks.bindMarkupScope(rendered.replyMarkup, { chatId: target.chatId, messageId });
    return { channelId: this.channelId, chatId: target.chatId, messageId };
  }

  async sendQuotaConfigCard(
    target: DeliveryTarget,
    config: QuotaAlertConfig,
    botName: string,
  ): Promise<InteractiveCardRef> {
    const rendered = renderQuotaConfigMessage(this.callbacks, config, botName);
    const sent = await this.getApi().sendMessage({
      chat_id: target.chatId,
      text: rendered.html,
      parse_mode: 'HTML',
      message_thread_id: target.threadId ? Number(target.threadId) : undefined,
      reply_markup: rendered.replyMarkup,
    });
    const messageId = String(sent.message_id);
    this.callbacks.bindMarkupScope(rendered.replyMarkup, { chatId: target.chatId, messageId });
    return { channelId: this.channelId, chatId: target.chatId, messageId };
  }

  async updateQuotaConfigCard(
    ref: InteractiveCardRef,
    config: QuotaAlertConfig,
    botName: string,
  ): Promise<void> {
    const rendered = renderQuotaConfigMessage(this.callbacks, config, botName);
    await this.getApi().editMessageText({
      chat_id: ref.chatId,
      message_id: Number(ref.messageId),
      text: rendered.html,
      parse_mode: 'HTML',
      reply_markup: rendered.replyMarkup,
    });
    this.callbacks.bindMarkupScope(rendered.replyMarkup, {
      chatId: ref.chatId,
      messageId: ref.messageId,
    });
  }

  async sendArtifact(target: DeliveryTarget, artifact: OutboundArtifact): Promise<void> {
    const api = this.getApi();
    const buffer = readFileSync(artifact.filePath);
    const fileName = artifact.fileName || basename(artifact.filePath);
    const threadId = target.threadId ? Number(target.threadId) : undefined;
    const replyId = target.replyToMessageId ? Number(target.replyToMessageId) : undefined;

    if (artifact.kind === 'image') {
      await api.sendMultipartFile('sendPhoto', 'photo', {
        chat_id: target.chatId,
        fileName,
        buffer,
        caption: artifact.caption,
        message_thread_id: Number.isFinite(threadId) ? threadId : undefined,
        reply_to_message_id: Number.isFinite(replyId) ? replyId : undefined,
      });
    } else {
      await api.sendMultipartFile('sendDocument', 'document', {
        chat_id: target.chatId,
        fileName,
        buffer,
        caption: artifact.caption,
        message_thread_id: Number.isFinite(threadId) ? threadId : undefined,
        reply_to_message_id: Number.isFinite(replyId) ? replyId : undefined,
      });
    }
  }
}
