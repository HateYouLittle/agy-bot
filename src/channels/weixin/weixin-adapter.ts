import { join } from 'node:path';
import { getBotPaths } from '../../config/paths.js';
import {
  resolveSecretValue,
  type WeixinChannelBinding,
} from '../../config/schema.js';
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
  createWeixinApi,
  extractWeixinReplyReference,
  extractWeixinText,
  normalizeWeixinApiBaseUrl,
  weixinMessageId,
  type WeixinApi,
  type WeixinMessage,
} from './weixin-api.js';
import {
  formatWeixinApprovalText,
  formatWeixinQuestionText,
  WeixinInteractionManager,
} from './weixin-interaction.js';
import {
  delayWithAbort,
  WeixinPoller,
  type WeixinPollerOptions,
} from './weixin-poller.js';
import {
  deliverChunkedReply,
  WeixinPaginationStore,
  WeixinSendBudget,
} from './weixin-render.js';
import { downloadWeixinInboundMedia, sendWeixinArtifact } from './weixin-media.js';
import { WeixinChannelStateStore } from './weixin-state.js';
import { WeixinStreamHandle } from './weixin-stream.js';

export interface WeixinChannelAdapterOptions {
  customHome?: string;
  onLog?: (message: string) => void;
  api?: WeixinApi;
  token?: string;
  fetchImpl?: typeof fetch;
  uploadFetchImpl?: typeof fetch;
  stateStore?: WeixinChannelStateStore;
  poller?: WeixinPoller;
  pollerOptions?: Partial<
    Pick<
      WeixinPollerOptions,
      'onLog' | 'startRetryDelaysMs' | 'reconnectDelaysMs' | 'sleep' | 'logger'
    >
  >;
}

export class WeixinChannelAdapter implements ChannelAdapter {
  readonly channelId: string;
  readonly botId: string;
  readonly type = 'weixin';

  private readonly binding: WeixinChannelBinding;
  private readonly ux: WeixinChannelBinding['ux'];
  private readonly access: WeixinChannelBinding['access'];
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly api: WeixinApi;
  private readonly state: WeixinChannelStateStore;
  private readonly budget: WeixinSendBudget;
  private readonly pagination = new WeixinPaginationStore();
  private readonly interactions = new WeixinInteractionManager();
  private readonly pendingProposals = new Map<string, Set<string>>();
  private readonly remindedProposals = new Map<string, Set<string>>();
  private readonly activeStreams = new Set<WeixinStreamHandle>();
  private readonly onLog: (message: string) => void;
  private readonly inboxDir: string;
  private readonly customHome?: string;
  private readonly pollerOptions: WeixinChannelAdapterOptions['pollerOptions'];
  private poller: WeixinPoller | null;
  private handlers: {
    onMessage: InboundMessageHandler;
    onCardAction: CardActionHandler;
  } | null = null;
  private started = false;

  constructor(
    botId: string,
    binding: WeixinChannelBinding,
    options: WeixinChannelAdapterOptions = {},
  ) {
    this.botId = botId;
    this.channelId = binding.id;
    this.binding = binding;
    this.customHome = options.customHome;
    this.onLog = options.onLog ?? (() => {});
    this.ux = {
      progress: binding.ux?.progress ?? 'typing',
      maxChars: binding.ux?.maxChars ?? 1_800,
      maxChunksPerTurn: binding.ux?.maxChunksPerTurn ?? 3,
      sendBudget: binding.ux?.sendBudget ?? 8,
    };
    this.access = binding.access ?? {
      dmPolicy: 'allowlist',
      allowedUsers: [],
      groupPolicy: 'disabled',
      allowedGroups: [],
    };
    this.baseUrl = normalizeWeixinApiBaseUrl(binding.baseUrl || 'https://ilinkai.weixin.qq.com/');
    this.token = options.token ?? resolveSecretValue(binding.botToken);
    this.api =
      options.api ??
      createWeixinApi({
        fetchImpl: options.fetchImpl,
        uploadFetchImpl: options.uploadFetchImpl,
      });
    const paths = getBotPaths(botId, options.customHome);
    this.inboxDir = paths.inboxDir;
    this.state =
      options.stateStore ??
      new WeixinChannelStateStore(join(paths.channelsDir, binding.id, 'state.json'));
    this.budget = new WeixinSendBudget(this.ux.sendBudget);
    this.poller = options.poller ?? null;
    this.pollerOptions = options.pollerOptions;
  }

  private log(message: string): void {
    this.onLog(message);
  }

  private isSenderAllowed(senderId: string): boolean {
    if (this.binding.ownerUserId && senderId === this.binding.ownerUserId) return true;
    if (this.access.dmPolicy === 'open') return true;
    return this.access.allowedUsers.includes(senderId);
  }

  getStatus(): { connected: boolean; state: string; lastError?: string | null } {
    return (
      this.poller?.getStatus() ?? {
        connected: false,
        state: this.started ? 'connecting' : 'idle',
        lastError: null,
      }
    );
  }

  async start(handlers: {
    onMessage: InboundMessageHandler;
    onCardAction: CardActionHandler;
  }): Promise<void> {
    this.handlers = handlers;
    await this.state.load();
    await this.state.bindToken(this.token);
    if (!this.poller) {
      this.poller = new WeixinPoller({
        api: this.api,
        baseUrl: this.baseUrl,
        token: this.token,
        state: this.state,
        onMessage: (message) => this.handleInboundMessage(message),
        onLog: this.pollerOptions?.onLog ?? this.onLog,
        logger: this.pollerOptions?.logger,
        startRetryDelaysMs: this.pollerOptions?.startRetryDelaysMs,
        reconnectDelaysMs: this.pollerOptions?.reconnectDelaysMs,
        sleep: this.pollerOptions?.sleep ?? delayWithAbort,
      });
    }
    this.started = true;
    await this.poller.start();
  }

  async stop(): Promise<void> {
    for (const stream of this.activeStreams) {
      await stream.abort('adapter stopped').catch(() => undefined);
    }
    this.activeStreams.clear();
    await this.poller?.stop().catch(() => undefined);
    this.interactions.clearAll();
    this.started = false;
  }

  private async handleInboundMessage(message: WeixinMessage): Promise<void> {
    const handlers = this.handlers;
    if (!handlers) return;
    if (message.message_type === 2) return;
    const senderId =
      typeof message.from_user_id === 'string' ? message.from_user_id.trim() : '';
    if (!senderId) return;
    if (!this.isSenderAllowed(senderId)) return;

    const messageId = weixinMessageId(message) ?? `weixin-${Date.now()}`;
    const target: DeliveryTarget = {
      channelId: this.channelId,
      channelType: 'weixin',
      chatId: senderId,
      chatType: 'p2p',
      chatKey: `${this.channelId}:p2p:${senderId}`,
      replyToMessageId: messageId,
    };

    if (typeof message.context_token === 'string' && message.context_token.trim()) {
      const seq = message.seq;
      const messageTimeMs =
        typeof message.create_time_ms === 'number' ? message.create_time_ms : undefined;
      await this.state.recordContextToken(
        senderId,
        message.context_token,
        seq,
        messageTimeMs,
      );
    }
    this.budget.reset(senderId, this.ux.sendBudget);

    const text = extractWeixinText(message) ?? '';
    const trimmed = text.trim();

    if (trimmed.toLowerCase() === '/more') {
      await this.handleMore(target);
      return;
    }

    if (!trimmed.startsWith('/') && this.interactions.hasPending(senderId)) {
      const interaction = this.interactions.tryHandleReply(senderId, text, {
        channelId: this.channelId,
        operatorId: senderId,
        messageId,
      });
      if (interaction) {
        if (interaction.replyText) {
          await this.sendText(target, interaction.replyText);
          return;
        }
        if (interaction.action) {
          await handlers.onCardAction(interaction.action);
          return;
        }
      }
    }

    const mediaResult = await downloadWeixinInboundMedia(
      this.api,
      message,
      target,
      this.inboxDir,
    );
    const warnings: string[] = [...mediaResult.warnings];
    const attachments = mediaResult.attachments;

    let effectiveText = text;
    const hasVideo = (message.item_list ?? []).some(
      (item) => item?.type === 5 || (item.video_item && typeof item.video_item === 'object'),
    );
    if (!effectiveText && hasVideo && attachments.length === 0) {
      effectiveText = '（收到视频消息，当前暂不支持解析视频内容）';
      warnings.push('暂不支持解析入站视频流');
    }

    let quote: InboundMessage['quote'];
    let isReplyToBot = false;
    let outboundQuoteResolved = false;
    const ref = extractWeixinReplyReference(message, {
      resolveContent: (details) => {
        const resolved = this.state.lookupOutboundForQuote(details);
        if (resolved) outboundQuoteResolved = true;
        return resolved;
      },
    });
    if (ref?.content) {
      quote = {
        messageId: ref.messageId ?? '',
        text: ref.content,
      };
      if (outboundQuoteResolved) {
        isReplyToBot = true;
      } else if (ref.messageId) {
        isReplyToBot =
          this.state.lookupOutboundForQuote({ messageId: ref.messageId }) === ref.content;
      }
    }

    const inbound: InboundMessage = {
      eventId: messageId,
      messageId,
      channelId: this.channelId,
      channelType: 'weixin',
      chatId: senderId,
      chatType: 'p2p',
      senderId,
      text: effectiveText,
      mentionsBot: true,
      isReplyToBot,
      ...(quote ? { quote } : {}),
      attachments,
      ...(warnings.length > 0 ? { warnings } : {}),
      receivedAt: Date.now(),
      target,
    };
    await handlers.onMessage(inbound);
  }

  private unremindedProposalCount(chatId: string): number {
    const pending = this.pendingProposals.get(chatId);
    if (!pending || pending.size === 0) return 0;
    const reminded = this.remindedProposals.get(chatId);
    let count = 0;
    for (const id of pending) {
      if (!reminded?.has(id)) count += 1;
    }
    return count;
  }

  private markProposalsReminded(chatId: string): void {
    const pending = this.pendingProposals.get(chatId);
    if (!pending || pending.size === 0) return;
    const reminded = this.remindedProposals.get(chatId) ?? new Set<string>();
    for (const id of pending) reminded.add(id);
    this.remindedProposals.set(chatId, reminded);
  }

  private removeProposalTracking(chatId: string, proposalId: string): void {
    const pending = this.pendingProposals.get(chatId);
    if (pending) {
      pending.delete(proposalId);
      if (pending.size === 0) this.pendingProposals.delete(chatId);
    }
    const reminded = this.remindedProposals.get(chatId);
    if (reminded) {
      reminded.delete(proposalId);
      if (reminded.size === 0) this.remindedProposals.delete(chatId);
    }
  }

  private makeChunkSender(chatId: string): (chunk: string) => Promise<Record<string, unknown>> {
    return async (chunk: string) => {
      const resp = await this.api.sendText({
        baseUrl: this.baseUrl,
        token: this.token,
        toUserId: chatId,
        text: chunk,
        contextToken: this.state.getContextToken(chatId),
      });
      const id = resp.providerMessageIds?.[0];
      if (id) {
        await this.state.recordOutbound(id, chunk, Date.now()).catch(() => undefined);
      }
      return resp;
    };
  }

  private async sendRenderedText(
    target: DeliveryTarget,
    text: string,
    markdown: boolean,
  ): Promise<string | null> {
    const result = await deliverChunkedReply({
      chatId: target.chatId,
      text,
      markdown,
      maxChars: this.ux.maxChars,
      maxChunksPerTurn: this.ux.maxChunksPerTurn,
      budget: this.budget,
      pagination: this.pagination,
      sendChunk: this.makeChunkSender(target.chatId),
      onWarn: (msg) => this.log(`[weixin:${this.channelId}] ${msg}`),
    });
    return result.providerMessageIds[0] ?? null;
  }

  private async handleMore(target: DeliveryTarget): Promise<void> {
    if (!this.pagination.has(target.chatId)) {
      await this.sendText(target, '当前没有待续发的长回复内容。');
      return;
    }
    await deliverChunkedReply({
      chatId: target.chatId,
      isMore: true,
      markdown: false,
      maxChars: this.ux.maxChars,
      maxChunksPerTurn: this.ux.maxChunksPerTurn,
      budget: this.budget,
      pagination: this.pagination,
      sendChunk: this.makeChunkSender(target.chatId),
      onWarn: (msg) => this.log(`[weixin:${this.channelId}] ${msg}`),
    });
  }

  async openStream(
    target: DeliveryTarget,
    options?: StreamOptions,
  ): Promise<ChannelStreamHandle> {
    const stream = new WeixinStreamHandle({
      api: this.api,
      baseUrl: this.baseUrl,
      token: this.token,
      target,
      state: this.state,
      ux: this.ux,
      budget: this.budget,
      pagination: this.pagination,
      onLog: this.onLog,
      pendingProposalCount: () => this.unremindedProposalCount(target.chatId),
      onProposalReminderSent: () => this.markProposalsReminded(target.chatId),
      onDispose: () => {
        this.activeStreams.delete(stream);
      },
      signal: options?.signal,
    });
    this.activeStreams.add(stream);
    try {
      await stream.ready();
    } catch (error) {
      this.activeStreams.delete(stream);
      throw error;
    }
    return stream;
  }

  async sendText(target: DeliveryTarget, text: string): Promise<string | null> {
    return await this.sendRenderedText(target, text, true);
  }

  private async sendPlainText(target: DeliveryTarget, text: string): Promise<string | null> {
    return await this.sendRenderedText(target, text, false);
  }

  async sendApprovalCard(target: DeliveryTarget, req: ApprovalPrompt): Promise<InteractiveCardRef> {
    const text = formatWeixinApprovalText(req);
    this.interactions.registerApproval(target.chatId, req);
    let messageId: string | null = null;
    try {
      messageId = await this.sendPlainText(target, text);
    } catch (error) {
      this.interactions.clear(req.requestId);
      throw error;
    }
    if (messageId) this.interactions.setMessageId(req.requestId, messageId);
    return {
      channelId: this.channelId,
      messageId: messageId ?? '',
      chatId: target.chatId,
    };
  }

  async updateApprovalCard(
    _ref: InteractiveCardRef,
    req: ApprovalPrompt,
    _decision: ApprovalDecision,
    _opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void> {
    // Silent cleanup saves Weixin send quota; no extra text message is sent.
    this.interactions.clear(req.requestId);
  }

  async sendQuestionCard(target: DeliveryTarget, req: QuestionPrompt): Promise<InteractiveCardRef> {
    const text = formatWeixinQuestionText(req);
    this.interactions.registerQuestion(target.chatId, req);
    let messageId: string | null = null;
    try {
      messageId = await this.sendPlainText(target, text);
    } catch (error) {
      this.interactions.clear(req.requestId);
      throw error;
    }
    if (messageId) this.interactions.setMessageId(req.requestId, messageId);
    return {
      channelId: this.channelId,
      messageId: messageId ?? '',
      chatId: target.chatId,
    };
  }

  async updateQuestionCard(
    _ref: InteractiveCardRef,
    req: QuestionPrompt,
    _answer: QuestionAnswer,
    _opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void> {
    this.interactions.clear(req.requestId);
  }

  async sendMenuCard(target: DeliveryTarget, state: MenuState): Promise<void> {
    const model = state.configOptions.find((o) => o.id === 'model')?.currentValue ?? 'default';
    const effort =
      state.configOptions.find((o) => o.id === 'thought_level')?.currentValue ?? 'default';
    const mode = state.configOptions.find((o) => o.id === 'mode')?.currentValue ?? 'default';
    const text = [
      `【${state.botName} 交互菜单】`,
      `会话：${state.sessionTitle}（${state.sessionId ? state.sessionId.slice(0, 8) : '未创建'}）`,
      `模型 / 推理 / 模式：${model} / ${effort} / ${mode}`,
      `审批策略：${state.approvalPolicy}`,
      `长期记忆：${state.memoryCount} 条 | 技能：${state.skillCount} 个 | 待审提案：${state.pendingProposals} 条`,
      '',
      '常用修改命令：',
      '- /model <名称或序号>',
      '- /effort <等级或序号>',
      '- /permission <模式>',
      '- /approval <smart|turbo|strict>',
      '- /evo list（查看待审提案）',
    ].join('\n');
    await this.sendPlainText(target, text);
  }

  async sendStatusCard(target: DeliveryTarget, title: string, markdown: string): Promise<void> {
    await this.sendText(target, `【${title}】\n\n${markdown}`);
  }

  async sendEvolutionProposalCard(
    target: DeliveryTarget,
    proposal: EvolutionProposalView,
  ): Promise<InteractiveCardRef> {
    // Do not proactively push (avoids burning Weixin send quota / ret=-2); mark for next reply instead.
    const set = this.pendingProposals.get(target.chatId) ?? new Set<string>();
    set.add(proposal.id);
    this.pendingProposals.set(target.chatId, set);
    const reminded = this.remindedProposals.get(target.chatId);
    if (reminded) {
      reminded.delete(proposal.id);
      if (reminded.size === 0) this.remindedProposals.delete(target.chatId);
    }
    return {
      channelId: this.channelId,
      messageId: '',
      chatId: target.chatId,
    };
  }

  async updateEvolutionProposalCard(
    ref: InteractiveCardRef,
    proposal: EvolutionProposalView,
    _status: 'applied' | 'rejected',
    _detail?: string,
    _opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void> {
    this.removeProposalTracking(ref.chatId, proposal.id);
  }

  async sendArtifact(target: DeliveryTarget, artifact: OutboundArtifact): Promise<void> {
    await sendWeixinArtifact({
      api: this.api,
      baseUrl: this.baseUrl,
      token: this.token,
      target,
      artifact,
      state: this.state,
      budget: this.budget,
      sendCaption: async (caption) => {
        await this.sendText(target, caption);
      },
    });
  }
}
