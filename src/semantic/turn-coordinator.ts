import { randomUUID } from 'node:crypto';
import { BotRegistry } from '../bots/bot-registry.js';
import { detectSkillNamesFromToolEvent } from '../bots/skill-auditor.js';
import { ensureIsolatedDirPermissions } from '../bots/workspace-sync.js';
import { getBotPaths } from '../config/paths.js';
import type { ChannelBinding } from '../config/schema.js';
import type { MemoryCompactionResult } from '../evolution/memory-consolidator.js';
import { formatHindsightRecallBlock, recallHindsight } from '../memory/hindsight-client.js';
import type { BroadcastMessageRecord } from '../memory/sqlite-store.js';
import type { AcpClient } from '../runtime/acp-client.js';
import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpQuestionParams,
  AcpRequestPermissionParams,
  AcpStreamEvent,
} from '../runtime/acp-protocol.js';
import type { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import { composeSystemPromptAppend } from '../runtime/prompt-composer.js';
import type { SchedulerService } from '../scheduler/cron-service.js';
import { BusyTurnDispatcher } from './busy-dispatcher.js';
import { evaluateApprovalPolicy } from './approval-policy.js';
import type { ChannelAdapter, ChannelManager } from './channel-adapter.js';
import { CommandRouter, isBypassCommand } from './command-router.js';
import {
  detectImageFormatFromFile,
  isFeishuUploadableImageMime,
  resolveBase64ImageMimeType,
  stripBase64DataUrlPrefix,
} from './image-mime.js';
import {
  evaluateAdminAccess,
  evaluateChannelAccess,
  evaluateInboundPreflightAccess,
} from './router.js';
import type { SessionStore } from './session-store.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  CardActionEvent,
  ChannelStreamHandle,
  DeliveryTarget,
  InboundMessage,
  InteractiveCardRef,
  OutboundArtifact,
  QuestionAnswer,
  QuestionPrompt,
} from './types.js';

export function buildWeixinMobileFormattingHint(renderMode: 'native' | 'plain' = 'native'): string {
  if (renderMode === 'plain') {
    return `# Channel Output Format (Weixin Mobile)
This conversation is delivered to a Weixin mobile plain-text chat client:
1. Lead with the conclusion in 1-2 short sentences, then use short paragraphs (2-3 sentences each) with clear blank lines.
2. Prefer concise top-level lists over deeply nested bullets or wide multi-column tables.
3. For local code or log references, write concise \`filename:line\` (for example \`weixin-stream.ts:249\`) instead of \`file://\` markdown links, which cannot be opened on mobile.
4. Keep normal \`https://\` web links when the user needs to click them.`;
  }
  return `# Channel Output Format (Weixin Mobile)
This conversation is delivered to a Weixin mobile client with native Markdown support (headings, bold, inline code, fenced code blocks, lists, and horizontally scrollable tables):
1. Lead with the conclusion in 1-2 short sentences, then use short paragraphs (2-3 sentences each) with clear blank lines.
2. Use clean standard Markdown tables with concise cell values when presenting structured comparisons or metrics; prefer clean lists for long prose.
3. For local code or log references, write concise \`filename:line\` (for example \`weixin-stream.ts:249\`) instead of \`file://\` markdown links, which cannot be opened on mobile.
4. Keep normal \`https://\` web links when the user needs to click them.`;
}

export const WEIXIN_MOBILE_FORMATTING_HINT = buildWeixinMobileFormattingHint('native');

interface PendingInteraction {
  kind: 'approval' | 'question';
  botId: string;
  sessionId: string;
  requesterId: string;
  target: DeliveryTarget;
  cardRef: InteractiveCardRef;
  prompt: ApprovalPrompt | QuestionPrompt;
  resolve: (value: unknown) => void;
  cleanup: () => void;
}

function parseChatKeySegments(
  chatKey: string,
  channelId: string,
): { chatType: 'p2p' | 'group'; chatId: string } | null {
  const prefix = `${channelId}:`;
  if (!chatKey.startsWith(prefix)) return null;
  const rest = chatKey.slice(prefix.length).split(':');
  if (rest.length < 2) return null;
  const [chatType, parsedChatId] = rest;
  if (chatType !== 'p2p' && chatType !== 'group') return null;
  if (!parsedChatId) return null;
  return { chatType, chatId: parsedChatId };
}

function isFatalSessionLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SessionStore is closed|ACP process is not running|spawn error|EACCES/i.test(msg);
}

/** Build ACP prompt content blocks from an inbound message, normalizing image MIME types by magic bytes. */
export function buildInboundPromptBlocks(
  message: InboundMessage,
  broadcastContext?: BroadcastMessageRecord | null,
  recalledContext?: string | null,
): AcpContentBlock[] {
  const parts: string[] = [];
  if (recalledContext?.trim()) {
    parts.push(recalledContext.trim());
  }
  if (broadcastContext) {
    const kindLabel = broadcastContext.kind === 'quota_alert' ? '订阅额度提醒' : '定时任务广播';
    const meta = broadcastContext.sourceId ? ` (ID: ${broadcastContext.sourceId})` : '';
    parts.push(
      `[回复${kindLabel}上下文]\n标题：${broadcastContext.title}${meta}\n内容：\n${broadcastContext.summary}`,
    );
  } else if (message.quote?.text) {
    parts.push(`[引用消息]\n> ${message.quote.text.replace(/\n/g, '\n> ')}`);
  }

  const attachmentNotes: string[] = [];
  const imageBlocks: AcpContentBlock[] = [];

  for (const att of message.attachments) {
    const scopePrefix = att.source === 'quote' ? '引用消息' : '';
    if (att.kind === 'image') {
      const resolvedMime = att.base64Data
        ? resolveBase64ImageMimeType(att.base64Data, att.mimeType)
        : undefined;
      if (att.base64Data && resolvedMime) {
        imageBlocks.push({
          type: 'image',
          data: stripBase64DataUrlPrefix(att.base64Data),
          mimeType: resolvedMime,
        });
        attachmentNotes.push(
          `- ${scopePrefix}附件图片 \`${att.fileName}\` (${resolvedMime}) 已保存至 \`${att.localPath}\``,
        );
      } else {
        const reason = att.note ?? '未能识别或暂不支持内联视觉块';
        const mimeNote = att.mimeType ? ` (${att.mimeType})` : '';
        attachmentNotes.push(
          `- ${scopePrefix}附件图片 \`${att.fileName}\`${mimeNote} 已保存至 \`${att.localPath}\`（${reason}）`,
        );
      }
      continue;
    }

    const mediaLabel =
      att.mediaKind === 'audio'
        ? '语音附件'
        : att.mediaKind === 'video'
          ? '视频附件'
          : '附件文件';
    const noteSuffix = att.note ? `（${att.note}）` : '';
    attachmentNotes.push(
      `- ${scopePrefix}${mediaLabel} \`${att.fileName}\` 已保存至 \`${att.localPath}\`${noteSuffix}`,
    );
  }

  if (attachmentNotes.length > 0) {
    parts.push(`[入站附件]\n${attachmentNotes.join('\n')}`);
  }
  if (message.warnings && message.warnings.length > 0) {
    parts.push(`[媒体处理提示]\n${message.warnings.map((w) => `- ${w}`).join('\n')}`);
  }
  parts.push(message.text);

  return [{ type: 'text', text: parts.join('\n\n') }, ...imageBlocks];
}

export interface TurnCompletedHookPayload {
  botId: string;
  sessionId: string;
  chatKey: string;
  toolCallCount: number;
  userText: string;
  assistantText: string;
}

function truncateProgressText(text: string, maxChars = 1500): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

export function formatToolInput(
  rawInput?: Record<string, unknown>,
  locations?: Array<{ path?: string; line?: number }>,
): string {
  if (rawInput && Object.keys(rawInput).length > 0) {
    try {
      return truncateProgressText(JSON.stringify(rawInput, null, 2));
    } catch {
      // fallback to locations if rawInput cannot be serialized
    }
  }
  if (locations && locations.length > 0) {
    const locText = locations
      .map((loc) => (loc.path ? (loc.line !== undefined ? `${loc.path}:${loc.line}` : loc.path) : ''))
      .filter(Boolean)
      .join('\n');
    if (locText) return truncateProgressText(locText);
  }
  return '';
}

function formatContentItem(item: unknown): string {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return '';
  const block = item as Record<string, unknown>;
  if (block.type === 'text' && typeof block.text === 'string') {
    return block.text;
  }
  if (block.type === 'content' && block.content && typeof block.content === 'object') {
    const nested = block.content as Record<string, unknown>;
    if (nested.type === 'text' && typeof nested.text === 'string') {
      return nested.text;
    }
    return formatContentItem(nested);
  }
  if (block.type === 'diff') {
    const filePath = typeof block.path === 'string' ? block.path : 'file';
    const body =
      typeof block.newText === 'string'
        ? block.newText
        : typeof block.oldText === 'string'
          ? block.oldText
          : '';
    return body ? `[diff] ${filePath}\n${body}` : `[diff] ${filePath}`;
  }
  if (block.type === 'terminal' && typeof block.terminalId === 'string') {
    return `[terminal:${block.terminalId}]`;
  }
  try {
    return JSON.stringify(block, null, 2);
  } catch {
    return String(item);
  }
}

export function extractToolResultText(content?: unknown, rawOutput?: unknown): string {
  if (Array.isArray(content)) {
    const joined = content.map(formatContentItem).filter(Boolean).join('\n').trim();
    if (joined) return truncateProgressText(joined);
  } else if (content !== undefined && content !== null) {
    const formatted = formatContentItem(content).trim();
    if (formatted) return truncateProgressText(formatted);
  }

  if (typeof rawOutput === 'string') {
    const trimmed = rawOutput.trim();
    if (trimmed) return truncateProgressText(trimmed);
  } else if (rawOutput !== undefined && rawOutput !== null) {
    try {
      const json = JSON.stringify(rawOutput, null, 2);
      if (json && json !== '{}' && json !== '[]') {
        return truncateProgressText(json);
      }
    } catch {
      const str = String(rawOutput).trim();
      if (str) return truncateProgressText(str);
    }
  }
  return '';
}

export function readLiveConfigValue(
  configOptions: AcpConfigOption[],
  id: string,
): string | undefined {
  return configOptions.find((o) => o.id === id)?.currentValue;
}

/**
 * Replays desired runtime defaults onto a newly created or reloaded ACP session when the live
 * ACP `configOptions` differ, keeping ACP state aligned with persisted bot/session settings.
 */
export async function applySessionRuntimeConfig(
  client: Pick<AcpClient, 'setConfigOption'>,
  sessionId: string,
  initialConfigOptions: AcpConfigOption[],
  desired: { model?: string | null; effort?: string | null; mode?: string | null },
): Promise<AcpConfigOption[]> {
  let configOptions = initialConfigOptions;
  const entries: Array<[id: string, value: string | null | undefined]> = [
    ['model', desired.model],
    ['thought_level', desired.effort],
    ['mode', desired.mode],
  ];

  for (const [configId, targetValue] of entries) {
    if (!targetValue) continue;
    const liveValue = readLiveConfigValue(configOptions, configId);
    if (liveValue === targetValue) continue;
    if (configId === 'mode' && targetValue === 'default' && !liveValue) continue;
    try {
      const res = await client.setConfigOption(sessionId, configId, targetValue);
      if (res.configOptions) configOptions = res.configOptions;
    } catch {
      // ignore if option is unavailable in current session
    }
  }
  return configOptions;
}

export interface TurnCoordinatorOptions {
  customHome?: string;
  runtimePool: BotRuntimePool;
  sessionStore: SessionStore;
  channelManager: ChannelManager;
  scheduler?: SchedulerService;
  dispatcher?: BusyTurnDispatcher;
  interactionTimeoutMs?: number;
  onTurnCompleted?: (payload: TurnCompletedHookPayload) => void;
  onEvolveRequested?: (botId: string, target: DeliveryTarget) => Promise<string>;
  onMemoryCompactRequested?: (
    botId: string,
    opts?: { dryRun?: boolean; force?: boolean },
  ) => Promise<{ result: MemoryCompactionResult; markdown: string }>;
  onEvolutionCardAction?: (
    adapter: ChannelAdapter,
    action: CardActionEvent,
  ) => Promise<Record<string, unknown> | void>;
}

export class TurnCoordinator {
  private static readonly DEFAULT_INTERACTION_TIMEOUT_MS = 10 * 60_000;
  private static readonly MAX_LOADED_SESSIONS_PER_CLIENT = 500;

  readonly dispatcher: BusyTurnDispatcher;
  readonly commandRouter: CommandRouter;
  private readonly interactionTimeoutMs: number;
  private readonly pendingInteractions = new Map<string, PendingInteraction>();
  private readonly loadedSessions = new WeakMap<AcpClient, Set<string>>();
  private readonly sessionInitInFlight = new Map<
    string,
    Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>
  >();
  private readonly activeSessionTargets = new Map<
    string,
    {
      botId: string;
      requesterId: string;
      adapter: ChannelAdapter;
      target: DeliveryTarget;
      stream: ChannelStreamHandle;
      toolCallCount: number;
    }
  >();

  constructor(private readonly options: TurnCoordinatorOptions) {
    this.interactionTimeoutMs = Math.max(
      1000,
      options.interactionTimeoutMs ?? TurnCoordinator.DEFAULT_INTERACTION_TIMEOUT_MS,
    );
    this.dispatcher = options.dispatcher ?? new BusyTurnDispatcher();
    this.commandRouter = new CommandRouter({
      customHome: options.customHome,
      runtimePool: options.runtimePool,
      sessionStore: options.sessionStore,
      dispatcher: this.dispatcher,
      scheduler: options.scheduler,
      onCompactRequested: (botId, target) => this.compactSession(botId, target),
      onEvolveRequested: options.onEvolveRequested,
      onMemoryCompactRequested: options.onMemoryCompactRequested,
    });
  }

  async handleInboundMessage(adapter: ChannelAdapter, message: InboundMessage): Promise<void> {
    const bot = new BotRegistry(this.options.customHome).getBot(adapter.botId);
    const binding = bot.channels.find((c) => c.id === adapter.channelId);
    if (!binding) return;

    const access = evaluateChannelAccess(binding, message);
    if (!access.allowed) {
      return;
    }

    const ensureSession = (
      botId: string,
      target: DeliveryTarget,
      opts?: { forceNew?: boolean; title?: string },
    ) => this.ensureAcpSession(botId, target, opts);

    // Immediate control / read-only slash commands bypass the busy queue
    if (isBypassCommand(message.text)) {
      await this.commandRouter.handleTextCommand(adapter, message, ensureSession);
      return;
    }

    // Also allow /new, /compact, /evolve via command router when idle or emit busy warning inside handler
    if (message.text.trim().startsWith('/')) {
      const handled = await this.commandRouter.handleTextCommand(adapter, message, ensureSession);
      if (handled) return;
    }

    const dispatched = this.dispatcher.dispatch(
      message,
      async (msg, steerNotes) => {
        await this.executeTurn(adapter, msg, steerNotes);
      },
      async (pos) => {
        await adapter.sendText(
          message.target,
          `⏳ 当前有任务正在执行，你的消息已加入队列（第 ${pos} 位）。如需打断请发送 \`/stop\`，补充指令请发送 \`/steer <内容>\`。`,
        );
      },
    );
    if (dispatched.dropped) {
      await adapter
        .sendText(
          message.target,
          '⚠️ 当前聊天排队消息已达上限，请等待当前任务完成或发送 `/stop` 后再试。',
        )
        .catch(() => undefined);
      return;
    }
    void dispatched.done.catch((err) => {
      console.error(
        `[agy-bot] Unhandled turn dispatch error (${adapter.botId}/${message.target.chatKey}):`,
        err,
      );
    });
  }

  async handleCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
  ): Promise<Record<string, unknown> | void> {
    if (!action.operatorId || !action.operatorId.trim()) {
      return { toast: { type: 'error', content: '无法识别操作者身份，已拒绝操作' } };
    }

    // Fail-closed: require a valid channel binding before executing any card action
    let binding: ChannelBinding | undefined;
    try {
      const bot = new BotRegistry(this.options.customHome).getBot(adapter.botId);
      binding = bot.channels.find((c) => c.id === adapter.channelId);
    } catch {
      binding = undefined;
    }
    if (!binding) {
      return { toast: { type: 'error', content: '渠道未启用或配置已变更' } };
    }

    const kind = String(action.value.kind ?? '');
    const requestId =
      kind === 'approval' || kind === 'question' ? String(action.value.requestId ?? '') : '';
    const pendingForAuth = requestId ? this.pendingInteractions.get(requestId) : undefined;

    if (pendingForAuth) {
      const messageMismatch =
        Boolean(pendingForAuth.cardRef.messageId) &&
        pendingForAuth.cardRef.messageId !== action.messageId;
      if (
        pendingForAuth.botId !== adapter.botId ||
        pendingForAuth.target.channelId !== action.channelId ||
        pendingForAuth.target.chatId !== action.chatId ||
        messageMismatch
      ) {
        return { toast: { type: 'error', content: '交互卡片归属不匹配，已拒绝操作' } };
      }
      const isRequester =
        !pendingForAuth.requesterId || action.operatorId === pendingForAuth.requesterId;
      if (!isRequester) {
        const isExplicitAdmin =
          (binding.type === 'weixin' &&
            Boolean(binding.ownerUserId) &&
            action.operatorId === binding.ownerUserId) ||
          binding.access.allowedUsers.includes(action.operatorId);
        if (!isExplicitAdmin) {
          return { toast: { type: 'error', content: '仅原发起人或管理员可操作此确认卡片' } };
        }
      }
    }

    const resolved = pendingForAuth
      ? { target: pendingForAuth.target, chatTypeKnown: true }
      : this.resolveCardActionTarget(adapter, action, binding);
    const actionTarget = resolved.target;

    const access = evaluateInboundPreflightAccess(binding, {
      chatType: actionTarget.chatType,
      chatId: actionTarget.chatId,
      senderId: action.operatorId,
      mentionsBot: true,
    });
    if (!access.allowed) {
      return { toast: { type: 'error', content: '无权限操作此 Bot' } };
    }

    // Prevent group-to-p2p downgrade bypass when Feishu chatType cannot be established from known sessions
    if (
      !resolved.chatTypeKnown &&
      binding.type === 'feishu' &&
      binding.access.dmPolicy === 'open' &&
      binding.access.groupPolicy !== 'mention' &&
      !binding.access.allowedUsers.includes(action.operatorId)
    ) {
      if (
        binding.access.groupPolicy === 'disabled' ||
        (binding.access.groupPolicy === 'allowlist' &&
          !binding.access.allowedGroups.includes(action.chatId))
      ) {
        return { toast: { type: 'error', content: '无权限操作此 Bot' } };
      }
    }

    // Fail-closed for privileged card actions when chatType cannot be established from known sessions
    const menuAction = kind === 'menu' ? String(action.value.action ?? '') : '';
    const isPrivilegedCardKind =
      kind === 'evolution' ||
      kind === 'cron' ||
      kind === 'quota' ||
      (kind === 'menu' &&
        (menuAction === 'menu_set_approval' ||
          menuAction === 'menu_compact' ||
          menuAction === 'menu_evolve'));
    if (
      !resolved.chatTypeKnown &&
      isPrivilegedCardKind &&
      !binding.access.allowedUsers.includes(action.operatorId)
    ) {
      return { toast: { type: 'error', content: '无法确认会话类型，管理操作请先在私聊触发会话' } };
    }

    if (kind === 'stream_stop') {
      const rawChatKey =
        typeof action.value.chatKey === 'string' ? action.value.chatKey.trim() : '';
      const parsedKey = rawChatKey ? parseChatKeySegments(rawChatKey, adapter.channelId) : null;
      const validScopedKey =
        parsedKey && parsedKey.chatId === action.chatId ? rawChatKey : actionTarget.chatKey;
      const active = this.dispatcher.cancelActiveTurn(validScopedKey);
      if (!active) {
        return { toast: { type: 'info', content: '当前没有正在运行的任务' } };
      }
      const client = this.options.runtimePool.getRunningClient(adapter.botId);
      if (client && active.sessionId) {
        void client.cancel(active.sessionId).catch(() => undefined);
      }
      return { toast: { type: 'info', content: '🛑 已发送停止信号' } };
    }

    if (kind === 'evolution') {
      if (action.value.botId !== undefined && String(action.value.botId) !== adapter.botId) {
        return { toast: { type: 'error', content: '提案归属 Bot 不匹配，已拒绝' } };
      }
      const adminCheck = evaluateAdminAccess(binding, {
        chatType: actionTarget.chatType,
        senderId: action.operatorId,
      });
      if (!adminCheck.allowed) {
        return { toast: { type: 'error', content: adminCheck.reason ?? '无权限操作自进化提案' } };
      }
      if (this.options.onEvolutionCardAction) {
        return await this.options.onEvolutionCardAction(adapter, action);
      }
      return;
    }

    if (kind === 'approval' || kind === 'question') {
      const pending = this.pendingInteractions.get(requestId);
      if (!pending) {
        return { toast: { type: 'info', content: '该交互已过期或已处理' } };
      }

      if (pending.kind === 'approval') {
        const optionId = String(action.value.optionId ?? '');
        const approvalPrompt = pending.prompt as ApprovalPrompt;
        if (optionId && !approvalPrompt.options.some((opt) => opt.optionId === optionId)) {
          return { toast: { type: 'error', content: '无效的审批选项' } };
        }
        this.pendingInteractions.delete(requestId);
        pending.cleanup();

        const matchedOpt = approvalPrompt.options.find((opt) => opt.optionId === optionId);
        const label = String(action.value.label ?? matchedOpt?.name ?? optionId);
        const decision: ApprovalDecision = optionId
          ? { outcome: 'selected', optionId, label }
          : { outcome: 'cancelled', label: '已取消' };
        let cardPatch: Record<string, unknown> | void;
        try {
          cardPatch = await adapter.updateApprovalCard(pending.cardRef, approvalPrompt, decision, {
            inCallback: true,
          });
        } finally {
          pending.resolve({
            outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
          });
        }
        return { toast: { type: 'success', content: `已选择: ${label}` }, ...(cardPatch ?? {}) };
      }

      if (pending.kind === 'question') {
        this.pendingInteractions.delete(requestId);
        pending.cleanup();

        const selectedOptionId =
          action.selectedOption ??
          (action.value.optionId ? String(action.value.optionId) : undefined);
        const answer: QuestionAnswer = selectedOptionId
          ? { action: 'accept', selectedOptionId, text: selectedOptionId }
          : { action: 'cancel' };
        let cardPatch: Record<string, unknown> | void;
        try {
          cardPatch = await adapter.updateQuestionCard(
            pending.cardRef,
            pending.prompt as QuestionPrompt,
            answer,
            { inCallback: true },
          );
        } finally {
          pending.resolve(
            answer.action === 'accept'
              ? { action: 'accept', content: { selection: answer.selectedOptionId } }
              : { action: 'cancel' },
          );
        }
        return { toast: { type: 'success', content: '已提交回答' }, ...(cardPatch ?? {}) };
      }
    }

    if (kind === 'menu' || kind === 'usage' || kind === 'cron' || kind === 'quota') {
      let feedback: string | null = null;
      if (kind === 'menu') {
        feedback = await this.commandRouter.handleMenuCardAction(
          adapter,
          action,
          actionTarget,
          (botId, tgt, opts) => this.ensureAcpSession(botId, tgt, opts),
        );
      } else if (kind === 'usage') {
        feedback = this.commandRouter.handleUsageCardAction(adapter, action, actionTarget);
      } else if (kind === 'cron') {
        feedback = await this.commandRouter.handleCronCardAction(adapter, action, actionTarget);
      } else if (kind === 'quota') {
        feedback = await this.commandRouter.handleQuotaCardAction(adapter, action, actionTarget);
      }
      if (feedback) {
        return { toast: { type: 'info', content: feedback } };
      }
    }
  }

  private resolveCardActionTarget(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    binding?: ChannelBinding,
  ): { target: DeliveryTarget; chatTypeKnown: boolean } {
    // 1. Active in-memory turns always have authoritative chatType and chatKey
    for (const ctx of this.activeSessionTargets.values()) {
      if (
        ctx.botId === adapter.botId &&
        ctx.target.channelId === action.channelId &&
        ctx.target.chatId === action.chatId
      ) {
        return { target: { ...ctx.target }, chatTypeKnown: true };
      }
    }

    // 2. Exact segmented lookup in SessionStore (avoids 50-row cap and substring collision)
    const matched = this.options.sessionStore.findSessionByChatId(
      adapter.botId,
      action.channelId,
      action.chatId,
    );
    if (matched) {
      const parsed = parseChatKeySegments(matched.chatKey, action.channelId);
      const chatType = parsed?.chatType ?? 'p2p';
      return {
        target: {
          channelId: action.channelId,
          channelType: adapter.type,
          chatId: action.chatId,
          chatType,
          chatKey: matched.chatKey,
        },
        chatTypeKnown: true,
      };
    }

    // 3. Channel-specific inference when no historical session exists
    if (binding?.type === 'weixin' || adapter.type === 'weixin') {
      return {
        target: {
          channelId: action.channelId,
          channelType: adapter.type,
          chatId: action.chatId,
          chatType: 'p2p',
          chatKey: `${action.channelId}:p2p:${action.chatId}`,
        },
        chatTypeKnown: true,
      };
    }

    if (binding?.type === 'telegram' || adapter.type === 'telegram') {
      const inferredChatType: 'p2p' | 'group' = action.chatId.startsWith('-') ? 'group' : 'p2p';
      return {
        target: {
          channelId: action.channelId,
          channelType: adapter.type,
          chatId: action.chatId,
          chatType: inferredChatType,
          chatKey: `${action.channelId}:${inferredChatType}:${action.chatId}`,
        },
        chatTypeKnown: true,
      };
    }

    // For Feishu or unknown adapters without an existing session, never trust payload to downgrade group -> p2p,
    // only honor explicit group hint if present.
    const rawChatKey = typeof action.value.chatKey === 'string' ? action.value.chatKey.trim() : '';
    const parsedHint = rawChatKey ? parseChatKeySegments(rawChatKey, action.channelId) : null;
    if (parsedHint && parsedHint.chatId === action.chatId && parsedHint.chatType === 'group') {
      return {
        target: {
          channelId: action.channelId,
          channelType: adapter.type,
          chatId: action.chatId,
          chatType: 'group',
          chatKey: rawChatKey,
        },
        chatTypeKnown: false,
      };
    }

    return {
      target: {
        channelId: action.channelId,
        channelType: adapter.type,
        chatId: action.chatId,
        chatType: 'p2p',
        chatKey: `${action.channelId}:p2p:${action.chatId}`,
      },
      chatTypeKnown: false,
    };
  }

  private async ensureAcpSession(
    botId: string,
    target: DeliveryTarget,
    opts?: { forceNew?: boolean; title?: string; extraPromptSection?: string },
  ): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }> {
    const flightKey = `${botId}:${target.chatKey}`;
    const existingFlight = this.sessionInitInFlight.get(flightKey);
    if (existingFlight) {
      if (!opts?.forceNew) {
        return await existingFlight;
      }
      await existingFlight.catch(() => undefined);
    }

    const task = this.ensureAcpSessionInternal(botId, target, opts);
    this.sessionInitInFlight.set(flightKey, task);
    try {
      return await task;
    } finally {
      if (this.sessionInitInFlight.get(flightKey) === task) {
        this.sessionInitInFlight.delete(flightKey);
      }
    }
  }

  private async ensureAcpSessionInternal(
    botId: string,
    target: DeliveryTarget,
    opts?: { forceNew?: boolean; title?: string; extraPromptSection?: string },
  ): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }> {
    const client = await this.options.runtimePool.getClient(botId);
    this.wireClientInteractionHandlers(botId, client);

    const bot = new BotRegistry(this.options.customHome).getBot(botId);
    const mcpServers = this.options.runtimePool.buildMcpServers(botId, target.chatKey);
    const existing = opts?.forceNew
      ? null
      : this.options.sessionStore.getSession(botId, target.chatKey);

    if (existing) {
      const activeSet = this.loadedSessions.get(client);
      if (activeSet?.has(existing.agySessionId)) {
        return {
          sessionId: existing.agySessionId,
          configOptions: this.commandRouter.getCachedConfigOptions(target.chatKey),
        };
      }
      try {
        const cwd = this.getBotWorkspace(botId);
        const loaded = await client
          .loadSession(existing.agySessionId, cwd, mcpServers)
          .catch(async (loadErr) => {
            if (isFatalSessionLoadError(loadErr)) throw loadErr;
            return await client.resumeSession(existing.agySessionId, cwd, mcpServers);
          });
        this.markSessionLoaded(client, existing.agySessionId);
        const configOptions = await applySessionRuntimeConfig(
          client,
          existing.agySessionId,
          loaded.configOptions ?? [],
          {
            model: existing.model ?? bot.runtime.defaultModel,
            effort: existing.effort ?? bot.runtime.defaultEffort,
            mode: existing.mode ?? bot.runtime.defaultMode,
          },
        );
        this.options.sessionStore.saveSession(botId, {
          chatKey: target.chatKey,
          channelId: target.channelId,
          agySessionId: existing.agySessionId,
          title: existing.title,
          model: readLiveConfigValue(configOptions, 'model') ?? existing.model ?? null,
          effort: readLiveConfigValue(configOptions, 'thought_level') ?? existing.effort ?? null,
          mode: readLiveConfigValue(configOptions, 'mode') ?? existing.mode ?? null,
        });
        this.commandRouter.cacheConfigOptions(target.chatKey, configOptions);
        return { sessionId: existing.agySessionId, configOptions };
      } catch (err) {
        this.loadedSessions.get(client)?.delete(existing.agySessionId);
        if (isFatalSessionLoadError(err)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[agy-bot] Failed to load/resume ACP session "${existing.agySessionId}" for ${botId}/${target.chatKey}; creating fresh session: ${msg}`,
        );
      }
    }

    const channelBinding = bot.channels.find((c) => c.id === target.channelId);
    const shouldInjectWeixinHint =
      target.channelType === 'weixin' &&
      (channelBinding?.type !== 'weixin' || channelBinding.ux.promptHint !== false);
    const weixinRenderMode =
      channelBinding?.type === 'weixin' ? channelBinding.ux.renderMode : 'native';
    const extraPromptParts = [
      shouldInjectWeixinHint ? buildWeixinMobileFormattingHint(weixinRenderMode) : '',
      opts?.extraPromptSection?.trim() ?? '',
    ].filter(Boolean);

    const systemPromptAppend = composeSystemPromptAppend(botId, {
      customHome: this.options.customHome,
      extraSection: extraPromptParts.length > 0 ? extraPromptParts.join('\n\n---\n\n') : undefined,
    });

    const created = await client.newSession({
      cwd: this.getBotWorkspace(botId),
      mcpServers,
      _meta: {
        antigravity: {
          systemPrompt: {
            append: systemPromptAppend,
          },
        },
      },
    });

    const configOptions = await applySessionRuntimeConfig(
      client,
      created.sessionId,
      created.configOptions ?? [],
      {
        model: bot.runtime.defaultModel,
        effort: bot.runtime.defaultEffort,
        mode: bot.runtime.defaultMode,
      },
    );

    this.markSessionLoaded(client, created.sessionId);
    this.options.sessionStore.saveSession(botId, {
      chatKey: target.chatKey,
      channelId: target.channelId,
      agySessionId: created.sessionId,
      title: opts?.title ?? existing?.title ?? '',
      model:
        readLiveConfigValue(configOptions, 'model') ??
        created.models?.currentModelId ??
        null,
      effort: readLiveConfigValue(configOptions, 'thought_level') ?? null,
      mode:
        readLiveConfigValue(configOptions, 'mode') ??
        created.modes?.currentModeId ??
        null,
    });
    this.commandRouter.cacheConfigOptions(target.chatKey, configOptions);
    return { sessionId: created.sessionId, configOptions };
  }

  private markSessionLoaded(client: AcpClient, sessionId: string): void {
    let set = this.loadedSessions.get(client);
    if (!set) {
      set = new Set<string>();
      this.loadedSessions.set(client, set);
      client.once('exit', () => {
        this.loadedSessions.delete(client);
      });
    }
    if (set.has(sessionId)) {
      set.delete(sessionId);
    }
    set.add(sessionId);
    while (set.size > TurnCoordinator.MAX_LOADED_SESSIONS_PER_CLIENT) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private getBotWorkspace(botId: string): string {
    return getBotPaths(botId, this.options.customHome).workspaceDir;
  }

  private wireClientInteractionHandlers(botId: string, client: AcpClient): void {
    if (client.listenerCount('__wired') > 0) return;
    client.on('__wired', () => {});

    client.setPermissionHandler(async (params: AcpRequestPermissionParams) => {
      const ctx = this.activeSessionTargets.get(params.sessionId);
      if (!ctx) {
        const rejectOpt = params.options.find((o) => o.kind.startsWith('reject'));
        return rejectOpt
          ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
          : { outcome: { outcome: 'cancelled' } };
      }

      const bot = new BotRegistry(this.options.customHome).getBot(botId);
      const sess = this.options.sessionStore.getSession(botId, ctx.target.chatKey);
      const effectiveMode = sess?.mode ?? bot.runtime.defaultMode;
      const evaluation = evaluateApprovalPolicy(
        bot.runtime.approvalPolicy,
        params,
        effectiveMode,
      );
      if (evaluation.autoApprove && evaluation.chosenOptionId) {
        return { outcome: { outcome: 'selected', optionId: evaluation.chosenOptionId } };
      }

      const requestId = `perm_${randomUUID().slice(0, 8)}`;
      const prompt: ApprovalPrompt = {
        requestId,
        botId,
        toolTitle: params.toolCall?.title ?? '工具执行审批',
        toolKind: params.toolCall?.kind,
        inputSummary: params.toolCall?.rawInput
          ? JSON.stringify(params.toolCall.rawInput, null, 2).slice(0, 800)
          : '',
        options: params.options,
      };

      const activeHandle = this.dispatcher.getActiveTurn(ctx.target.chatKey);
      if (activeHandle?.abortController.signal.aborted) {
        return { outcome: { outcome: 'cancelled' } };
      }

      // Rotate stream card so interaction card appears cleanly below progress, and new answer card appears below it
      await ctx.stream.rotate();
      let cardRef: InteractiveCardRef;
      try {
        cardRef = await ctx.adapter.sendApprovalCard(ctx.target, prompt);
      } finally {
        ctx.stream.interactionPresented();
      }

      return await new Promise((resolve) => {
        const signal = activeHandle?.abortController.signal;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const settleCancelled = (label: string) => {
          const existingPending = this.pendingInteractions.get(requestId);
          if (!existingPending) return;
          this.pendingInteractions.delete(requestId);
          existingPending.cleanup();
          resolve({ outcome: { outcome: 'cancelled' } });
          const decision: ApprovalDecision = { outcome: 'cancelled', label };
          void ctx.adapter
            .updateApprovalCard(cardRef, prompt, decision)
            .catch(() => undefined);
        };

        const onAbort = () => settleCancelled('任务已中止，审批已取消');
        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          signal?.removeEventListener('abort', onAbort);
        };

        this.pendingInteractions.set(requestId, {
          kind: 'approval',
          botId,
          sessionId: params.sessionId,
          requesterId: ctx.requesterId,
          target: ctx.target,
          cardRef,
          prompt,
          resolve: resolve as (v: unknown) => void,
          cleanup,
        });

        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });

        timer = setTimeout(() => {
          settleCancelled('审批已超时，已自动取消');
        }, this.interactionTimeoutMs);
        timer.unref?.();
      });
    });

    client.setQuestionHandler(async (_method: string, params: AcpQuestionParams) => {
      const ctx = this.activeSessionTargets.get(params.sessionId);
      if (!ctx) return { action: 'cancel' };

      const activeHandle = this.dispatcher.getActiveTurn(ctx.target.chatKey);
      if (activeHandle?.abortController.signal.aborted) {
        return { action: 'cancel' };
      }

      const requestId = `q_${randomUUID().slice(0, 8)}`;
      const prompt: QuestionPrompt = {
        requestId,
        botId,
        title: params.title ?? '需要你的确认',
        prompt: params.message ?? params.prompt ?? '请选择或回复你的确认信息：',
        options: (params.options ?? []).map((o, idx) => ({
          id: o.id ?? o.value ?? String(idx),
          label: o.label ?? o.value ?? `选项 ${idx + 1}`,
          description: o.description,
        })),
      };

      await ctx.stream.rotate();
      let cardRef: InteractiveCardRef;
      try {
        cardRef = await ctx.adapter.sendQuestionCard(ctx.target, prompt);
      } finally {
        ctx.stream.interactionPresented();
      }

      return await new Promise((resolve) => {
        const signal = activeHandle?.abortController.signal;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const settleCancelled = () => {
          const existingPending = this.pendingInteractions.get(requestId);
          if (!existingPending) return;
          this.pendingInteractions.delete(requestId);
          existingPending.cleanup();
          const cancelledAnswer: QuestionAnswer = { action: 'cancel' };
          resolve({ action: 'cancel' });
          void ctx.adapter
            .updateQuestionCard(cardRef, prompt, cancelledAnswer)
            .catch(() => undefined);
        };

        const onAbort = () => settleCancelled();
        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          signal?.removeEventListener('abort', onAbort);
        };

        this.pendingInteractions.set(requestId, {
          kind: 'question',
          botId,
          sessionId: params.sessionId,
          requesterId: ctx.requesterId,
          target: ctx.target,
          cardRef,
          prompt,
          resolve: resolve as (v: unknown) => void,
          cleanup,
        });

        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });

        timer = setTimeout(() => {
          settleCancelled();
        }, this.interactionTimeoutMs);
        timer.unref?.();
      });
    });
  }

  private async executeTurn(
    adapter: ChannelAdapter,
    message: InboundMessage,
    steerNotes: string[],
  ): Promise<void> {
    const turnStartedAt = Date.now();
    const botId = adapter.botId;
    const target = message.target;
    const activeHandle = this.dispatcher.getActiveTurn(target.chatKey);
    const isAborted = () => Boolean(activeHandle?.abortController.signal.aborted);

    if (adapter.addReaction && message.messageId) {
      void adapter.addReaction(message.messageId, 'THINKING').catch(() => undefined);
    }

    let client: AcpClient | null = null;
    let sessionId: string | null = null;
    let stream: ChannelStreamHandle | null = null;
    let streamFinished = false;
    let onUpdate: ((evt: AcpStreamEvent) => void) | null = null;

    try {
      const ensured = await this.ensureAcpSession(botId, target);
      sessionId = ensured.sessionId;
      client = await this.options.runtimePool.getClient(botId);

      if (activeHandle) {
        activeHandle.botId = botId;
        activeHandle.sessionId = sessionId;
      }

      if (isAborted()) {
        return;
      }

      stream = await adapter.openStream(target, {
        initialText: '已连接 Antigravity，正在思考…',
        signal: activeHandle?.abortController.signal,
      });
      const activeStream = stream;
      const activeSessionId = sessionId;

      const sessionCtx = {
        botId,
        requesterId: message.senderId,
        adapter,
        target,
        stream: activeStream,
        toolCallCount: 0,
      };
      this.activeSessionTargets.set(activeSessionId, sessionCtx);

      let fullText = '';
      const toolSummaries: string[] = [];
      const recordedSkillsThisTurn = new Set<string>();
      const botStore = this.options.sessionStore.getStore(botId);
      const toolStates = new Map<
        string,
        { title: string; kind?: string; argsText: string; outputText: string; ended: boolean }
      >();

      onUpdate = (evt: AcpStreamEvent) => {
        if (evt.sessionId !== activeSessionId) return;
        if (evt.type === 'text_delta') {
          fullText += evt.text;
          void activeStream.setContent(fullText).catch(() => undefined);
        } else if (evt.type === 'thought_delta') {
          void activeStream
            .pushProgress?.({ kind: 'thought', title: '思考中', detail: evt.text })
            .catch(() => undefined);
        } else if (evt.type === 'tool_call') {
          sessionCtx.toolCallCount += 1;
          for (const skillName of detectSkillNamesFromToolEvent(
            evt.rawInput,
            evt.locations,
            evt.title,
          )) {
            if (!recordedSkillsThisTurn.has(skillName)) {
              recordedSkillsThisTurn.add(skillName);
              try {
                botStore.recordSkillUsage(skillName, activeSessionId);
              } catch {
                // ignore telemetry write failure
              }
            }
          }
          const toolCallId = evt.toolCallId.trim() || `tool_${sessionCtx.toolCallCount}`;
          const argsText = formatToolInput(evt.rawInput, evt.locations);
          const outputText = extractToolResultText(evt.content, evt.rawOutput);
          const isTerminal = evt.status === 'completed' || evt.status === 'failed';

          toolStates.set(toolCallId, {
            title: evt.title,
            kind: evt.kind,
            argsText,
            outputText,
            ended: isTerminal,
          });
          toolSummaries.push(`${evt.title} (${evt.status})`);
          void activeStream
            .pushProgress?.({
              kind: 'tool_start',
              toolCallId,
              title: evt.title,
              toolKind: evt.kind,
              detail: argsText || undefined,
            })
            .catch(() => undefined);
          if (isTerminal) {
            void activeStream
              .pushProgress?.({
                kind: 'tool_end',
                toolCallId,
                title: evt.title,
                toolKind: evt.kind,
                isError: evt.status === 'failed',
                detail:
                  outputText ||
                  (argsText
                    ? `参数:\n${argsText}\n\n状态: ${evt.status}`
                    : evt.status === 'failed'
                      ? '执行失败'
                      : '执行完成（无返回输出）'),
              })
              .catch(() => undefined);
          }
          if (!fullText) {
            void activeStream
              .setContent(`🔧 正在调用工具：\`${evt.title}\`…`, { transient: true })
              .catch(() => undefined);
          }
        } else if (evt.type === 'tool_call_update') {
          const toolCallId =
            evt.toolCallId.trim() ||
            Array.from(toolStates.keys()).at(-1) ||
            `tool_${Math.max(1, sessionCtx.toolCallCount)}`;
          const nextArgs = formatToolInput(evt.rawInput, evt.locations);
          const nextOutput = extractToolResultText(evt.content, evt.rawOutput);
          let state = toolStates.get(toolCallId);

          if (!state) {
            sessionCtx.toolCallCount += 1;
            state = {
              title: evt.title ?? 'tool',
              kind: evt.kind,
              argsText: nextArgs,
              outputText: nextOutput,
              ended: false,
            };
            toolStates.set(toolCallId, state);
            void activeStream
              .pushProgress?.({
                kind: 'tool_start',
                toolCallId,
                title: state.title,
                toolKind: state.kind,
                detail: state.argsText || undefined,
              })
              .catch(() => undefined);
          } else {
            if (evt.title && evt.title !== 'tool') state.title = evt.title;
            if (evt.kind) state.kind = evt.kind;
            if (nextArgs) state.argsText = nextArgs;
            if (nextOutput) state.outputText = nextOutput;
          }

          if ((evt.status === 'completed' || evt.status === 'failed') && !state.ended) {
            state.ended = true;
            const detail =
              state.outputText ||
              (state.argsText
                ? `参数:\n${state.argsText}\n\n状态: ${evt.status}`
                : evt.status === 'failed'
                  ? '执行失败'
                  : '执行完成（无返回输出）');
            void activeStream
              .pushProgress?.({
                kind: 'tool_end',
                toolCallId,
                title: state.title,
                toolKind: state.kind,
                isError: evt.status === 'failed',
                detail,
              })
              .catch(() => undefined);
          }
        } else if (evt.type === 'config_options_update') {
          this.commandRouter.cacheConfigOptions(target.chatKey, evt.configOptions);
          try {
            const currentSession = this.options.sessionStore.getSession(botId, target.chatKey);
            if (currentSession) {
              this.options.sessionStore.saveSession(botId, {
                chatKey: target.chatKey,
                channelId: target.channelId,
                agySessionId: currentSession.agySessionId,
                model: readLiveConfigValue(evt.configOptions, 'model') ?? currentSession.model,
                effort:
                  readLiveConfigValue(evt.configOptions, 'thought_level') ?? currentSession.effort,
                mode: readLiveConfigValue(evt.configOptions, 'mode') ?? currentSession.mode,
              });
            }
          } catch {
            // ignore config snapshot update failure during shutdown
          }
        }
      };

      client.on('session_update', onUpdate);

      ensureIsolatedDirPermissions(getBotPaths(botId, this.options.customHome).geminiIsolatedDir);
      const broadcastCtx = message.quote?.messageId
        ? botStore.getBroadcastMessage(message.quote.messageId)
        : null;
      const botCfg = new BotRegistry(this.options.customHome).getBot(botId);
      let recalledContext = '';
      if (botCfg.hindsight.enabled && botCfg.hindsight.autoRecall) {
        const recalled = await recallHindsight(botCfg.hindsight, message.text).catch(() => []);
        recalledContext = formatHindsightRecallBlock(recalled, botCfg.hindsight.recallMaxChars);
      }
      if (isAborted()) {
        try {
          await activeStream.abort('已由用户中止');
        } catch {
          // ignore
        }
        streamFinished = true;
        return;
      }

      const contentBlocks = buildInboundPromptBlocks(message, broadcastCtx, recalledContext);
      const promptResult = await client.prompt(activeSessionId, contentBlocks);
      let cancelled = isAborted() || promptResult?.stopReason === 'cancelled';

      // If user sent /steer notes during execution, run follow-up prompt in same turn loop
      while (!cancelled && steerNotes.length > 0) {
        if (isAborted()) {
          cancelled = true;
          break;
        }
        const extra = steerNotes.splice(0).join('\n');
        fullText += '\n\n---\n\n';
        const steerResult = await client.prompt(activeSessionId, [
          { type: 'text', text: `[用户补充引导指令]\n${extra}` },
        ]);
        if (isAborted() || steerResult?.stopReason === 'cancelled') {
          cancelled = true;
          break;
        }
      }

      if (cancelled) {
        steerNotes.length = 0;
        try {
          await activeStream.abort('已由用户中止');
        } catch {
          // ignore
        }
        streamFinished = true;
        return;
      }

      const finalResponse = fullText.trim() || '（本轮执行完成，无文本输出）';
      const liveOpts = this.commandRouter.getCachedConfigOptions(target.chatKey);
      const sessInfo = this.options.sessionStore.getSession(botId, target.chatKey);
      const activeModel =
        readLiveConfigValue(liveOpts, 'model') ??
        sessInfo?.model ??
        new BotRegistry(this.options.customHome).getBot(botId).runtime.defaultModel;
      await activeStream.finish(finalResponse, {
        durationMs: Date.now() - turnStartedAt,
        toolCallCount: sessionCtx.toolCallCount,
        model: activeModel,
      });
      streamFinished = true;

      // Post-finish persistence, artifact delivery, and hooks are isolated so failures never abort an already-finished stream
      try {
        const store = this.options.sessionStore.getStore(botId);
        store.appendMessage({ sessionId: activeSessionId, role: 'user', content: message.text });
        store.appendMessage({
          sessionId: activeSessionId,
          role: 'assistant',
          content: finalResponse,
          toolSummaryJson: toolSummaries.length ? JSON.stringify(toolSummaries) : null,
        });

        const pendingArtifacts = store.claimPendingOutboundArtifacts(target.chatKey);
        for (const item of pendingArtifacts) {
          const detectedFormat = detectImageFormatFromFile(item.filePath);
          const artifactKind: 'image' | 'file' =
            detectedFormat && isFeishuUploadableImageMime(detectedFormat.mimeType)
              ? 'image'
              : 'file';
          const artifact: OutboundArtifact = {
            filePath: item.filePath,
            fileName: item.filePath.split('/').pop() ?? 'artifact',
            kind: artifactKind,
            caption: item.caption ?? undefined,
          };
          try {
            await adapter.sendArtifact(target, artifact);
          } catch (err) {
            await adapter
              .sendText(
                target,
                `⚠️ 文件发送失败（\`${artifact.fileName}\`）：${err instanceof Error ? err.message : String(err)}`,
              )
              .catch(() => undefined);
          }
        }

        this.options.onTurnCompleted?.({
          botId,
          sessionId: activeSessionId,
          chatKey: target.chatKey,
          toolCallCount: sessionCtx.toolCallCount,
          userText: message.text,
          assistantText: finalResponse,
        });
      } catch (postErr) {
        console.error(
          `[agy-bot] Post-turn persistence/hook error (${botId}/${target.chatKey}):`,
          postErr,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (client && sessionId) {
        void client.cancel(sessionId).catch(() => undefined);
      }
      if (isAborted()) {
        if (stream && !streamFinished) {
          try {
            await stream.abort('已由用户中止');
          } catch {
            // ignore
          }
        }
        return;
      }
      if (adapter.addReaction && message.messageId) {
        void adapter.addReaction(message.messageId, 'CrossMark').catch(() => undefined);
      }
      if (stream && !streamFinished) {
        try {
          await stream.abort(msg);
        } catch {
          // ignore stream abort failure
        }
      }
      try {
        await adapter.sendText(target, `❌ 执行出错：${msg}`);
      } catch {
        // ignore outbound error delivery failure
      }
    } finally {
      if (sessionId) {
        for (const [reqId, pending] of this.pendingInteractions) {
          if (pending.sessionId === sessionId) {
            this.pendingInteractions.delete(reqId);
            pending.cleanup();
            if (pending.kind === 'approval') {
              const cancelledDecision: ApprovalDecision = {
                outcome: 'cancelled',
                label: '任务已结束或超时',
              };
              pending.resolve({ outcome: { outcome: 'cancelled' } });
              void adapter
                .updateApprovalCard(
                  pending.cardRef,
                  pending.prompt as ApprovalPrompt,
                  cancelledDecision,
                )
                .catch(() => undefined);
            } else {
              const cancelledAnswer: QuestionAnswer = { action: 'cancel' };
              pending.resolve(cancelledAnswer);
              void adapter
                .updateQuestionCard(
                  pending.cardRef,
                  pending.prompt as QuestionPrompt,
                  cancelledAnswer,
                )
                .catch(() => undefined);
            }
          }
        }
      }
      try {
        ensureIsolatedDirPermissions(getBotPaths(botId, this.options.customHome).geminiIsolatedDir);
      } catch {
        // ignore permission sync error during shutdown
      }
      if (client && onUpdate) {
        client.off('session_update', onUpdate);
      }
      if (sessionId) {
        this.activeSessionTargets.delete(sessionId);
      }
      if (adapter.removeReaction && message.messageId) {
        void adapter.removeReaction(message.messageId, 'THINKING').catch(() => undefined);
      }
    }
  }

  private async compactSession(botId: string, target: DeliveryTarget): Promise<void> {
    const adapter = this.options.channelManager.get(target.channelId);
    if (this.dispatcher.isBusy(target.chatKey)) {
      await adapter
        ?.sendText(target, '⚠️ 当前任务运行中，请等待完成或先 /stop 后再压缩上下文。')
        .catch(() => undefined);
      return;
    }

    const syntheticMessage: InboundMessage = {
      eventId: `compact_${randomUUID().slice(0, 8)}`,
      messageId: '',
      channelId: target.channelId,
      channelType: target.channelType,
      chatId: target.chatId,
      chatType: target.chatType,
      senderId: 'system',
      text: '/compact',
      mentionsBot: true,
      attachments: [],
      receivedAt: Date.now(),
      target,
    };

    const dispatched = this.dispatcher.dispatch(syntheticMessage, async () => {
      await this.runCompactSession(botId, target);
    });
    if (dispatched.queued) {
      await adapter
        ?.sendText(target, '⚠️ 当前任务运行中，请等待完成或先 /stop 后再压缩上下文。')
        .catch(() => undefined);
      return;
    }
    await dispatched.done;
  }

  private async runCompactSession(botId: string, target: DeliveryTarget): Promise<void> {
    const adapter = this.options.channelManager.get(target.channelId);
    const existing = this.options.sessionStore.getSession(botId, target.chatKey);
    if (!existing) {
      await adapter?.sendText(target, '当前聊天尚未创建会话，无需压缩。');
      return;
    }

    const activeHandle = this.dispatcher.getActiveTurn(target.chatKey);
    if (activeHandle) {
      activeHandle.botId = botId;
      activeHandle.sessionId = existing.agySessionId;
    }

    try {
      const client = await this.options.runtimePool.getClient(botId);
      let summary = '';
      const capture = (evt: AcpStreamEvent) => {
        if (evt.sessionId === existing.agySessionId && evt.type === 'text_delta') {
          summary += evt.text;
        }
      };
      client.on('session_update', capture);
      let promptResult: { stopReason?: string } | undefined;
      try {
        if (activeHandle?.abortController.signal.aborted) return;
        promptResult = await client.prompt(existing.agySessionId, [
          {
            type: 'text',
            text: '请用简洁的结构化要点总结截至目前我们的核心目标、已完成事项、关键约束和待办，作为交接摘要（只输出摘要，不要执行工具）。',
          },
        ]);
      } finally {
        client.off('session_update', capture);
      }

      if (activeHandle?.abortController.signal.aborted || promptResult?.stopReason === 'cancelled') {
        await adapter?.sendText(target, '🛑 会话压缩已取消。').catch(() => undefined);
        return;
      }

      await this.ensureAcpSession(botId, target, {
        forceNew: true,
        title: existing.title ? `${existing.title} (压缩续接)` : '压缩续接会话',
        extraPromptSection: `# Compacted Context Handoff\n${summary.trim()}`,
      });

      await adapter?.sendStatusCard(
        target,
        '🗜️ 已完成会话压缩并开启新上下文',
        summary.trim() || '已完成交接。',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await adapter?.sendText(target, `❌ 会话压缩失败：${msg}`).catch(() => undefined);
    }
  }
}
