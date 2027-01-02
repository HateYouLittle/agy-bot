import { randomUUID } from 'node:crypto';
import { BotRegistry } from '../bots/bot-registry.js';
import type { AcpQuestionParams, AcpRequestPermissionParams } from '../runtime/acp-protocol.js';
import type { ChannelAdapter } from './channel-adapter.js';
import { evaluateInboundPreflightAccess } from './router.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  CardActionEvent,
  ChannelStreamHandle,
  DeliveryTarget,
  InteractiveCardRef,
  QuestionAnswer,
  QuestionPrompt,
} from './types.js';

/**
 * Origin metadata attached to interactive approval/question prompts so multi-bot delegation
 * (v0.4+) can proxy approvals to a parent operator chat without rewriting the bridge contract.
 */
export interface InteractionAttribution {
  sourceBotId?: string;
  delegatedByBotId?: string;
  taskId?: string;
  label?: string;
}

export interface PendingInteractionSummary {
  interactionId: string;
  kind: 'approval' | 'question';
  botId: string;
  delegatedByBotId?: string;
  taskId?: string;
  title: string;
  summary?: string;
  options?: Array<{ id?: string; label: string }>;
  createdAt: number;
}

export interface PendingInteraction {
  kind: 'approval' | 'question';
  requestId: string;
  botId: string;
  sessionId: string;
  target: DeliveryTarget;
  adapter: ChannelAdapter;
  cardRef: InteractiveCardRef;
  prompt: ApprovalPrompt | QuestionPrompt;
  attribution?: InteractionAttribution;
  allowedOperatorId?: string;
  createdAt: number;
  resolve: (value: unknown) => void;
  cleanup: () => void;
}

interface InflightInteraction {
  kind: 'approval' | 'question';
  requestId: string;
  botId: string;
  sessionId: string;
  taskId?: string;
  adapter: ChannelAdapter;
  prompt: ApprovalPrompt | QuestionPrompt;
  cancelled: boolean;
  cancelReason: string;
  settled: boolean;
  resolve: (value: unknown) => void;
  cleanup: () => void;
}

export interface InteractionBridgeOptions {
  customHome?: string;
  interactionTimeoutMs?: number;
}

export interface RequestApprovalOptions {
  botId: string;
  sessionId: string;
  adapter: ChannelAdapter;
  target: DeliveryTarget;
  params: AcpRequestPermissionParams;
  stream?: ChannelStreamHandle;
  attribution?: InteractionAttribution;
  allowedOperatorId?: string;
  requestId?: string;
  signal?: AbortSignal;
}

export interface RequestQuestionOptions {
  botId: string;
  sessionId: string;
  adapter: ChannelAdapter;
  target: DeliveryTarget;
  params: AcpQuestionParams;
  stream?: ChannelStreamHandle;
  attribution?: InteractionAttribution;
  allowedOperatorId?: string;
  requestId?: string;
  signal?: AbortSignal;
}

export type PermissionOutcome = {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
};

export interface OperatorAccessResult {
  allowed: boolean;
  reason?: string;
}

function formatAttributionPrefix(attribution?: InteractionAttribution): string {
  if (!attribution) return '';
  const tags: string[] = [];
  if (attribution.label?.trim()) tags.push(attribution.label.trim());
  if (attribution.delegatedByBotId?.trim()) {
    const src = attribution.sourceBotId?.trim();
    tags.push(
      src
        ? `委派链 ${attribution.delegatedByBotId.trim()} → ${src}`
        : `由 ${attribution.delegatedByBotId.trim()} 委派`,
    );
  }
  if (attribution.taskId?.trim()) {
    tags.push(`任务 ${attribution.taskId.trim().slice(0, 12)}`);
  }
  return tags.length > 0 ? `[${tags.join(' · ')}]` : '';
}

export class InteractionBridge {
  private static readonly DEFAULT_INTERACTION_TIMEOUT_MS = 10 * 60_000;
  private readonly pending = new Map<string, PendingInteraction>();
  private readonly inflight = new Map<string, InflightInteraction>();
  private readonly customHome?: string;
  private readonly interactionTimeoutMs: number;

  constructor(options: InteractionBridgeOptions = {}) {
    this.customHome = options.customHome;
    this.interactionTimeoutMs = Math.max(
      1000,
      options.interactionTimeoutMs ?? InteractionBridge.DEFAULT_INTERACTION_TIMEOUT_MS,
    );
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  getPending(requestId: string): PendingInteraction | undefined {
    return this.pending.get(requestId);
  }

  listPending(filter?: {
    botId?: string;
    sessionId?: string;
    taskId?: string;
  }): PendingInteraction[] {
    const entries = Array.from(this.pending.values());
    if (!filter) return entries;
    return entries.filter((item) => {
      if (filter.botId && item.botId !== filter.botId) return false;
      if (filter.sessionId && item.sessionId !== filter.sessionId) return false;
      if (filter.taskId && item.attribution?.taskId !== filter.taskId) return false;
      return true;
    });
  }

  listPendingSummaries(filter?: {
    botId?: string;
    sessionId?: string;
    taskId?: string;
  }): PendingInteractionSummary[] {
    return this.listPending(filter).map((p) => {
      const title =
        p.kind === 'approval'
          ? (p.prompt as ApprovalPrompt).toolTitle
          : (p.prompt as QuestionPrompt).title;
      const summary =
        p.kind === 'approval'
          ? (p.prompt as ApprovalPrompt).inputSummary
          : (p.prompt as QuestionPrompt).prompt;
      const options =
        p.kind === 'approval'
          ? (p.prompt as ApprovalPrompt).options.map((o) => ({ id: o.optionId, label: o.name }))
          : (p.prompt as QuestionPrompt).options.map((o) => ({ id: o.id, label: o.label }));
      return {
        interactionId: p.requestId,
        kind: p.kind,
        botId: p.attribution?.sourceBotId ?? p.botId,
        delegatedByBotId: p.attribution?.delegatedByBotId,
        taskId: p.attribution?.taskId,
        title,
        summary,
        options,
        createdAt: p.createdAt,
      };
    });
  }

  /**
   * Resolves a pending approval or question card from the Bearer-authenticated Control Plane API.
   * Updates the mirrored IM card (best-effort) and unblocks the waiting ACP session immediately.
   */
  async respondFromControlPlane(
    interactionId: string,
    payload: { decision?: 'allow' | 'deny'; optionId?: string; answer?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    const pending = this.pending.get(interactionId);
    if (!pending) {
      return { ok: false, error: 'Interaction not found or already resolved' };
    }

    if (pending.kind === 'approval') {
      const prompt = pending.prompt as ApprovalPrompt;
      const options = prompt.options ?? [];
      let selected: { optionId: string; name: string } | null = null;

      if (payload.optionId) {
        const match = options.find((o) => o.optionId === payload.optionId);
        if (!match) {
          return {
            ok: false,
            error: `Invalid optionId "${payload.optionId}" for approval interaction`,
          };
        }
        selected = { optionId: match.optionId, name: match.name };
      } else if (payload.decision === 'allow') {
        const allowOpt =
          options.find((o) => o.kind === 'allow_once') ??
          options.find((o) => o.kind.startsWith('allow'));
        if (!allowOpt) {
          return { ok: false, error: 'No allow option available for this approval interaction' };
        }
        selected = { optionId: allowOpt.optionId, name: allowOpt.name };
      } else if (payload.decision === 'deny') {
        const rejectOpt = options.find((o) => o.kind.startsWith('reject'));
        if (rejectOpt) {
          selected = { optionId: rejectOpt.optionId, name: rejectOpt.name };
        }
      } else {
        return { ok: false, error: 'Missing decision ("allow"|"deny") or optionId for approval interaction' };
      }

      this.pending.delete(interactionId);
      pending.cleanup();
      const decision: ApprovalDecision = selected
        ? { outcome: 'selected', optionId: selected.optionId, label: selected.name }
        : { outcome: 'cancelled', label: '已通过控制台拒绝' };
      try {
        await pending.adapter.updateApprovalCard(pending.cardRef, prompt, decision);
      } catch {
        // Best-effort IM card refresh; still unblock ACP waiter.
      } finally {
        pending.resolve({
          outcome: selected
            ? { outcome: 'selected', optionId: selected.optionId }
            : { outcome: 'cancelled' },
        });
      }
      return { ok: true };
    }

    const prompt = pending.prompt as QuestionPrompt;
    if (payload.decision === 'deny' && !payload.optionId && !payload.answer) {
      this.pending.delete(interactionId);
      pending.cleanup();
      const answer: QuestionAnswer = { action: 'cancel' };
      try {
        await pending.adapter.updateQuestionCard(pending.cardRef, prompt, answer);
      } catch {
        // Best-effort IM card refresh.
      } finally {
        pending.resolve(answer);
      }
      return { ok: true };
    }

    let selectedOptionId = payload.optionId;
    const textAnswer = payload.answer;
    if (selectedOptionId && !prompt.options.some((o) => o.id === selectedOptionId)) {
      return {
        ok: false,
        error: `Invalid optionId "${selectedOptionId}" for question interaction`,
      };
    }
    if (!selectedOptionId && !textAnswer) {
      if (payload.decision === 'allow' && prompt.options.length > 0) {
        selectedOptionId = prompt.options[0].id;
      } else {
        return { ok: false, error: 'Missing answer or optionId for question interaction' };
      }
    }

    this.pending.delete(interactionId);
    pending.cleanup();
    const answer: QuestionAnswer = {
      action: 'accept',
      selectedOptionId,
      text: textAnswer ?? selectedOptionId,
    };
    try {
      await pending.adapter.updateQuestionCard(pending.cardRef, prompt, answer);
    } catch {
      // Best-effort IM card refresh.
    } finally {
      pending.resolve({
        action: 'accept',
        content: selectedOptionId
          ? { selection: selectedOptionId, ...(textAnswer ? { text: textAnswer } : {}) }
          : { text: textAnswer },
      });
    }
    return { ok: true };
  }

  /**
   * Fail-closed operator authorization check against the channel's configured access policy.
   */
  validateOperatorAccess(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
  ): OperatorAccessResult {
    let binding;
    try {
      const bot = new BotRegistry(this.customHome).getBot(adapter.botId);
      binding = bot.channels.find((c) => c.id === adapter.channelId);
    } catch {
      return { allowed: false, reason: '无权限操作此 Bot' };
    }
    if (!binding) {
      return { allowed: false, reason: '未找到渠道访问策略，已拒绝操作' };
    }
    const access = evaluateInboundPreflightAccess(binding, {
      chatType: target.chatType,
      chatId: target.chatId,
      senderId: action.operatorId,
      mentionsBot: true,
    });
    if (!access.allowed) {
      return { allowed: false, reason: '无权限操作此 Bot' };
    }
    return { allowed: true };
  }

  async requestApproval(options: RequestApprovalOptions): Promise<PermissionOutcome> {
    if (options.signal?.aborted) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const requestId = options.requestId?.trim() || `perm_${randomUUID().slice(0, 8)}`;
    const rawSummary = options.params.toolCall?.rawInput
      ? JSON.stringify(options.params.toolCall.rawInput, null, 2).slice(0, 800)
      : '';
    const prefix = formatAttributionPrefix(options.attribution);
    const inputSummary = prefix
      ? rawSummary
        ? `${prefix}\n${rawSummary}`
        : prefix
      : rawSummary;

    const prompt: ApprovalPrompt = {
      requestId,
      botId: options.attribution?.sourceBotId ?? options.botId,
      toolTitle: options.params.toolCall?.title ?? '工具执行审批',
      toolKind: options.params.toolCall?.kind,
      inputSummary,
      options: options.params.options,
    };

    let resolvePromise!: (value: PermissionOutcome) => void;
    let rejectPromise!: (reason?: unknown) => void;
    const resultPromise = new Promise<PermissionOutcome>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    const signal = options.signal;
    const cancelPendingOrInflight = (reason: string) => {
      const existingPending = this.pending.get(requestId);
      if (existingPending) {
        this.pending.delete(requestId);
        this.cancelEntry(existingPending, existingPending.adapter, reason);
        return;
      }
      if (!inflightEntry.cancelled) {
        inflightEntry.cancelled = true;
        inflightEntry.cancelReason = reason;
        this.inflight.delete(requestId);
        inflightEntry.cleanup();
        inflightEntry.resolve({ outcome: { outcome: 'cancelled' } });
      }
    };
    const onAbort = () => cancelPendingOrInflight('任务已中止，审批已取消');
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const inflightEntry: InflightInteraction = {
      kind: 'approval',
      requestId,
      botId: options.botId,
      sessionId: options.sessionId,
      taskId: options.attribution?.taskId,
      adapter: options.adapter,
      prompt,
      cancelled: false,
      cancelReason: '任务已取消',
      settled: false,
      resolve: (val) => {
        if (inflightEntry.settled) return;
        inflightEntry.settled = true;
        cleanup();
        resolvePromise(val as PermissionOutcome);
      },
      cleanup,
    };
    this.inflight.set(requestId, inflightEntry);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return await resultPromise;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    void (async () => {
      // Rotate stream card so interaction card appears cleanly below progress
      try {
        await options.stream?.rotate();
      } catch (err) {
        this.inflight.delete(requestId);
        cleanup();
        if (inflightEntry.cancelled) {
          inflightEntry.resolve({ outcome: { outcome: 'cancelled' } });
          return;
        }
        if (!inflightEntry.settled) {
          inflightEntry.settled = true;
          rejectPromise(err);
        }
        return;
      }

      if (inflightEntry.cancelled) {
        this.inflight.delete(requestId);
        inflightEntry.resolve({ outcome: { outcome: 'cancelled' } });
        return;
      }

      let cardRef: InteractiveCardRef;
      try {
        cardRef = await options.adapter.sendApprovalCard(options.target, prompt);
      } catch (err) {
        this.inflight.delete(requestId);
        cleanup();
        if (inflightEntry.cancelled) {
          inflightEntry.resolve({ outcome: { outcome: 'cancelled' } });
          return;
        }
        if (!inflightEntry.settled) {
          inflightEntry.settled = true;
          rejectPromise(err);
        }
        return;
      } finally {
        options.stream?.interactionPresented();
      }

      this.inflight.delete(requestId);
      if (inflightEntry.cancelled || signal?.aborted) {
        inflightEntry.resolve({ outcome: { outcome: 'cancelled' } });
        void options.adapter
          .updateApprovalCard(cardRef, prompt, {
            outcome: 'cancelled',
            label: inflightEntry.cancelReason,
          })
          .catch(() => undefined);
        return;
      }

      this.pending.set(requestId, {
        kind: 'approval',
        requestId,
        botId: options.botId,
        sessionId: options.sessionId,
        target: options.target,
        adapter: options.adapter,
        cardRef,
        prompt,
        attribution: options.attribution,
        allowedOperatorId: options.allowedOperatorId?.trim() || undefined,
        createdAt: Date.now(),
        resolve: inflightEntry.resolve,
        cleanup,
      });

      timer = setTimeout(() => {
        cancelPendingOrInflight('审批已超时，已自动取消');
      }, this.interactionTimeoutMs);
      timer.unref?.();
    })();

    return await resultPromise;
  }

  async requestQuestion(options: RequestQuestionOptions): Promise<Record<string, unknown>> {
    if (options.signal?.aborted) {
      return { action: 'cancel' };
    }
    const requestId = options.requestId?.trim() || `q_${randomUUID().slice(0, 8)}`;
    const basePrompt = options.params.message ?? options.params.prompt ?? '请选择或回复你的确认信息：';
    const prefix = formatAttributionPrefix(options.attribution);
    const promptText = prefix ? `${prefix}\n${basePrompt}` : basePrompt;

    const prompt: QuestionPrompt = {
      requestId,
      botId: options.attribution?.sourceBotId ?? options.botId,
      title: options.params.title ?? '需要你的确认',
      prompt: promptText,
      options: (options.params.options ?? []).map((o, idx) => ({
        id: o.id ?? o.value ?? String(idx),
        label: o.label ?? o.value ?? `选项 ${idx + 1}`,
        description: o.description,
      })),
    };

    let resolvePromise!: (value: Record<string, unknown>) => void;
    let rejectPromise!: (reason?: unknown) => void;
    const resultPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    const signal = options.signal;
    const cancelPendingOrInflight = (reason: string) => {
      const existingPending = this.pending.get(requestId);
      if (existingPending) {
        this.pending.delete(requestId);
        this.cancelEntry(existingPending, existingPending.adapter, reason);
        return;
      }
      if (!inflightEntry.cancelled) {
        inflightEntry.cancelled = true;
        inflightEntry.cancelReason = reason;
        this.inflight.delete(requestId);
        inflightEntry.cleanup();
        inflightEntry.resolve({ action: 'cancel' });
      }
    };
    const onAbort = () => cancelPendingOrInflight('任务已中止，提问已取消');
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const inflightEntry: InflightInteraction = {
      kind: 'question',
      requestId,
      botId: options.botId,
      sessionId: options.sessionId,
      taskId: options.attribution?.taskId,
      adapter: options.adapter,
      prompt,
      cancelled: false,
      cancelReason: '任务已取消',
      settled: false,
      resolve: (val) => {
        if (inflightEntry.settled) return;
        inflightEntry.settled = true;
        cleanup();
        resolvePromise(val as Record<string, unknown>);
      },
      cleanup,
    };
    this.inflight.set(requestId, inflightEntry);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return await resultPromise;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    void (async () => {
      try {
        await options.stream?.rotate();
      } catch (err) {
        this.inflight.delete(requestId);
        cleanup();
        if (inflightEntry.cancelled) {
          inflightEntry.resolve({ action: 'cancel' });
          return;
        }
        if (!inflightEntry.settled) {
          inflightEntry.settled = true;
          rejectPromise(err);
        }
        return;
      }

      if (inflightEntry.cancelled) {
        this.inflight.delete(requestId);
        inflightEntry.resolve({ action: 'cancel' });
        return;
      }

      let cardRef: InteractiveCardRef;
      try {
        cardRef = await options.adapter.sendQuestionCard(options.target, prompt);
      } catch (err) {
        this.inflight.delete(requestId);
        cleanup();
        if (inflightEntry.cancelled) {
          inflightEntry.resolve({ action: 'cancel' });
          return;
        }
        if (!inflightEntry.settled) {
          inflightEntry.settled = true;
          rejectPromise(err);
        }
        return;
      } finally {
        options.stream?.interactionPresented();
      }

      this.inflight.delete(requestId);
      if (inflightEntry.cancelled || signal?.aborted) {
        inflightEntry.resolve({ action: 'cancel' });
        void options.adapter
          .updateQuestionCard(cardRef, prompt, { action: 'cancel' })
          .catch(() => undefined);
        return;
      }

      this.pending.set(requestId, {
        kind: 'question',
        requestId,
        botId: options.botId,
        sessionId: options.sessionId,
        target: options.target,
        adapter: options.adapter,
        cardRef,
        prompt,
        attribution: options.attribution,
        allowedOperatorId: options.allowedOperatorId?.trim() || undefined,
        createdAt: Date.now(),
        resolve: inflightEntry.resolve,
        cleanup,
      });

      timer = setTimeout(() => {
        cancelPendingOrInflight('提问已超时，已自动取消');
      }, this.interactionTimeoutMs);
      timer.unref?.();
    })();

    return await resultPromise;
  }

  /**
   * Resolves a pending approval or question card callback.
   * Always validates operator authorization fail-closed against the authoritative pending target.
   */
  async handleCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target?: DeliveryTarget,
  ): Promise<Record<string, unknown>> {
    if (!action.operatorId || !action.operatorId.trim()) {
      return { toast: { type: 'error', content: '无法识别操作者身份，已拒绝操作' } };
    }

    const requestId = String(action.value.requestId ?? '');
    const pending = this.pending.get(requestId);
    if (!pending) {
      if (target) {
        const auth = this.validateOperatorAccess(adapter, action, target);
        if (!auth.allowed) {
          return { toast: { type: 'error', content: auth.reason ?? '无权限操作此 Bot' } };
        }
      }
      return { toast: { type: 'info', content: '该交互已过期或已处理' } };
    }

    const auth = this.validateOperatorAccess(adapter, action, pending.target);
    if (!auth.allowed) {
      return { toast: { type: 'error', content: auth.reason ?? '无权限操作此 Bot' } };
    }

    if (
      pending.botId !== adapter.botId ||
      pending.target.channelId !== action.channelId ||
      pending.target.chatId !== action.chatId
    ) {
      return { toast: { type: 'error', content: '交互目标与当前渠道或会话不匹配' } };
    }

    if (
      pending.cardRef.messageId &&
      action.messageId &&
      pending.cardRef.messageId !== action.messageId
    ) {
      return { toast: { type: 'error', content: '交互卡片与当前消息不匹配' } };
    }

    if (pending.allowedOperatorId && action.operatorId !== pending.allowedOperatorId) {
      let isExplicitAdmin = false;
      try {
        const bot = new BotRegistry(this.customHome).getBot(adapter.botId);
        const binding = bot.channels.find((c) => c.id === adapter.channelId);
        if (binding) {
          isExplicitAdmin =
            (binding.type === 'weixin' &&
              Boolean(binding.ownerUserId) &&
              action.operatorId === binding.ownerUserId) ||
            binding.access.allowedUsers.includes(action.operatorId);
        }
      } catch {
        isExplicitAdmin = false;
      }
      if (!isExplicitAdmin) {
        return { toast: { type: 'error', content: '仅原发起人或管理员可操作此确认卡片' } };
      }
    }

    if (pending.kind === 'approval') {
      const optionId = String(action.value.optionId ?? '');
      const approvalPrompt = pending.prompt as ApprovalPrompt;
      if (optionId && !approvalPrompt.options.some((opt) => opt.optionId === optionId)) {
        return { toast: { type: 'error', content: '无效的审批选项' } };
      }
      this.pending.delete(requestId);
      pending.cleanup();
      const matchedOpt = approvalPrompt.options.find((opt) => opt.optionId === optionId);
      const label = String(action.value.label ?? matchedOpt?.name ?? optionId);
      const decision: ApprovalDecision = optionId
        ? { outcome: 'selected', optionId, label }
        : { outcome: 'cancelled', label: '已取消' };
      let cardPatch: Record<string, unknown> | void;
      try {
        cardPatch = await adapter.updateApprovalCard(
          pending.cardRef,
          approvalPrompt,
          decision,
          { inCallback: true },
        );
      } finally {
        pending.resolve({
          outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
        });
      }
      return { toast: { type: 'success', content: `已选择: ${label}` }, ...(cardPatch ?? {}) };
    }

    this.pending.delete(requestId);
    pending.cleanup();
    const selectedOptionId =
      action.selectedOption ?? (action.value.optionId ? String(action.value.optionId) : undefined);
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

  cancelSessionInteractions(
    sessionId: string,
    adapter?: ChannelAdapter,
    reason = '任务已结束或超时',
  ): number {
    let count = 0;
    for (const [reqId, entry] of this.pending) {
      if (entry.sessionId !== sessionId) continue;
      this.pending.delete(reqId);
      this.cancelEntry(entry, adapter ?? entry.adapter, reason);
      count += 1;
    }
    for (const [reqId, entry] of this.inflight) {
      if (entry.sessionId !== sessionId || entry.cancelled) continue;
      entry.cancelled = true;
      entry.cancelReason = reason;
      this.inflight.delete(reqId);
      entry.resolve(
        entry.kind === 'approval' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' },
      );
      count += 1;
    }
    return count;
  }

  cancelTaskInteractions(
    taskId: string,
    adapter?: ChannelAdapter,
    reason = '任务已取消',
  ): number {
    let count = 0;
    for (const [reqId, entry] of this.pending) {
      if (entry.attribution?.taskId !== taskId) continue;
      this.pending.delete(reqId);
      this.cancelEntry(entry, adapter ?? entry.adapter, reason);
      count += 1;
    }
    for (const [reqId, entry] of this.inflight) {
      if (entry.taskId !== taskId || entry.cancelled) continue;
      entry.cancelled = true;
      entry.cancelReason = reason;
      this.inflight.delete(reqId);
      entry.resolve(
        entry.kind === 'approval' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' },
      );
      count += 1;
    }
    return count;
  }

  cancelAll(reason = '网关正在关闭'): number {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      this.cancelEntry(entry, entry.adapter, reason);
    }
    const inflightEntries = Array.from(this.inflight.values());
    this.inflight.clear();
    let inflightCancelled = 0;
    for (const entry of inflightEntries) {
      if (entry.cancelled) continue;
      entry.cancelled = true;
      entry.cancelReason = reason;
      entry.resolve(
        entry.kind === 'approval' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' },
      );
      inflightCancelled += 1;
    }
    return entries.length + inflightCancelled;
  }

  private cancelEntry(entry: PendingInteraction, adapter: ChannelAdapter, reason: string): void {
    entry.cleanup();
    if (entry.kind === 'approval') {
      const cancelledDecision: ApprovalDecision = {
        outcome: 'cancelled',
        label: reason,
      };
      entry.resolve({ outcome: { outcome: 'cancelled' } });
      void adapter
        .updateApprovalCard(entry.cardRef, entry.prompt as ApprovalPrompt, cancelledDecision)
        .catch(() => undefined);
    } else {
      const cancelledAnswer: QuestionAnswer = { action: 'cancel' };
      entry.resolve(cancelledAnswer);
      void adapter
        .updateQuestionCard(entry.cardRef, entry.prompt as QuestionPrompt, cancelledAnswer)
        .catch(() => undefined);
    }
  }
}
