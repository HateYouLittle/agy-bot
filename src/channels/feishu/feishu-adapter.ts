import { getBotPaths } from '../../config/paths.js';
import type { FeishuChannelBinding } from '../../config/schema.js';
import type { AgyUsageResult } from '../../runtime/usage-fetcher.js';
import type {
  CardActionHandler,
  ChannelAdapter,
  InboundMessageHandler,
} from '../../semantic/channel-adapter.js';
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
  buildEvolutionProposalCard,
  buildMenuCard,
  buildQuestionCard,
  buildStatusCard,
  buildUsageCard,
} from './feishu-cards.js';
import { downloadFeishuMedia, sendFeishuArtifact } from './feishu-media.js';
import { buildFeishuTarget, parseFeishuInboundContent } from './feishu-message-utils.js';
import { FeishuProgressReporter } from './feishu-progress.js';
import { syncFeishuSlashCommands } from './feishu-slash-panel.js';
import { FeishuStreamSession } from './feishu-stream-card.js';
import { FeishuTransport } from './feishu-transport.js';

export class FeishuChannelAdapter implements ChannelAdapter {
  readonly channelId: string;
  readonly botId: string;
  readonly type = 'feishu';
  private readonly transport: FeishuTransport;
  private readonly inboxDir: string;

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
    );
    return await FeishuStreamSession.create({
      client: this.transport.client,
      target,
      options,
      progress,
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

  async sendStatusCard(target: DeliveryTarget, title: string, markdown: string): Promise<void> {
    await this.sendInteractiveCard(target, buildStatusCard(title, markdown));
  }

  async sendUsageCard(target: DeliveryTarget, usage: AgyUsageResult): Promise<InteractiveCardRef> {
    return await this.sendInteractiveCard(target, buildUsageCard(usage));
  }

  async updateUsageCard(ref: InteractiveCardRef, usage: AgyUsageResult): Promise<void> {
    await this.patchInteractiveCard(ref.messageId, buildUsageCard(usage));
  }

  async sendArtifact(target: DeliveryTarget, artifact: OutboundArtifact): Promise<void> {
    await sendFeishuArtifact(this.transport.client, target, artifact);
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    await this.transport.client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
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

  private async normalizeInboundMessage(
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
    const rawChatType = String(msg.chat_type ?? 'p2p');
    const chatType: 'p2p' | 'group' = rawChatType === 'group' ? 'group' : 'p2p';
    const messageType = String(msg.message_type ?? 'text');
    const contentJson = String(msg.content ?? '{}');
    const threadId =
      typeof msg.thread_id === 'string' && msg.thread_id
        ? msg.thread_id
        : typeof msg.root_id === 'string' && msg.root_id
          ? msg.root_id
          : undefined;
    const mentions = Array.isArray(msg.mentions)
      ? (msg.mentions as Array<{ key?: string; id?: { open_id?: string }; name?: string }>)
      : undefined;

    const parsed = parseFeishuInboundContent(
      messageType,
      contentJson,
      mentions,
      this.transport.getBotOpenId(),
    );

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
    });

    // Fetch quoted parent message text if present and check if parent was sent by this bot
    let quote: InboundMessage['quote'];
    let isReplyToBot = false;
    const parentId = typeof msg.parent_id === 'string' ? msg.parent_id : undefined;
    if (parentId) {
      try {
        const quoted = await this.transport.client.im.v1.message.get({
          path: { message_id: parentId },
        });
        const item = quoted?.data?.items?.[0];
        const botOpenId = this.transport.getBotOpenId();
        isReplyToBot = Boolean(
          item?.sender?.sender_type === 'app' ||
            (botOpenId && item?.sender?.id === botOpenId),
        );
        if (item?.body?.content) {
          const qParsed = parseFeishuInboundContent(
            item.msg_type ?? 'text',
            item.body.content,
          );
          if (qParsed.text) {
            quote = {
              messageId: parentId,
              text: qParsed.text,
              senderId: item.sender?.id,
            };
          }
        }
      } catch {
        // ignore quote lookup failure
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

    if (!chatId || !messageId) return null;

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
