import { getBotPaths } from '../../config/paths.js';
import type { FeishuChannelBinding, QuotaAlertConfig } from '../../config/schema.js';
import type { CronJobRecord } from '../../memory/sqlite-store.js';
import type { AgyUsageResult } from '../../runtime/usage-fetcher.js';
import type { QuotaAlertFinding } from '../../scheduler/quota-monitor.js';
import type {
  CardActionHandler,
  ChannelAdapter,
  InboundMessageHandler,
} from '../../semantic/channel-adapter.js';
import { evaluateInboundPreflightAccess } from '../../semantic/router.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  CardActionEvent,
  ChannelStreamHandle,
  DeliveryTarget,
  EvolutionProposalView,
  InboundMessage,
  InteractiveCardRef,
  MenuState,
  OutboundArtifact,
  QuestionAnswer,
  QuestionPrompt,
  StreamOptions,
} from '../../semantic/types.js';
import {
  buildApprovalCard,
  buildCronListCard,
  buildEvolutionProposalCard,
  buildMenuCard,
  buildQuestionCard,
  buildQuotaAlertCard,
  buildQuotaConfigCard,
  buildStatusCard,
  buildUsageCard,
} from './feishu-cards.js';
import { downloadFeishuMedia, sendFeishuArtifact } from './feishu-media.js';
import {
  buildFeishuTarget,
  expandMergeForwardItems,
  MERGE_FORWARD_MAX_MEDIA,
  parseFeishuInboundContent,
} from './feishu-message-utils.js';
import { FeishuProgressReporter } from './feishu-progress.js';
import { syncFeishuSlashCommands } from './feishu-slash-panel.js';
import { FeishuStreamSession, withTimeout } from './feishu-stream-card.js';
import { FeishuTransport } from './feishu-transport.js';

const MESSAGE_GET_TIMEOUT_MS = 15_000;

export class FeishuChannelAdapter implements ChannelAdapter {
  readonly channelId: string;
  readonly botId: string;
  readonly type = 'feishu';
  private readonly transport: FeishuTransport;
  private readonly inboxDir: string;
  private readonly reactionIds = new Map<string, string>();
  private static readonly MAX_TRACKED_REACTIONS = 512;

  constructor(
    botId: string,
    private readonly binding: FeishuChannelBinding,
    options?: { customHome?: string; onLog?: (msg: string) => void },
  ) {
    this.botId = botId;
    this.channelId = binding.id;
    this.transport = new FeishuTransport(binding);
    this.inboxDir = getBotPaths(botId, options?.customHome).inboxDir;
    this.onLog = options?.onLog ?? (() => {});
  }

  private readonly onLog: (msg: string) => void;

  getStatus() {
    return this.transport.getStatus();
  }

  async start(handlers: {
    onMessage: InboundMessageHandler;
    onCardAction: CardActionHandler;
  }): Promise<void> {
    await this.transport.start({
      onLog: this.onLog,
      onMessageEvent: async (evt) => {
        const inbound = await this.normalizeInboundMessage(evt);
        if (!inbound) return;
        await handlers.onMessage(inbound);
      },
      onCardActionEvent: async (evt) => {
        const action = this.normalizeCardAction(evt);
        if (!action) return;
        return await handlers.onCardAction(action);
      },
    });

    if (this.binding.ux.enableSlashPanelSync) {
      void syncFeishuSlashCommands(this.transport.client, this.onLog);
    }
  }

  async stop(): Promise<void> {
    await this.transport.stop();
  }

  async openStream(target: DeliveryTarget, options?: StreamOptions): Promise<ChannelStreamHandle> {
    const progress = new FeishuProgressReporter(
      this.transport.client,
      target.chatId,
      target.replyToMessageId,
      this.binding.ux.enableLiveCot,
      { onLog: this.onLog },
    );
    return await FeishuStreamSession.create({
      client: this.transport.client,
      target,
      options,
      progress,
      showStopButton: this.binding.ux.showStopButton ?? true,
      showFooterStats: this.binding.ux.showFooterStats ?? true,
      completionNotify: this.binding.ux.completionNotify ?? false,
      completionNotifyMinSeconds: this.binding.ux.completionNotifyMinSeconds ?? 30,
    });
  }

  async sendText(target: DeliveryTarget, text: string): Promise<string | null> {
    const resp = target.replyToMessageId
      ? await this.transport.client.im.v1.message.reply({
          path: { message_id: target.replyToMessageId },
          data: {
            msg_type: 'text',
            content: JSON.stringify({ text }),
            ...(target.replyInThread ? { reply_in_thread: true } : {}),
          },
        })
      : await this.transport.client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: target.chatId,
            msg_type: 'text',
            content: JSON.stringify({ text }),
          },
        });
    return resp?.data?.message_id ?? null;
  }

  async sendApprovalCard(target: DeliveryTarget, req: ApprovalPrompt): Promise<InteractiveCardRef> {
    return await this.sendInteractiveCard(target, buildApprovalCard(req));
  }

  async updateApprovalCard(
    ref: InteractiveCardRef,
    req: ApprovalPrompt,
    decision: ApprovalDecision,
    opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void> {
    const cardJson = buildApprovalCard(req, decision);
    if (opts?.inCallback) {
      return { card: { type: 'raw', data: JSON.parse(cardJson) } };
    }
    await this.patchInteractiveCard(ref.messageId, cardJson);
  }

  async sendQuestionCard(target: DeliveryTarget, req: QuestionPrompt): Promise<InteractiveCardRef> {
    return await this.sendInteractiveCard(target, buildQuestionCard(req));
  }

  async updateQuestionCard(
    ref: InteractiveCardRef,
    req: QuestionPrompt,
    answer: QuestionAnswer,
    opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void> {
    const cardJson = buildQuestionCard(req, answer);
    if (opts?.inCallback) {
      return { card: { type: 'raw', data: JSON.parse(cardJson) } };
    }
    await this.patchInteractiveCard(ref.messageId, cardJson);
  }

  async sendEvolutionProposalCard(
    target: DeliveryTarget,
    proposal: EvolutionProposalView,
  ): Promise<InteractiveCardRef> {
    return await this.sendInteractiveCard(target, buildEvolutionProposalCard(proposal));
  }

  async updateEvolutionProposalCard(
    ref: InteractiveCardRef,
    proposal: EvolutionProposalView,
    status: 'applied' | 'rejected',
    detail?: string,
    opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void> {
    const cardJson = buildEvolutionProposalCard(proposal, { status, detail });
    if (opts?.inCallback) {
      return { card: { type: 'raw', data: JSON.parse(cardJson) } };
    }
    await this.patchInteractiveCard(ref.messageId, cardJson);
  }

  async sendMenuCard(target: DeliveryTarget, state: MenuState): Promise<void> {
    await this.sendInteractiveCard(target, buildMenuCard(state));
  }

  async sendStatusCard(
    target: DeliveryTarget,
    title: string,
    markdown: string,
  ): Promise<string | null> {
    const ref = await this.sendInteractiveCard(target, buildStatusCard(title, markdown));
    return ref.messageId || null;
  }

  async sendUsageCard(target: DeliveryTarget, usage: AgyUsageResult): Promise<InteractiveCardRef> {
    return await this.sendInteractiveCard(target, buildUsageCard(usage));
  }

  async updateUsageCard(ref: InteractiveCardRef, usage: AgyUsageResult): Promise<void> {
    await this.patchInteractiveCard(ref.messageId, buildUsageCard(usage));
  }

  async sendCronListCard(
    target: DeliveryTarget,
    jobs: CronJobRecord[],
    botName: string,
  ): Promise<InteractiveCardRef> {
    return await this.sendInteractiveCard(target, buildCronListCard(jobs, botName));
  }

  async updateCronListCard(
    ref: InteractiveCardRef,
    jobs: CronJobRecord[],
    botName: string,
  ): Promise<void> {
    await this.patchInteractiveCard(ref.messageId, buildCronListCard(jobs, botName));
  }

  async sendQuotaAlertCard(
    target: DeliveryTarget,
    findings: QuotaAlertFinding[],
    usage: AgyUsageResult,
  ): Promise<InteractiveCardRef> {
    return await this.sendInteractiveCard(target, buildQuotaAlertCard(findings, usage));
  }

  async sendQuotaConfigCard(
    target: DeliveryTarget,
    config: QuotaAlertConfig,
    botName: string,
  ): Promise<InteractiveCardRef> {
    return await this.sendInteractiveCard(target, buildQuotaConfigCard(config, botName));
  }

  async updateQuotaConfigCard(
    ref: InteractiveCardRef,
    config: QuotaAlertConfig,
    botName: string,
  ): Promise<void> {
    await this.patchInteractiveCard(ref.messageId, buildQuotaConfigCard(config, botName));
  }

  async sendArtifact(target: DeliveryTarget, artifact: OutboundArtifact): Promise<void> {
    await sendFeishuArtifact(this.transport.client, target, artifact);
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    const resp = await this.transport.client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    });
    const reactionId = resp?.data?.reaction_id;
    if (reactionId) {
      const key = `${messageId}:${emojiType}`;
      this.reactionIds.delete(key);
      this.reactionIds.set(key, reactionId);
      if (this.reactionIds.size > FeishuChannelAdapter.MAX_TRACKED_REACTIONS) {
        const oldestKey = this.reactionIds.keys().next().value;
        if (oldestKey) this.reactionIds.delete(oldestKey);
      }
    }
  }

  async removeReaction(messageId: string, emojiType: string): Promise<void> {
    const key = `${messageId}:${emojiType}`;
    const reactionId = this.reactionIds.get(key);
    if (!reactionId) return;
    this.reactionIds.delete(key);
    await this.transport.client.im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
  }

  private async sendInteractiveCard(
    target: DeliveryTarget,
    cardJson: string,
  ): Promise<InteractiveCardRef> {
    const resp = target.replyToMessageId
      ? await this.transport.client.im.v1.message.reply({
          path: { message_id: target.replyToMessageId },
          data: {
            msg_type: 'interactive',
            content: cardJson,
            ...(target.replyInThread ? { reply_in_thread: true } : {}),
          },
        })
      : await this.transport.client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: target.chatId,
            msg_type: 'interactive',
            content: cardJson,
          },
        });

    const messageId = resp?.data?.message_id ?? '';
    return {
      channelId: this.channelId,
      messageId,
      chatId: target.chatId,
    };
  }

  private async patchInteractiveCard(messageId: string, cardJson: string): Promise<void> {
    if (!messageId) return;
    try {
      const resp = (await this.transport.client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: cardJson },
      })) as { code?: number; msg?: string } | undefined;
      if (resp?.code && resp.code !== 0) {
        this.onLog(
          `[feishu:${this.channelId}] patchInteractiveCard failed (code=${resp.code}): ${resp.msg ?? 'unknown'}`,
        );
      }
    } catch (err) {
      this.onLog(
        `[feishu:${this.channelId}] patchInteractiveCard error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async fetchMessageItems(messageId: string) {
    const resp = await withTimeout(
      this.transport.client.im.v1.message.get({
        path: { message_id: messageId },
        params: { card_msg_content_type: 'user_card_content' },
      }),
      MESSAGE_GET_TIMEOUT_MS,
      'im.v1.message.get',
    );
    return resp?.data?.items ?? [];
  }

  private isSenderThisBot(sender?: { id?: string; sender_type?: string }): boolean {
    if (!sender) return false;
    const botOpenId = this.transport.getBotOpenId();
    if (botOpenId && sender.id === botOpenId) return true;
    if (sender.sender_type === 'app') {
      return !sender.id || sender.id === this.binding.appId;
    }
    return false;
  }

  async normalizeInboundMessage(
    evt: Record<string, unknown>,
  ): Promise<InboundMessage | null> {
    const sender = (evt.sender ?? {}) as Record<string, unknown>;
    if (sender.sender_type === 'app') return null;

    const senderIdObj = (sender.sender_id ?? {}) as Record<string, unknown>;
    const senderId = String(senderIdObj.open_id ?? senderIdObj.user_id ?? '');
    if (!senderId) return null;

    const msg = (evt.message ?? {}) as Record<string, unknown>;
    const messageId = String(msg.message_id ?? '');
    const chatId = String(msg.chat_id ?? '');
    const rawChatType = typeof msg.chat_type === 'string' ? msg.chat_type.trim() : '';
    if (!rawChatType) return null;
    if (rawChatType !== 'p2p' && rawChatType !== 'group' && rawChatType !== 'topic_group') {
      this.onLog(`[feishu:${this.channelId}] ignoring unsupported chat_type: ${rawChatType}`);
      return null;
    }
    const chatType: 'p2p' | 'group' = rawChatType === 'p2p' ? 'p2p' : 'group';
    const messageType = String(msg.message_type ?? 'text');
    const contentJson = String(msg.content ?? '{}');
    // Plain quote-replies carry root_id/parent_id without thread_id; only treat
    // messages with a native Feishu thread_id (omt_...) as topic/thread replies.
    const threadId =
      typeof msg.thread_id === 'string' && msg.thread_id.trim()
        ? msg.thread_id.trim()
        : undefined;
    const mentions = Array.isArray(msg.mentions)
      ? (msg.mentions as Array<{ key?: string; id?: { open_id?: string }; name?: string }>)
      : undefined;
    const parentId = typeof msg.parent_id === 'string' && msg.parent_id ? msg.parent_id : undefined;

    const botOpenId =
      this.transport.getBotOpenId() ??
      (chatType === 'group' && mentions && mentions.length > 0 && typeof this.transport.ensureBotOpenId === 'function'
        ? await this.transport.ensureBotOpenId(this.onLog)
        : undefined);

    const parsed = parseFeishuInboundContent(
      messageType,
      contentJson,
      mentions,
      botOpenId,
    );

    const preflight = evaluateInboundPreflightAccess(this.binding, {
      chatType,
      chatId,
      senderId,
      mentionsBot: parsed.mentionsBot,
      hasParentId: Boolean(parentId),
    });
    if (!preflight.allowed) {
      this.onLog(
        `[feishu:${this.channelId}] preflight denied (${messageId || 'no-id'}): ${preflight.reason ?? 'unauthorized'}`,
      );
      return null;
    }

    // For group messages without an explicit @mention (unless the group is mention-exempt),
    // verify parent sender BEFORE any merge_forward expansion, Card 2.0 backfill, or media downloads.
    const isMentionFree = Boolean(this.binding.access.mentionFreeGroups?.includes(chatId));
    let prefetchedParentItems: Awaited<ReturnType<typeof this.fetchMessageItems>> | undefined;
    let isReplyToBot = false;
    if (chatType === 'group' && !parsed.mentionsBot && !isMentionFree && parentId) {
      try {
        prefetchedParentItems = await this.fetchMessageItems(parentId);
        const parentItem =
          prefetchedParentItems.find((entry) => entry.message_id === parentId) ??
          prefetchedParentItems[0];
        isReplyToBot = this.isSenderThisBot(parentItem?.sender);
      } catch (err) {
        this.onLog(
          `[feishu:${this.channelId}] parent message lookup error (${parentId}): ${err instanceof Error ? err.message : String(err)}`,
        );
        isReplyToBot = false;
      }
      if (!isReplyToBot) {
        return null;
      }
    }

    const warnings: string[] = [];
    if (parsed.notice) {
      warnings.push(parsed.notice);
    }

    if (parsed.isCardDowngradeStub && messageId) {
      try {
        const items = await this.fetchMessageItems(messageId);
        const item = items.find((entry) => entry.message_id === messageId) ?? items[0];
        if (item?.body?.content) {
          const refetched = parseFeishuInboundContent(
            item.msg_type ?? messageType,
            item.body.content,
            mentions,
            this.transport.getBotOpenId(),
          );
          if (refetched.text && !refetched.isCardDowngradeStub) {
            parsed.text = refetched.text;
          }
        }
      } catch (err) {
        this.onLog(
          `[feishu:${this.channelId}] card backfill error (${messageId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (parsed.isMergeForward && messageId) {
      try {
        const items = await this.fetchMessageItems(messageId);
        if (items.length > 0) {
          const expanded = expandMergeForwardItems(items, messageId);
          parsed.text = expanded.text;
          for (const key of expanded.imageKeys) {
            if (!parsed.imageKeys.includes(key)) {
              parsed.imageKeys.push(key);
            }
          }
          const seenFiles = new Set(parsed.files.map((f) => f.fileKey));
          for (const file of expanded.files) {
            if (!seenFiles.has(file.fileKey)) {
              seenFiles.add(file.fileKey);
              parsed.files.push(file);
            }
          }
          if (expanded.omittedMedia > 0) {
            warnings.push(
              `合并转发消息包含过多附件，已省略 ${expanded.omittedMedia} 个（上限 ${MERGE_FORWARD_MAX_MEDIA} 个）`,
            );
          }
        }
      } catch (err) {
        this.onLog(
          `[feishu:${this.channelId}] merge_forward lookup error (${messageId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const target = buildFeishuTarget({
      channelId: this.channelId,
      chatId,
      chatType,
      messageId,
      threadId,
    });

    // Download inbound attachments if any
    const attachments = await downloadFeishuMedia(this.transport.client, {
      inboxRootDir: this.inboxDir,
      chatKey: target.chatKey,
      messageId,
      imageKeys: parsed.imageKeys,
      files: parsed.files,
      source: 'message',
      onLog: this.onLog,
      onWarning: (w) => warnings.push(w),
    });

    // Fetch quoted parent message text/media if present and check if parent was sent by this bot
    let quote: InboundMessage['quote'];
    if (parentId) {
      try {
        const items = prefetchedParentItems ?? (await this.fetchMessageItems(parentId));
        const item = items.find((entry) => entry.message_id === parentId) ?? items[0];
        isReplyToBot = this.isSenderThisBot(item?.sender);
        if (item) {
          const quoteMsgType = item.msg_type ?? 'text';
          const qParsed = parseFeishuInboundContent(
            quoteMsgType,
            item.body?.content ?? '{}',
            undefined,
            undefined,
            { isQuote: true },
          );
          if (qParsed.notice) {
            warnings.push(`引用消息：${qParsed.notice}`);
          }
          let quoteText = qParsed.text;
          let quoteImageKeys = qParsed.imageKeys;
          let quoteFiles = qParsed.files;
          if (qParsed.isMergeForward && items.length > 0) {
            const mfExpanded = expandMergeForwardItems(items, parentId);
            quoteText = mfExpanded.text;
            quoteImageKeys = mfExpanded.imageKeys;
            quoteFiles = mfExpanded.files;
            if (mfExpanded.omittedMedia > 0) {
              warnings.push(
                `引用合并转发消息包含过多附件，已省略 ${mfExpanded.omittedMedia} 个（上限 ${MERGE_FORWARD_MAX_MEDIA} 个）`,
              );
            }
          }
          if (quoteText || parentId) {
            quote = {
              messageId: parentId,
              text: quoteText,
              senderId: item.sender?.id,
            };
          }
          if (
            (quoteImageKeys.length > 0 || quoteFiles.length > 0) &&
            quoteMsgType !== 'interactive' &&
            quoteMsgType !== 'card'
          ) {
            const quoteAttachments = await downloadFeishuMedia(this.transport.client, {
              inboxRootDir: this.inboxDir,
              chatKey: target.chatKey,
              messageId: parentId,
              imageKeys: quoteImageKeys,
              files: quoteFiles,
              source: 'quote',
              onLog: this.onLog,
              onWarning: (w) => warnings.push(`引用消息${w}`),
            });
            attachments.push(...quoteAttachments);
          }
        }
      } catch (err) {
        this.onLog(
          `[feishu:${this.channelId}] quote message lookup error (${parentId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const header = (evt.header ?? {}) as Record<string, unknown>;
    return {
      eventId: String(header.event_id ?? messageId),
      messageId,
      channelId: this.channelId,
      channelType: 'feishu',
      chatId,
      chatType,
      threadId,
      senderId,
      text: parsed.text,
      mentionsBot: parsed.mentionsBot,
      isReplyToBot,
      quote,
      attachments,
      ...(warnings.length > 0 ? { warnings } : {}),
      receivedAt: Date.now(),
      target,
    };
  }

  private normalizeCardAction(evt: Record<string, unknown>): CardActionEvent | null {
    const operator = (evt.operator ?? {}) as Record<string, unknown>;
    const operatorIdObj = (operator.operator_id ?? {}) as Record<string, unknown>;
    const operatorId = String(operator.open_id ?? operatorIdObj.open_id ?? '');

    const context = (evt.context ?? {}) as Record<string, unknown>;
    const chatId = String(context.open_chat_id ?? '');
    const messageId = String(context.open_message_id ?? '');

    const action = (evt.action ?? {}) as Record<string, unknown>;
    const value = (action.value ?? {}) as Record<string, unknown>;
    const selectedOption = typeof action.option === 'string' ? action.option : undefined;

    if (!chatId || !messageId || !operatorId) return null;

    return {
      actionId: String(action.tag ?? 'callback'),
      channelId: this.channelId,
      chatId,
      messageId,
      operatorId,
      value,
      selectedOption,
    };
  }
}
