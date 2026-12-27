import { existsSync } from 'node:fs';
import { getBotPaths } from '../config/paths.js';
import type { AcpConfigOption } from '../runtime/acp-protocol.js';
import { fetchAgyUsage, type AgyUsageResult } from '../runtime/usage-fetcher.js';
import type { ChannelAdapter } from './channel-adapter.js';
import { handleCoreCommand, handleMenuCardAction as runMenuCardAction } from './commands/core.js';
import {
  handleCronCardAction as runCronCardAction,
  handleCronDomainCommand,
  parseCronAddArgs,
  type ParsedCronAddInput,
} from './commands/cron.js';
import {
  handleQuotaCardAction as runQuotaCardAction,
  handleQuotaDomainCommand,
  handleUsageCardAction as runUsageCardAction,
  parseQuotaSetArgs,
} from './commands/quota.js';
import {
  handleDelegationDomainCommand,
  parseAskArgs,
  type ParsedAskArgs,
} from './commands/delegation.js';
import { handleEvolutionDomainCommand } from './commands/evolution.js';
import { handleModelCommand } from './commands/model.js';
import {
  isBypassCommand,
  parseSlashCommand,
  type CommandDelegationRequest,
  type CommandDelegationResult,
  type CommandDependencies,
  type CommandHandlerContext,
  type CommandRouterDeps,
  type EnsureSessionFn,
  type ParsedSlashCommand,
} from './commands/types.js';
import { handleWeixinDomainCommand } from './commands/weixin.js';
import type { CardActionEvent, DeliveryTarget, InboundMessage } from './types.js';

export {
  isBypassCommand,
  parseAskArgs,
  parseCronAddArgs,
  parseQuotaSetArgs,
  parseSlashCommand,
  type CommandDelegationRequest,
  type CommandDelegationResult,
  type CommandDependencies,
  type CommandRouterDeps,
  type ParsedAskArgs,
  type ParsedCronAddInput,
  type ParsedSlashCommand,
};

export class CommandRouter {
  private readonly lastConfigOptions = new Map<string, AcpConfigOption[]>();
  private readonly usageInFlight = new Map<string, Promise<AgyUsageResult>>();
  private readonly usageCardRefreshing = new Set<string>();
  private readonly ctx: CommandHandlerContext;

  constructor(private readonly deps: CommandDependencies) {
    this.ctx = {
      deps,
      cacheConfigOptions: (chatKey, options) => this.cacheConfigOptions(chatKey, options),
      getCachedConfigOptions: (chatKey) => this.getCachedConfigOptions(chatKey),
      loadUsage: (botId) => this.loadUsage(botId),
      handleTextCommand: (adapter, message, ensureSession) =>
        this.handleTextCommand(adapter, message, ensureSession),
      usageCardRefreshing: this.usageCardRefreshing,
    };
  }

  cacheConfigOptions(chatKey: string, options?: AcpConfigOption[]): void {
    if (options && options.length > 0) {
      this.lastConfigOptions.set(chatKey, options);
    }
  }

  getCachedConfigOptions(chatKey: string): AcpConfigOption[] {
    return this.lastConfigOptions.get(chatKey) ?? [];
  }

  async handleTextCommand(
    adapter: ChannelAdapter,
    message: InboundMessage,
    ensureSession: EnsureSessionFn,
  ): Promise<boolean> {
    const parsed = parseSlashCommand(message.text);
    if (!parsed) return false;

    if (await handleCoreCommand(this.ctx, adapter, message, parsed, ensureSession)) return true;
    if (await handleModelCommand(this.ctx, adapter, message.target, parsed, ensureSession)) {
      return true;
    }
    if (await handleDelegationDomainCommand(this.ctx, adapter, message, parsed)) return true;
    if (await handleEvolutionDomainCommand(this.ctx, adapter, message.target, parsed)) return true;
    if (await handleCronDomainCommand(this.ctx, adapter, message.target, parsed)) return true;
    if (await handleQuotaDomainCommand(this.ctx, adapter, message.target, parsed)) return true;
    if (await handleWeixinDomainCommand(adapter, message.target, parsed)) return true;

    return false;
  }

  async handleMenuCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
    ensureSession: EnsureSessionFn,
  ): Promise<string | null> {
    return await runMenuCardAction(this.ctx, adapter, action, target, ensureSession);
  }

  handleUsageCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
  ): string | null {
    return runUsageCardAction(this.ctx, adapter, action, target);
  }

  async handleCronCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
  ): Promise<string | null> {
    return await runCronCardAction(this.ctx, adapter, action, target);
  }

  async handleQuotaCardAction(
    adapter: ChannelAdapter,
    action: CardActionEvent,
    target: DeliveryTarget,
  ): Promise<string | null> {
    return await runQuotaCardAction(this.ctx, adapter, action, target);
  }

  private async loadUsage(botId: string): Promise<AgyUsageResult> {
    const existing = this.usageInFlight.get(botId);
    if (existing) {
      return await existing;
    }

    const task = (async () => {
      if (this.deps.fetchUsage) {
        return await this.deps.fetchUsage(botId);
      }
      const workspaceDir = getBotPaths(botId, this.deps.customHome).workspaceDir;
      return await fetchAgyUsage({
        customHome: this.deps.customHome,
        cwd: existsSync(workspaceDir) ? workspaceDir : undefined,
      });
    })().finally(() => {
      if (this.usageInFlight.get(botId) === task) {
        this.usageInFlight.delete(botId);
      }
    });

    this.usageInFlight.set(botId, task);
    return await task;
  }
}
