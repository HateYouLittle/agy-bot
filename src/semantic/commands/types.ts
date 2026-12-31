import type { MemoryCompactionResult } from '../../evolution/memory-consolidator.js';
import type { AcpConfigOption } from '../../runtime/acp-protocol.js';
import type { BotRuntimePool } from '../../runtime/bot-runtime-pool.js';
import type { AgyUsageResult } from '../../runtime/usage-fetcher.js';
import type { SchedulerService } from '../../scheduler/cron-service.js';
import type { BusyTurnDispatcher } from '../busy-dispatcher.js';
import type { ChannelAdapter } from '../channel-adapter.js';
import type { AccessDecision } from '../router.js';
import type { SessionStore } from '../session-store.js';
import type { DeliveryTarget, InboundMessage } from '../types.js';

export interface CommandDelegationRequest {
  sourceBotId: string;
  targetBotId: string;
  task: string;
  mode: 'sync' | 'async';
  continueLatest?: boolean;
  sourceChatKey: string;
  originChannelId: string;
  originChatId: string;
  originChatType: 'p2p' | 'group';
  originUserId: string;
}

export interface CommandDelegationResult {
  taskId: string;
  sessionId?: string;
  targetBotId: string;
  status: string;
  summary?: string;
  response?: string;
  durationMs?: number;
  actualModel?: string;
  fallbackReason?: string;
  error?: string;
}

export interface CommandDependencies {
  customHome?: string;
  runtimePool: BotRuntimePool;
  sessionStore: SessionStore;
  dispatcher: BusyTurnDispatcher;
  scheduler?: SchedulerService;
  onCompactRequested?: (botId: string, target: DeliveryTarget) => Promise<void>;
  onEvolveRequested?: (botId: string, target: DeliveryTarget) => Promise<string>;
  onMemoryCompactRequested?: (
    botId: string,
    opts?: { dryRun?: boolean; force?: boolean },
  ) => Promise<{ result: MemoryCompactionResult; markdown: string }>;
  onCancelTask?: (botId: string, taskId: string) => Promise<boolean> | boolean;
  onDelegate?: (req: CommandDelegationRequest) => Promise<CommandDelegationResult>;
  fetchUsage?: (botId: string) => Promise<AgyUsageResult>;
}

export type CommandRouterDeps = CommandDependencies;

export interface ParsedSlashCommand {
  name: string;
  args: string;
}

export type EnsureSessionFn = (
  botId: string,
  target: DeliveryTarget,
  opts?: { forceNew?: boolean; title?: string },
) => Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;

export interface CommandHandlerContext {
  deps: CommandDependencies;
  cacheConfigOptions: (chatKey: string, options?: AcpConfigOption[]) => void;
  getCachedConfigOptions: (chatKey: string) => AcpConfigOption[];
  loadUsage: (botId: string) => Promise<AgyUsageResult>;
  handleTextCommand: (
    adapter: ChannelAdapter,
    message: InboundMessage,
    ensureSession: EnsureSessionFn,
  ) => Promise<boolean>;
  checkAdminAccess: (
    adapter: ChannelAdapter,
    ctx: { chatType: 'p2p' | 'group'; senderId?: string; requireExplicitOwnerForHighRisk?: boolean },
  ) => AccessDecision;
  usageCardRefreshing: Set<string>;
  evolveInFlight: Set<string>;
}

export const BYPASS_COMMANDS = new Set([
  'm',
  'menu',
  'stop',
  'x',
  'steer',
  'status',
  's',
  'usage',
  'u',
  'help',
  'h',
  'permission',
  'mode',
  'approval',
  'turbo',
  'smart',
  'model',
  'effort',
  'history',
  'memory',
  'skills',
  'rollback',
  'evo',
  'more',
  'next',
  'wx',
  'cron',
  'quota',
  'tasks',
  'ask',
]);

export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

export function isBypassCommand(text: string): boolean {
  const parsed = parseSlashCommand(text);
  return parsed !== null && BYPASS_COMMANDS.has(parsed.name);
}
