import { randomUUID } from 'node:crypto';
import type { WeixinChannelBinding } from '../../config/schema.js';
import type {
  ChannelStreamHandle,
  DeliveryTarget,
  ProgressEvent,
} from '../../semantic/types.js';
import type { WeixinApi } from './weixin-api.js';
import {
  deliverChunkedReply,
  WeixinPaginationStore,
  WeixinSendBudget,
} from './weixin-render.js';
import type { WeixinChannelStateStore } from './weixin-state.js';

export interface WeixinStreamHandleOptions {
  api: Pick<WeixinApi, 'getConfig' | 'sendTyping' | 'sendText'>;
  baseUrl: string;
  token: string;
  target: DeliveryTarget;
  state: WeixinChannelStateStore;
  ux: WeixinChannelBinding['ux'];
  budget: WeixinSendBudget;
  pagination: WeixinPaginationStore;
  runId?: string;
  onLog?: (message: string) => void;
  pendingProposalCount?: () => number;
  onProposalReminderSent?: () => void;
  onDispose?: () => void;
  typingIntervalMs?: number;
  signal?: AbortSignal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WeixinStreamHandle implements ChannelStreamHandle {
  readonly messageId: string;

  private readonly api: WeixinStreamHandleOptions['api'];
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly target: DeliveryTarget;
  private readonly state: WeixinChannelStateStore;
  private readonly ux: WeixinChannelBinding['ux'];
  private readonly budget: WeixinSendBudget;
  private readonly pagination: WeixinPaginationStore;
  private readonly runId?: string;
  private readonly onLog: (message: string) => void;
  private readonly pendingProposalCount?: () => number;
  private readonly onProposalReminderSent?: () => void;
  private readonly onDispose?: () => void;
  private readonly typingIntervalMs: number;

  private latestContent = '';
  private typingActive: boolean;
  private typingStartedSent = false;
  private typingStopSent = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startPromise: Promise<void>;
  private finished = false;
  private aborted = false;
  private disposed = false;
  private milestoneToolCount = 0;
  private milestoneSent = false;
  private lastMilestoneAt = 0;
  private readonly signal?: AbortSignal;
  private readonly onSignalAbort?: () => void;

  constructor(options: WeixinStreamHandleOptions) {
    this.messageId = `agy-weixin-stream-${randomUUID()}`;
    this.api = options.api;
    this.baseUrl = options.baseUrl;
    this.token = options.token;
    this.target = options.target;
    this.state = options.state;
    this.ux = options.ux;
    this.budget = options.budget;
    this.pagination = options.pagination;
    this.runId = options.runId;
    this.onLog = options.onLog ?? (() => {});
    this.pendingProposalCount = options.pendingProposalCount;
    this.onProposalReminderSent = options.onProposalReminderSent;
    this.onDispose = options.onDispose;
    this.typingIntervalMs = options.typingIntervalMs ?? 5_000;
    this.typingActive = this.ux.progress !== 'off';
    this.signal = options.signal;
    this.onSignalAbort = () => {
      void this.stopTyping();
    };
    if (this.signal) {
      if (this.signal.aborted) this.typingActive = false;
      else this.signal.addEventListener('abort', this.onSignalAbort, { once: true });
    }
    this.startPromise = this.startTyping();
  }

  ready(): Promise<void> {
    return this.startPromise;
  }

  private get closed(): boolean {
    return this.finished || this.aborted || this.disposed;
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.typingActive = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.signal && this.onSignalAbort) {
      this.signal.removeEventListener('abort', this.onSignalAbort);
    }
    try {
      this.onDispose?.();
    } catch {
      // best effort cleanup
    }
  }

  private log(message: string): void {
    this.onLog(message);
  }

  private async ensureTypingTicket(): Promise<string | null> {
    const chatId = this.target.chatId;
    const cached = this.state.getTypingTicket(chatId);
    if (cached) return cached;
    if (this.state.isTypingOnCooldown(chatId)) return null;
    try {
      const resp = await this.api.getConfig({
        baseUrl: this.baseUrl,
        token: this.token,
        toUserId: chatId,
        contextToken: this.state.getContextToken(chatId),
        signal: this.signal,
      });
      if (resp.typingTicket) {
        this.state.setTypingTicket(resp.typingTicket, chatId);
        return resp.typingTicket;
      }
      this.state.markTypingFailure(chatId);
      return null;
    } catch (error) {
      this.state.markTypingFailure(chatId);
      this.log(`[weixin:${this.target.channelId}] getConfig for typing failed: ${errorMessage(error)}`);
      return null;
    }
  }

  private async sendTypingStatus(status: 1 | 2): Promise<boolean> {
    const chatId = this.target.chatId;
    const ticket = this.state.getTypingTicket(chatId);
    if (!ticket) return false;
    try {
      await this.api.sendTyping({
        baseUrl: this.baseUrl,
        token: this.token,
        toUserId: chatId,
        typingTicket: ticket,
        status,
        signal: status === 1 ? this.signal : undefined,
      });
      return true;
    } catch (error) {
      this.log(
        `[weixin:${this.target.channelId}] sendTyping(${status}) failed: ${errorMessage(error)}`,
      );
      if (status === 1) {
        this.state.markTypingFailure(chatId);
      }
      return false;
    }
  }

  private async startTyping(): Promise<void> {
    if (!this.typingActive || this.closed) return;
    const ticket = await this.ensureTypingTicket();
    if (!ticket || !this.typingActive || this.closed) return;
    const sent = await this.sendTypingStatus(1);
    if (!sent) return;
    this.typingStartedSent = true;
    if (!this.typingActive || this.closed) {
      await this.sendStopTypingOnce();
      return;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.timer = setInterval(() => {
      if (!this.typingActive || this.closed) {
        if (this.timer) {
          clearInterval(this.timer);
          this.timer = null;
        }
        return;
      }
      void this.sendTypingStatus(1);
    }, this.typingIntervalMs);
    this.timer.unref?.();
  }

  private async sendStopTypingOnce(): Promise<void> {
    if (this.typingStopSent || !this.typingStartedSent) return;
    this.typingStopSent = true;
    await this.sendTypingStatus(2);
  }

  private async stopTyping(opts?: { nonBlocking?: boolean }): Promise<void> {
    this.typingActive = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (opts?.nonBlocking) {
      // Never block final reply delivery on a best-effort stopTyping network call.
      void this.sendStopTypingOnce().catch(() => undefined);
      return;
    }
    await this.sendStopTypingOnce();
  }

  async setContent(content: string, opts?: { transient?: boolean; final?: boolean }): Promise<void> {
    if (opts?.transient === true) return;
    this.latestContent = content;
  }

  async pushProgress(event: ProgressEvent): Promise<void> {
    if (this.ux.progress !== 'milestone') return;
    if (event.kind !== 'tool_start') return;
    this.milestoneToolCount += 1;
    if (this.milestoneSent || this.closed) return;
    const now = Date.now();
    if (this.lastMilestoneAt > 0 && now - this.lastMilestoneAt < 15_000) return;
    if (this.budget.remaining(this.target.chatId) < 4) return;
    // Reserve 1 quota slot before awaiting sendText so concurrent finish() cannot over-deduct.
    if (!this.budget.consume(this.target.chatId, 1)) return;
    const title = event.title || '工具调用';
    const text = `🔧 正在处理：已调用 ${this.milestoneToolCount} 个工具（最新：${title}）…`;
    this.milestoneSent = true;
    this.lastMilestoneAt = now;
    try {
      if (this.closed) {
        this.budget.refund(this.target.chatId, 1);
        return;
      }
      const resp = await this.api.sendText({
        baseUrl: this.baseUrl,
        token: this.token,
        toUserId: this.target.chatId,
        text,
        contextToken: this.state.getContextToken(this.target.chatId),
        runId: this.runId,
        signal: this.signal,
      });
      const id = resp.providerMessageIds?.[0];
      if (id) {
        await this.state.recordOutbound(id, text, Date.now()).catch(() => undefined);
      }
    } catch (error) {
      this.log(
        `[weixin:${this.target.channelId}] milestone progress send failed: ${errorMessage(error)}`,
      );
    }
  }

  async rotate(): Promise<void> {
    await this.stopTyping();
  }

  interactionPresented(): void {
    void this.stopTyping();
  }

  async finish(finalContent: string): Promise<{ providerMessageIds: string[] }> {
    if (this.finished) return { providerMessageIds: [] };
    this.finished = true;
    try {
      this.typingActive = false;
      await this.stopTyping({ nonBlocking: true });
      if (this.signal && this.onSignalAbort) {
        this.signal.removeEventListener('abort', this.onSignalAbort);
      }

      let content = finalContent || this.latestContent || '';
      const pendingProposals = this.pendingProposalCount?.() ?? 0;
      let reminderAppended = false;
      if (pendingProposals > 0) {
        content += `\n\n🧬 有 ${pendingProposals} 条待审自进化提案，发送 /evo list 查看`;
        reminderAppended = true;
      }

      const result = await deliverChunkedReply({
        chatId: this.target.chatId,
        text: content,
        markdown: true,
        renderMode: this.ux.renderMode,
        tableMode: this.ux.tableMode,
        linkMode: this.ux.linkMode,
        preventFalseLinks: this.ux.preventFalseLinks,
        bubbleSplit: this.ux.bubbleSplit,
        targetBubbleChars: this.ux.targetBubbleChars,
        maxChars: this.ux.maxChars,
        maxChunksPerTurn: this.ux.maxChunksPerTurn,
        budget: this.budget,
        pagination: this.pagination,
        sendChunk: async (chunk) => {
          const resp = await this.api.sendText({
            baseUrl: this.baseUrl,
            token: this.token,
            toUserId: this.target.chatId,
            text: chunk,
            contextToken: this.state.getContextToken(this.target.chatId),
            runId: this.runId,
            signal: this.signal,
          });
          const id = resp.providerMessageIds?.[0];
          if (id) {
            await this.state.recordOutbound(id, chunk, Date.now()).catch(() => undefined);
          }
          return resp;
        },
        onWarn: (msg) => this.log(`[weixin:${this.target.channelId}] ${msg}`),
      });
      if (reminderAppended) this.onProposalReminderSent?.();
      return { providerMessageIds: result.providerMessageIds };
    } finally {
      this.dispose();
    }
  }

  async abort(_reason?: string): Promise<void> {
    // Never send error text here: TurnCoordinator's catch block already sends a failure
    // message right after abort(). Sending here would double-report and waste quota.
    try {
      this.aborted = true;
      this.finished = true;
      this.typingActive = false;
      if (this.signal && this.onSignalAbort) {
        this.signal.removeEventListener('abort', this.onSignalAbort);
      }
      await this.stopTyping();
    } finally {
      this.dispose();
    }
  }
}
