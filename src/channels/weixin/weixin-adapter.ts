import { join } from 'node:path';
import { BotRegistry } from '../../bots/bot-registry.js';
import { getBotPaths } from '../../config/paths.js';
import {
  resolveSecretValue,
  type WeixinChannelBinding,
} from '../../config/schema.js';
import {
  formatBucketLabel,
  formatCompactResetInfo,
  getQuotaLevel,
  type AgyUsageResult,
} from '../../runtime/usage-fetcher.js';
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
import {
  downloadWeixinInboundMedia,
  MAX_INBOUND_MEDIA_BYTES,
  sendWeixinArtifact,
} from './weixin-media.js';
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
  private stopController: AbortController | null = null;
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
      renderMode: binding.ux?.renderMode ?? 'native',
      tableMode: binding.ux?.tableMode ?? 'auto',
      linkMode: binding.ux?.linkMode ?? 'footnote',
      preventFalseLinks: binding.ux?.preventFalseLinks ?? true,
      bubbleSplit: binding.ux?.bubbleSplit ?? 'auto',
      targetBubbleChars: binding.ux?.targetBubbleChars ?? 550,
      promptHint: binding.ux?.promptHint ?? true,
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

  private isWxAdmin(senderId: string): boolean {
    if (this.binding.ownerUserId) {
      return senderId === this.binding.ownerUserId;
    }
    return this.access.dmPolicy === 'allowlist' && this.access.allowedUsers.includes(senderId);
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
    this.stopController?.abort();
    this.stopController = new AbortController();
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
    this.stopController?.abort();
    this.stopController = null;
    for (const stream of this.activeStreams) {
      await stream.abort('adapter stopped').catch(() => undefined);
    }
    this.activeStreams.clear();
    await this.poller?.stop().catch(() => undefined);
    this.interactions.clearAll();
    this.started = false;
  }

  private async handleInboundMessage(message: WeixinMessage): Promise<boolean> {
    const handlers = this.handlers;
    if (!handlers) return false;
    if (message.message_type === 2) return false;
    const senderId =
      typeof message.from_user_id === 'string' ? message.from_user_id.trim() : '';
    if (!senderId) return false;
    if (!this.isSenderAllowed(senderId)) return false;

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
    const lowerTrimmed = trimmed.toLowerCase();

    if (lowerTrimmed === '/more' || lowerTrimmed === '/next') {
      await this.handleMore(target);
      return true;
    }

    if (lowerTrimmed === '/wx' || lowerTrimmed.startsWith('/wx ')) {
      await this.handleWxCommand(target, senderId, trimmed.slice(3).trim());
      return true;
    }

    if (
      !trimmed.startsWith('/') &&
      !this.interactions.hasPending(senderId) &&
      this.pagination.has(senderId) &&
      (lowerTrimmed === 'more' || trimmed === '继续' || trimmed === '下一页')
    ) {
      await this.handleMore(target);
      return true;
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
          return true;
        }
        if (interaction.action) {
          await handlers.onCardAction(interaction.action);
          return true;
        }
      }
    }

    const mediaResult = await downloadWeixinInboundMedia(
      this.api,
      message,
      target,
      this.inboxDir,
      {
        maxBytes: MAX_INBOUND_MEDIA_BYTES,
        signal: this.stopController?.signal,
        onLog: (msg) => this.log(msg),
      },
    );
    const warnings: string[] = [...mediaResult.warnings];
    const attachments = mediaResult.attachments;

    let effectiveText = text;
    const hasVideo = (message.item_list ?? []).some(
      (item) => item?.type === 5 || (item.video_item && typeof item.video_item === 'object'),
    );
    const hasVoice = (message.item_list ?? []).some(
      (item) => item?.type === 3 || (item.voice_item && typeof item.voice_item === 'object'),
    );
    if (!effectiveText && attachments.length === 0) {
      if (hasVideo) {
        effectiveText = '（收到视频消息，未能下载视频附件）';
        if (warnings.length === 0) warnings.push('视频消息未包含可下载的媒体流');
      } else if (hasVoice) {
        effectiveText = '（收到语音消息，微信未附带转写且未能下载音频）';
        if (warnings.length === 0) warnings.push('语音消息未附带转写且未包含可下载音频流');
      }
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
    return true;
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
      renderMode: this.ux.renderMode,
      tableMode: this.ux.tableMode,
      linkMode: this.ux.linkMode,
      preventFalseLinks: this.ux.preventFalseLinks,
      bubbleSplit: markdown ? this.ux.bubbleSplit : 'off',
      targetBubbleChars: this.ux.targetBubbleChars,
      maxChars: this.ux.maxChars,
      maxChunksPerTurn: this.ux.maxChunksPerTurn,
      budget: this.budget,
      pagination: this.pagination,
      sendChunk: this.makeChunkSender(target.chatId),
      onWarn: (msg) => this.log(`[weixin:${this.channelId}] ${msg}`),
    });
    return result.providerMessageIds[0] ?? null;
  }

  private persistWxUxUpdate(): boolean {
    try {
      const registry = new BotRegistry(this.customHome);
      if (!registry.hasBot(this.botId)) return false;
      registry.updateBot(this.botId, (current) => ({
        ...current,
        channels: current.channels.map((ch) =>
          ch.id === this.channelId && ch.type === 'weixin'
            ? { ...ch, ux: { ...ch.ux, ...this.ux } }
            : ch,
        ),
      }));
      return true;
    } catch (error) {
      this.log(
        `[weixin:${this.channelId}] failed to persist /wx ux settings: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private formatWxConfigText(): string {
    return [
      '▎ 微信体验设置',
      `• 渲染：${this.ux.renderMode} · 表格：${this.ux.tableMode}`,
      `• 分泡：${this.ux.bubbleSplit} (${this.ux.targetBubbleChars}字) · 进度：${this.ux.progress}`,
      `• 链接：${this.ux.linkMode} · 蓝链防护：${this.ux.preventFalseLinks ? '开' : '关'} · 引导：${this.ux.promptHint ? '开' : '关'}`,
      '',
      '▸ 快捷修改（/wx <项> <值>）',
      '• mode native|plain · table auto|native|card',
      '• bubble on|off · chars <250-1800>',
      '• links footnote|inline|strip-local',
      '• bluelink on|off · hint on|off',
      '• progress typing|milestone|off',
    ].join('\n');
  }

  private async handleWxCommand(
    target: DeliveryTarget,
    senderId: string,
    args: string,
  ): Promise<void> {
    if (!this.isWxAdmin(senderId)) {
      await this.sendPlainText(target, '⛔ 仅频道管理员（Owner）可执行 /wx 配置命令。');
      return;
    }
    const trimmed = args.trim();
    if (!trimmed || trimmed.toLowerCase() === 'status' || trimmed.toLowerCase() === 'show') {
      await this.sendPlainText(target, this.formatWxConfigText());
      return;
    }

    const parts = trimmed.split(/\s+/);
    const key = (parts[0] ?? '').toLowerCase();
    const val = (parts[1] ?? '').toLowerCase();
    let updatedSummary: string | null = null;

    if (key === 'mode' || key === 'render' || key === 'markdown') {
      if (val === 'native' || val === 'md' || val === 'markdown') {
        this.ux.renderMode = 'native';
        updatedSummary = '已切换为原生 Markdown 渲染模式（native，保留表格/粗体/代码块给微信原生渲染）';
      } else if (val === 'plain' || val === 'text') {
        this.ux.renderMode = 'plain';
        updatedSummary = '已切换为纯文本美化模式（plain，兼容旧版微信客户端）';
      } else {
        await this.sendPlainText(target, '用法：/wx mode native|plain');
        return;
      }
    } else if (key === 'table' || key === 'tables') {
      if (val === 'auto' || val === 'native' || val === 'card') {
        this.ux.tableMode = val;
        updatedSummary = `已切换表格渲染策略为 ${val}`;
      } else {
        await this.sendPlainText(target, '用法：/wx table auto|native|card');
        return;
      }
    } else if (key === 'bubble' || key === 'bubbles' || key === 'split') {
      if (val === 'on' || val === 'auto' || val === 'true') {
        this.ux.bubbleSplit = 'auto';
        updatedSummary = '已开启多气泡语义拆分（auto）';
      } else if (val === 'off' || val === 'false') {
        this.ux.bubbleSplit = 'off';
        updatedSummary = '已关闭多气泡拆分（单气泡上限合并）';
      } else {
        await this.sendPlainText(target, '用法：/wx bubble on|off');
        return;
      }
    } else if (key === 'links' || key === 'link') {
      if (val === 'footnote' || val === 'inline' || val === 'strip-local') {
        this.ux.linkMode = val;
        updatedSummary = `已切换链接模式为 ${val}`;
      } else {
        await this.sendPlainText(target, '用法：/wx links footnote|inline|strip-local');
        return;
      }
    } else if (key === 'bluelink' || key === 'falselink') {
      if (val === 'on' || val === 'true') {
        this.ux.preventFalseLinks = true;
        updatedSummary = '已开启防文件名假蓝链';
      } else if (val === 'off' || val === 'false') {
        this.ux.preventFalseLinks = false;
        updatedSummary = '已关闭防文件名假蓝链';
      } else {
        await this.sendPlainText(target, '用法：/wx bluelink on|off');
        return;
      }
    } else if (key === 'hint' || key === 'prompt') {
      if (val === 'on' || val === 'true') {
        this.ux.promptHint = true;
        updatedSummary = '已开启微信移动端精简回复引导（新会话 /n 后生效）';
      } else if (val === 'off' || val === 'false') {
        this.ux.promptHint = false;
        updatedSummary = '已关闭微信移动端精简回复引导（新会话 /n 后生效）';
      } else {
        await this.sendPlainText(target, '用法：/wx hint on|off');
        return;
      }
    } else if (key === 'progress') {
      if (val === 'typing' || val === 'milestone' || val === 'off') {
        this.ux.progress = val;
        updatedSummary = `已切换进度提示模式为 ${val}`;
      } else {
        await this.sendPlainText(target, '用法：/wx progress typing|milestone|off');
        return;
      }
    } else if (key === 'chars' || key === 'bubblechars') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 250 || n > 1800) {
        await this.sendPlainText(target, '用法：/wx chars <250-1800>（例如 /wx chars 500）');
        return;
      }
      this.ux.targetBubbleChars = n;
      updatedSummary = `已将单气泡目标字数调整为 ${n}`;
    } else {
      await this.sendPlainText(target, `未知子命令：${key}\n\n${this.formatWxConfigText()}`);
      return;
    }

    const persisted = this.persistWxUxUpdate();
    const suffix = persisted ? '（已持久化保存）' : '（当前运行生效）';
    await this.sendPlainText(target, `✅ ${updatedSummary}${suffix}`);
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

    if (this.ux.renderMode === 'native' && this.ux.tableMode !== 'card') {
      const sessionShort = state.sessionId ? state.sessionId.slice(0, 8) : '未创建';
      const text = [
        `### ${state.botName} 快捷菜单`,
        '',
        '| 项目 | 当前值 |',
        '| --- | --- |',
        `| 会话 | ${state.sessionTitle} (\`${sessionShort}\`) |`,
        `| 模型 | \`${model}\` |`,
        `| 推理 / 模式 | \`${effort}\` / \`${mode}\` |`,
        `| 审批策略 | \`${state.approvalPolicy}\` |`,
        `| 记忆 / 技能 / 提案 | ${state.memoryCount} / ${state.skillCount} / ${state.pendingProposals} |`,
        '',
        '| 短命令 | 功能 |',
        '| --- | --- |',
        '| `/u` · `/s` | 额度速览 · 当前状态 |',
        '| `/n` · `/x` | 新会话 · 停止生成 |',
        '| `/m` · `/wx` | 快捷菜单 · 微信排版 |',
        '| `/model` · `/effort` | 切模型 · 切思考等级 |',
        '| `/approval` · `/evo` | 审批策略 · 自进化提案 |',
      ].join('\n');
      await this.sendPlainText(target, text);
      return;
    }

    const text = [
      `▎ ${state.botName} 快捷菜单`,
      '',
      `• 会话：${state.sessionTitle}（${state.sessionId ? state.sessionId.slice(0, 8) : '未创建'}）`,
      `• 模型：${model}`,
      `• 推理 / 模式：${effort} / ${mode}`,
      `• 审批策略：${state.approvalPolicy}`,
      `• 记忆 ${state.memoryCount} 条 ｜ 技能 ${state.skillCount} 个 ｜ 待审提案 ${state.pendingProposals} 条`,
      '',
      '▸ 手机极简短命令',
      '• /u 额度   /s 状态   /n 新会话   /x 停止',
      '• /m 菜单   /h 帮助   /wx 排版设置',
      '',
      '▸ 切换配置',
      '• /model [名称或序号]  ·  /effort [等级]',
      '• /approval smart|turbo|strict  ·  /evo list',
    ].join('\n');
    await this.sendPlainText(target, text);
  }

  async sendUsageCard(target: DeliveryTarget, usage: AgyUsageResult): Promise<InteractiveCardRef> {
    const now = new Date();
    const useNativeTable = this.ux.renderMode === 'native' && this.ux.tableMode !== 'card';

    if (useNativeTable) {
      const lines: string[] = ['### 订阅额度速览', ''];
      if (!usage.groups || usage.groups.length === 0) {
        lines.push(usage.response || usage.description || '暂无可用额度数据。');
      } else {
        for (let gIdx = 0; gIdx < usage.groups.length; gIdx += 1) {
          const group = usage.groups[gIdx];
          lines.push(`#### ${group.name}`, '', '| 窗口 | 剩余 | 重置 |', '| --- | --- | --- |');
          for (const bucket of group.buckets) {
            const level = getQuotaLevel(bucket.remaining_fraction);
            const dot = level.color === 'green' ? '🟢' : level.color === 'orange' ? '🟡' : '🔴';
            const label = formatBucketLabel(bucket);
            const reset = formatCompactResetInfo(bucket, now);
            lines.push(`| ${label} | ${dot} \`${level.pct}%\` | ${reset.primary || '—'} |`);
          }
          if (gIdx < usage.groups.length - 1) lines.push('');
        }
      }
      const messageId = await this.sendPlainText(target, lines.join('\n'));
      return {
        channelId: this.channelId,
        messageId: messageId ?? '',
        chatId: target.chatId,
      };
    }

    const lines: string[] = ['▎ 订阅额度速览', ''];

    if (!usage.groups || usage.groups.length === 0) {
      lines.push(usage.response || usage.description || '暂无可用额度数据。');
    } else {
      for (let gIdx = 0; gIdx < usage.groups.length; gIdx += 1) {
        const group = usage.groups[gIdx];
        lines.push(`▸ ${group.name}`);
        for (const bucket of group.buckets) {
          const level = getQuotaLevel(bucket.remaining_fraction);
          const dot = level.color === 'green' ? '🟢' : level.color === 'orange' ? '🟡' : '🔴';
          const label = formatBucketLabel(bucket);
          const reset = formatCompactResetInfo(bucket, now);
          const resetText = reset.primary ? ` · ${reset.primary}` : '';
          lines.push(`  ${dot} ${label}：${level.pct}%${resetText}`);
        }
        if (gIdx < usage.groups.length - 1) lines.push('');
      }
    }

    const messageId = await this.sendPlainText(target, lines.join('\n'));
    return {
      channelId: this.channelId,
      messageId: messageId ?? '',
      chatId: target.chatId,
    };
  }

  async sendStatusCard(target: DeliveryTarget, title: string, markdown: string): Promise<void> {
    await this.sendText(target, `## ${title}\n\n${markdown}`);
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
      onLog: this.onLog,
      sendCaption: async (caption) => {
        await this.sendText(target, caption);
      },
    });
  }
}
