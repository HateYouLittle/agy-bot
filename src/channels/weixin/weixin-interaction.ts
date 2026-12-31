import type { AcpPermissionOption } from '../../runtime/acp-protocol.js';
import type {
  ApprovalPrompt,
  CardActionEvent,
  QuestionPrompt,
} from '../../semantic/types.js';
import { defangWeixinFalseLinks } from './weixin-render.js';

export interface WeixinPendingApproval {
  kind: 'approval';
  chatId: string;
  requestId: string;
  messageId: string;
  prompt: ApprovalPrompt;
  options: AcpPermissionOption[];
  createdAt: number;
}

export interface WeixinPendingQuestion {
  kind: 'question';
  chatId: string;
  requestId: string;
  messageId: string;
  prompt: QuestionPrompt;
  options: Array<{ id: string; label: string; description?: string }>;
  createdAt: number;
}

export type WeixinPendingInteraction = WeixinPendingApproval | WeixinPendingQuestion;

export interface WeixinInteractionReplyContext {
  channelId?: string;
  operatorId?: string;
  messageId?: string;
}

export interface WeixinInteractionReplyResult {
  action?: CardActionEvent;
  replyText?: string;
}

const APPROVAL_HINT =
  '当前有待处理的工具审批，请回复序号、同意/拒绝，或发送 /stop 中止当前任务。';
const POSITIVE_WORDS = new Set(['y', 'yes', 'ok', '同意', '批准', '允许', '确认']);
const NEGATIVE_WORDS = new Set(['n', 'no', '拒绝', '不同意', '取消', 'cancel']);

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function approvalOptionLabel(option: AcpPermissionOption): string {
  const extra = option as AcpPermissionOption & { label?: string };
  return extra.label ?? option.name ?? option.optionId;
}

export function formatWeixinApprovalText(req: ApprovalPrompt): string {
  const summary = defangWeixinFalseLinks(truncateText(req.inputSummary || '（无）', 300));
  const lines: string[] = [
    '⚠️ 需要工具执行审批',
    '',
    `• 操作：${defangWeixinFalseLinks(req.toolTitle)}`,
    `• 详情：${summary}`,
    '',
    '请回复序号或指令（/x 或 /stop 可中止）：',
  ];
  req.options.forEach((option, idx) => {
    lines.push(`${idx + 1}. ${approvalOptionLabel(option)}`);
  });
  lines.push('（也可直接回复：y/同意 或 n/拒绝）');
  return lines.join('\n');
}

export function formatWeixinQuestionText(req: QuestionPrompt): string {
  const lines: string[] = [
    `❓ ${defangWeixinFalseLinks(req.title)}`,
    '',
    defangWeixinFalseLinks(req.prompt),
    '',
    '请回复序号或文字（回复 0/取消 可跳过）：',
  ];
  if (req.options.length > 0) {
    req.options.forEach((option, idx) => {
      const desc = option.description ? ` — ${defangWeixinFalseLinks(option.description)}` : '';
      lines.push(`${idx + 1}. ${defangWeixinFalseLinks(option.label)}${desc}`);
    });
  }
  return lines.join('\n');
}

export const WEIXIN_INTERACTION_TTL_MS = 10 * 60_000;

export class WeixinInteractionManager {
  private readonly pendingByChat = new Map<string, WeixinPendingInteraction[]>();
  private readonly byRequestId = new Map<string, WeixinPendingInteraction>();

  constructor(
    private readonly ttlMs = WEIXIN_INTERACTION_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private pruneExpired(current = this.now()): void {
    if (this.byRequestId.size === 0) return;
    for (const [chatId, list] of this.pendingByChat) {
      let writeIdx = 0;
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        if (current - entry.createdAt > this.ttlMs) {
          this.byRequestId.delete(entry.requestId);
        } else {
          list[writeIdx] = entry;
          writeIdx += 1;
        }
      }
      if (writeIdx === 0) {
        this.pendingByChat.delete(chatId);
      } else if (writeIdx < list.length) {
        list.length = writeIdx;
      }
    }
  }

  registerApproval(
    chatId: string,
    prompt: ApprovalPrompt,
    messageId = '',
    now = this.now(),
  ): WeixinPendingApproval {
    const entry: WeixinPendingApproval = {
      kind: 'approval',
      chatId,
      requestId: prompt.requestId,
      messageId,
      prompt,
      options: prompt.options,
      createdAt: now,
    };
    this.add(entry, now);
    return entry;
  }

  registerQuestion(
    chatId: string,
    prompt: QuestionPrompt,
    messageId = '',
    now = this.now(),
  ): WeixinPendingQuestion {
    const entry: WeixinPendingQuestion = {
      kind: 'question',
      chatId,
      requestId: prompt.requestId,
      messageId,
      prompt,
      options: prompt.options,
      createdAt: now,
    };
    this.add(entry, now);
    return entry;
  }

  presentApproval(chatId: string, prompt: ApprovalPrompt, messageId = ''): WeixinPendingApproval {
    return this.registerApproval(chatId, prompt, messageId);
  }

  presentQuestion(chatId: string, prompt: QuestionPrompt, messageId = ''): WeixinPendingQuestion {
    return this.registerQuestion(chatId, prompt, messageId);
  }

  setMessageId(requestId: string, messageId: string): void {
    const entry = this.byRequestId.get(requestId);
    if (entry) entry.messageId = messageId;
  }

  private add(entry: WeixinPendingInteraction, current = this.now()): void {
    this.pruneExpired(current);
    if (this.byRequestId.has(entry.requestId)) {
      this.clear(entry.requestId);
    }
    const list = this.pendingByChat.get(entry.chatId) ?? [];
    list.push(entry);
    this.pendingByChat.set(entry.chatId, list);
    this.byRequestId.set(entry.requestId, entry);
  }

  private remove(entry: WeixinPendingInteraction): void {
    this.byRequestId.delete(entry.requestId);
    const list = this.pendingByChat.get(entry.chatId);
    if (!list) return;
    const idx = list.indexOf(entry);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) this.pendingByChat.delete(entry.chatId);
  }

  hasPending(chatId: string, current = this.now()): boolean {
    this.pruneExpired(current);
    return (this.pendingByChat.get(chatId)?.length ?? 0) > 0;
  }

  getPending(chatId: string, current = this.now()): WeixinPendingInteraction | undefined {
    this.pruneExpired(current);
    return this.pendingByChat.get(chatId)?.[0];
  }

  listPending(chatId: string, current = this.now()): WeixinPendingInteraction[] {
    this.pruneExpired(current);
    return [...(this.pendingByChat.get(chatId) ?? [])];
  }

  clear(requestId: string): boolean {
    const entry = this.byRequestId.get(requestId);
    if (!entry) return false;
    this.remove(entry);
    return true;
  }

  clearByRequestId(requestId: string): void {
    this.clear(requestId);
  }

  clearByChat(chatId: string): void {
    const list = this.pendingByChat.get(chatId);
    if (!list) return;
    for (const entry of list) this.byRequestId.delete(entry.requestId);
    this.pendingByChat.delete(chatId);
  }

  clearAll(): void {
    this.pendingByChat.clear();
    this.byRequestId.clear();
  }

  /**
   * Match a non-slash inbound reply against the oldest pending interaction in the chat.
   * Returns null when there is no pending interaction (or the text is a slash command).
   */
  tryHandleReply(
    chatId: string,
    rawText: string,
    context: WeixinInteractionReplyContext = {},
  ): WeixinInteractionReplyResult | null {
    const pending = this.getPending(chatId);
    if (!pending) return null;
    const text = rawText.trim();
    if (!text || text.startsWith('/')) return null;

    if (pending.kind === 'approval') {
      return this.handleApprovalReply(pending, text, context);
    }
    return this.handleQuestionReply(pending, text, context);
  }

  handleInboundReply(
    chatId: string,
    rawText: string,
    context: WeixinInteractionReplyContext = {},
  ): WeixinInteractionReplyResult | null {
    return this.tryHandleReply(chatId, rawText, context);
  }

  private buildEvent(
    pending: WeixinPendingInteraction,
    context: WeixinInteractionReplyContext,
    actionId: string,
    value: Record<string, unknown>,
    selectedOption?: string,
  ): CardActionEvent {
    return {
      actionId,
      channelId: context.channelId ?? '',
      chatId: pending.chatId,
      messageId: pending.messageId || context.messageId || '',
      operatorId: context.operatorId ?? pending.chatId,
      value,
      ...(selectedOption !== undefined ? { selectedOption } : {}),
    };
  }

  private handleApprovalReply(
    pending: WeixinPendingApproval,
    text: string,
    context: WeixinInteractionReplyContext,
  ): WeixinInteractionReplyResult {
    const options = pending.options;
    const lower = text.toLowerCase();
    let option: AcpPermissionOption | undefined;

    if (/^\d+$/.test(text)) {
      const idx = Number(text) - 1;
      if (idx >= 0 && idx < options.length) option = options[idx];
    } else if (POSITIVE_WORDS.has(lower)) {
      option =
        options.find((opt) => opt.kind === 'allow_once') ??
        options.find((opt) => opt.kind.startsWith('allow'));
    } else if (NEGATIVE_WORDS.has(lower)) {
      option = options.find((opt) => opt.kind.startsWith('reject'));
      if (!option) {
        this.remove(pending);
        return {
          action: this.buildEvent(
            pending,
            context,
            'approval_reply',
            {
              kind: 'approval',
              requestId: pending.requestId,
              optionId: '',
              label: '已取消',
            },
          ),
        };
      }
    }

    if (!option) {
      return {
        replyText:
          options.length > 0
            ? `当前有待处理的工具审批，请回复序号 1~${options.length}、同意/拒绝，或发送 /stop 中止当前任务。`
            : APPROVAL_HINT,
      };
    }

    this.remove(pending);
    return {
      action: this.buildEvent(
        pending,
        context,
        'approval_reply',
        {
          kind: 'approval',
          requestId: pending.requestId,
          optionId: option.optionId,
          label: approvalOptionLabel(option),
        },
        option.optionId,
      ),
    };
  }

  private handleQuestionReply(
    pending: WeixinPendingQuestion,
    text: string,
    context: WeixinInteractionReplyContext,
  ): WeixinInteractionReplyResult {
    const lower = text.toLowerCase();
    if (text === '0' || lower === '取消' || lower === 'cancel') {
      this.remove(pending);
      return {
        action: this.buildEvent(
          pending,
          context,
          'question_cancel',
          { kind: 'question', requestId: pending.requestId },
        ),
      };
    }

    if (pending.options.length > 0 && /^\d+$/.test(text)) {
      const idx = Number(text) - 1;
      if (idx >= 0 && idx < pending.options.length) {
        const option = pending.options[idx];
        this.remove(pending);
        return {
          action: this.buildEvent(
            pending,
            context,
            'question_option',
            {
              kind: 'question',
              requestId: pending.requestId,
              optionId: option.id,
              label: option.label,
            },
            option.id,
          ),
        };
      }
    }

    if (pending.options.length === 0 || text.length > 0) {
      this.remove(pending);
      return {
        action: this.buildEvent(
          pending,
          context,
          'question_text',
          {
            kind: 'question',
            requestId: pending.requestId,
            text,
          },
          text,
        ),
      };
    }
    return { replyText: APPROVAL_HINT };
  }
}
