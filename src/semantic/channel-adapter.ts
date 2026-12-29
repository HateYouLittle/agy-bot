import type { QuotaAlertConfig } from '../config/schema.js';
import type { CronJobRecord } from '../memory/sqlite-store.js';
import type { AgyUsageResult } from '../runtime/usage-fetcher.js';
import type { QuotaAlertFinding } from '../scheduler/quota-monitor.js';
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
} from './types.js';

export type InboundMessageHandler = (message: InboundMessage) => Promise<void>;
export type CardActionHandler = (action: CardActionEvent) => Promise<Record<string, unknown> | void>;

export interface ChannelAdapter {
  readonly channelId: string;
  readonly botId: string;
  readonly type: string;

  start(handlers: {
    onMessage: InboundMessageHandler;
    onCardAction: CardActionHandler;
  }): Promise<void>;
  stop(): Promise<void>;
  getStatus(): { connected: boolean; state: string; lastError?: string | null };

  openStream(target: DeliveryTarget, options?: StreamOptions): Promise<ChannelStreamHandle>;
  sendText(target: DeliveryTarget, text: string): Promise<string | null>;

  sendApprovalCard(target: DeliveryTarget, req: ApprovalPrompt): Promise<InteractiveCardRef>;
  updateApprovalCard(
    ref: InteractiveCardRef,
    req: ApprovalPrompt,
    decision: ApprovalDecision,
    opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void>;

  sendQuestionCard(target: DeliveryTarget, req: QuestionPrompt): Promise<InteractiveCardRef>;
  updateQuestionCard(
    ref: InteractiveCardRef,
    req: QuestionPrompt,
    answer: QuestionAnswer,
    opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void>;

  sendEvolutionProposalCard(
    target: DeliveryTarget,
    proposal: EvolutionProposalView,
  ): Promise<InteractiveCardRef>;
  updateEvolutionProposalCard(
    ref: InteractiveCardRef,
    proposal: EvolutionProposalView,
    status: 'applied' | 'rejected',
    detail?: string,
    opts?: { inCallback?: boolean },
  ): Promise<Record<string, unknown> | void>;

  sendMenuCard(target: DeliveryTarget, state: MenuState): Promise<void>;
  sendStatusCard(
    target: DeliveryTarget,
    title: string,
    markdown: string,
  ): Promise<string | null | void>;
  sendUsageCard?(target: DeliveryTarget, usage: AgyUsageResult): Promise<InteractiveCardRef>;
  updateUsageCard?(ref: InteractiveCardRef, usage: AgyUsageResult): Promise<void>;
  sendCronListCard?(
    target: DeliveryTarget,
    jobs: CronJobRecord[],
    botName: string,
  ): Promise<InteractiveCardRef>;
  updateCronListCard?(
    ref: InteractiveCardRef,
    jobs: CronJobRecord[],
    botName: string,
  ): Promise<void>;
  sendQuotaAlertCard?(
    target: DeliveryTarget,
    findings: QuotaAlertFinding[],
    usage: AgyUsageResult,
  ): Promise<InteractiveCardRef>;
  sendQuotaConfigCard?(
    target: DeliveryTarget,
    config: QuotaAlertConfig,
    botName: string,
  ): Promise<InteractiveCardRef>;
  updateQuotaConfigCard?(
    ref: InteractiveCardRef,
    config: QuotaAlertConfig,
    botName: string,
  ): Promise<void>;
  sendArtifact(target: DeliveryTarget, artifact: OutboundArtifact): Promise<void>;
  addReaction?(messageId: string, emojiType: string): Promise<void>;
  removeReaction?(messageId: string, emojiType: string): Promise<void>;
}

export class ChannelManager {
  private readonly adapters = new Map<string, ChannelAdapter>();

  register(adapter: ChannelAdapter): void {
    const existing = this.adapters.get(adapter.channelId);
    if (existing && existing !== adapter) {
      console.warn(
        `[agy-bot] ChannelManager.register: channel "${adapter.channelId}" already registered; stopping previous adapter before replacing`,
      );
      void existing.stop().catch(() => undefined);
    }
    this.adapters.set(adapter.channelId, adapter);
  }

  unregister(channelId: string): void {
    this.adapters.delete(channelId);
  }

  get(channelId: string): ChannelAdapter | undefined {
    return this.adapters.get(channelId);
  }

  list(): ChannelAdapter[] {
    return Array.from(this.adapters.values());
  }

  listByBot(botId: string): ChannelAdapter[] {
    return this.list().filter((a) => a.botId === botId);
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.list().map((a) => a.stop().catch(() => undefined)));
    this.adapters.clear();
  }
}
