import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { BotRegistry } from '../bots/bot-registry.js';
import { getBotPaths } from '../config/paths.js';
import { BotIdSchema, type BotConfig, type BotDelegationConfig } from '../config/schema.js';
import { validateArtifactPath } from '../mcp/hermes-mcp-server.js';
import type { TaskRunRecord } from '../memory/task-ledger-store.js';
import type { AcpClient, PermissionHandler, QuestionHandler } from '../runtime/acp-client.js';
import type {
  AcpConfigOption,
  AcpQuestionParams,
  AcpRequestPermissionParams,
  AcpStreamEvent,
} from '../runtime/acp-protocol.js';
import type { BotRuntimePool } from '../runtime/bot-runtime-pool.js';
import type { GatewayDrainer } from '../runtime/gateway-drainer.js';
import type { ModelRouter } from '../runtime/model-router.js';
import { composeSystemPromptAppend } from '../runtime/prompt-composer.js';
import { evaluateApprovalPolicy } from './approval-policy.js';
import type { ChannelAdapter, ChannelManager } from './channel-adapter.js';
import { detectImageFormatFromFile, isFeishuUploadableImageMime } from './image-mime.js';
import type { InteractionAttribution, InteractionBridge } from './interaction-bridge.js';
import { evaluateInboundPreflightAccess } from './router.js';
import type { SessionStore } from './session-store.js';
import type { ApprovalPrompt, DeliveryTarget, OutboundArtifact, QuestionPrompt } from './types.js';

export interface DelegationTargetSummary {
  id: string;
  name: string;
  description: string;
  running: boolean;
  activeTurns: number;
}

export interface DelegationRequest {
  sourceBotId: string;
  targetBotId: string;
  task: string;
  mode?: 'sync' | 'async';
  sessionId?: string;
  continueLatest?: boolean;
  timeoutSec?: number;
  callChain?: string[];
  parentTaskId?: string;
  sourceChatKey?: string;
  originChannelId?: string;
  originChatId?: string;
  originChatType?: 'p2p' | 'group';
  originUserId?: string;
  originMessageId?: string;
}

export interface DelegationArtifactInfo {
  filePath: string;
  fileName: string;
  caption?: string;
  delivered: boolean;
}

export interface DelegationResult {
  taskId: string;
  sessionId?: string;
  targetBotId: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  summary?: string;
  response?: string;
  artifacts?: DelegationArtifactInfo[];
  durationMs?: number;
  requestedModel?: string;
  actualModel?: string;
  fallbackReason?: string;
  error?: string;
}

export interface ActiveDelegationSummary {
  taskId: string;
  sourceBotId: string;
  targetBotId: string;
  mode: 'sync' | 'async';
  startedAt: number;
  callChain: string[];
}

export interface DelegationTopologyGraph {
  bots: Array<{
    id: string;
    name: string;
    description: string;
    delegation: BotDelegationConfig;
  }>;
  edges: Array<{ from: string; to: string }>;
  active: ActiveDelegationSummary[];
  pendingInteractions: Array<{
    interactionId: string;
    kind: 'approval' | 'question';
    botId: string;
    delegatedByBotId?: string;
    taskId?: string;
    title: string;
    summary?: string;
    createdAt: number;
  }>;
}

export interface DelegationCoordinatorOptions {
  customHome?: string;
  runtimePool: BotRuntimePool;
  sessionStore: SessionStore;
  channelManager: ChannelManager;
  interactionBridge?: InteractionBridge;
  modelRouter?: ModelRouter;
  drainer?: GatewayDrainer;
  onEvent?: (evt: { type: string; data: unknown }) => void;
  onAsyncCompleted?: (payload: {
    request: DelegationRequest;
    result: DelegationResult;
  }) => Promise<void> | void;
  onLog?: (msg: string) => void;
}

export class DelegationPolicyError extends Error {
  readonly statusCode: 400 | 403 | 404 | 409 | 503;
  readonly code: string;

  constructor(message: string, statusCode: 400 | 403 | 404 | 409 | 503, code: string) {
    super(message);
    this.name = 'DelegationPolicyError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface ActiveDelegationEntry {
  taskId: string;
  sourceBotId: string;
  targetBotId: string;
  mode: 'sync' | 'async';
  startedAt: number;
  callChain: string[];
  abortController: AbortController;
  cancelled: boolean;
  cancelEventEmitted: boolean;
  client: AcpClient | null;
  sessionId?: string;
  originAdapter: ChannelAdapter | null;
}

function rejectPermissionOutcome(
  params: AcpRequestPermissionParams,
): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  const firstReject = params.options.find((o) => o.kind.startsWith('reject'));
  return firstReject
    ? { outcome: { outcome: 'selected', optionId: firstReject.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}

function readConfigValue(options: AcpConfigOption[] | undefined, id: string): string | undefined {
  return options?.find((o) => o.id === id)?.currentValue;
}

async function applySessionConfig(
  client: AcpClient,
  sessionId: string,
  initialOptions: AcpConfigOption[] | undefined,
  desired: { model?: string; effort?: string; mode?: string },
): Promise<AcpConfigOption[] | undefined> {
  let configOptions = initialOptions;
  const entries: Array<[string, string | undefined]> = [
    ['model', desired.model],
    ['thought_level', desired.effort],
    ['mode', desired.mode],
  ];

  for (const [configId, value] of entries) {
    if (!value) continue;
    const live = readConfigValue(configOptions, configId);
    if (live === value) continue;
    if (configId === 'mode' && value === 'default' && !live) continue;
    try {
      const res = await client.setConfigOption(sessionId, configId, value);
      if (res.configOptions) configOptions = res.configOptions;
    } catch {
      // Keep existing live option if unsupported by current session
    }
  }
  return configOptions;
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function summarizeText(text: string, maxLen = 200): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1)}…`;
}

function hasRegisterSessionHandlers(
  client: AcpClient,
): client is AcpClient & {
  registerSessionHandlers: AcpClient['registerSessionHandlers'];
} {
  return typeof (client as Partial<AcpClient>).registerSessionHandlers === 'function';
}

export class DelegationCoordinator {
  private readonly active = new Map<string, ActiveDelegationEntry>();
  private readonly activeOutgoing = new Map<string, number>();
  private readonly activeIncoming = new Map<string, number>();
  private readonly activeSessions = new Set<string>();

  constructor(private readonly options: DelegationCoordinatorOptions) {}

  private log(msg: string): void {
    this.options.onLog?.(msg);
  }

  private emit(type: string, data: unknown): void {
    try {
      this.options.onEvent?.({ type, data });
    } catch {
      // Ignore SSE listener errors
    }
  }

  private emitCancelledOnce(entry: ActiveDelegationEntry, data: Record<string, unknown>): void {
    if (entry.cancelEventEmitted) return;
    entry.cancelEventEmitted = true;
    this.emit('delegation_cancelled', data);
  }

  private getRegistry(): BotRegistry {
    return new BotRegistry(this.options.customHome);
  }

  private requireValidBotId(raw: string | undefined, label: string): string {
    const trimmed = raw?.trim() ?? '';
    const parsed = BotIdSchema.safeParse(trimmed);
    if (!parsed.success) {
      throw new DelegationPolicyError(`Invalid ${label}: "${trimmed}"`, 400, 'invalid_bot_id');
    }
    return parsed.data;
  }

  private requireRegisteredBot(raw: string | undefined, label: string): BotConfig {
    const botId = this.requireValidBotId(raw, label);
    const registry = this.getRegistry();
    if (!registry.hasBot(botId)) {
      throw new DelegationPolicyError(`Bot "${botId}" not found`, 404, 'bot_not_found');
    }
    return registry.getBot(botId);
  }

  private resolveOrigin(
    request: DelegationRequest,
    effectiveChain: string[],
  ): {
    adapter: ChannelAdapter | null;
    target: DeliveryTarget | null;
    authorized: boolean;
  } {
    if (!request.originChannelId || !request.originChatId) {
      return { adapter: null, target: null, authorized: false };
    }
    if (request.originChatType !== 'p2p' && request.originChatType !== 'group') {
      return { adapter: null, target: null, authorized: false };
    }
    const adapter = this.options.channelManager.get(request.originChannelId);
    if (!adapter) {
      return { adapter: null, target: null, authorized: false };
    }
    if (!effectiveChain.includes(adapter.botId)) {
      return { adapter: null, target: null, authorized: false };
    }
    const chatType = request.originChatType;
    const target: DeliveryTarget = {
      channelId: request.originChannelId,
      channelType: adapter.type,
      chatId: request.originChatId,
      chatType,
      replyToMessageId: request.originMessageId,
      chatKey:
        request.sourceChatKey?.trim() ||
        `${request.originChannelId}:${chatType}:${request.originChatId}`,
    };
    const authorized = this.verifyOriginOperatorAccess(adapter, target, request.originUserId);
    return { adapter, target, authorized };
  }

  private verifyOriginOperatorAccess(
    adapter: ChannelAdapter,
    target: DeliveryTarget,
    originUserId?: string,
  ): boolean {
    const normalizedUserId = originUserId?.trim();
    if (!normalizedUserId) return false;
    let binding;
    try {
      const bot = this.getRegistry().getBot(adapter.botId);
      binding = bot.channels.find((c) => c.id === adapter.channelId);
    } catch {
      return false;
    }
    if (!binding) return false;
    const access = evaluateInboundPreflightAccess(binding, {
      chatType: target.chatType,
      chatId: target.chatId,
      senderId: normalizedUserId,
      mentionsBot: true,
    });
    return access.allowed;
  }

  private acquireConcurrency(
    sourceBot: BotConfig,
    targetBot: BotConfig,
  ): () => void {
    const outCount = this.activeOutgoing.get(sourceBot.id) ?? 0;
    if (outCount >= sourceBot.delegation.maxConcurrentOutgoing) {
      throw new DelegationPolicyError(
        `Source bot "${sourceBot.id}" exceeded maxConcurrentOutgoing (${sourceBot.delegation.maxConcurrentOutgoing})`,
        409,
        'max_concurrent_outgoing',
      );
    }
    const inCount = this.activeIncoming.get(targetBot.id) ?? 0;
    if (inCount >= targetBot.delegation.maxConcurrentIncoming) {
      throw new DelegationPolicyError(
        `Target bot "${targetBot.id}" exceeded maxConcurrentIncoming (${targetBot.delegation.maxConcurrentIncoming})`,
        409,
        'max_concurrent_incoming',
      );
    }

    this.activeOutgoing.set(sourceBot.id, outCount + 1);
    this.activeIncoming.set(targetBot.id, inCount + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const nextOut = (this.activeOutgoing.get(sourceBot.id) ?? 1) - 1;
      if (nextOut <= 0) this.activeOutgoing.delete(sourceBot.id);
      else this.activeOutgoing.set(sourceBot.id, nextOut);

      const nextIn = (this.activeIncoming.get(targetBot.id) ?? 1) - 1;
      if (nextIn <= 0) this.activeIncoming.delete(targetBot.id);
      else this.activeIncoming.set(targetBot.id, nextIn);
    };
  }

  private buildDelegationExtraSection(params: {
    sourceBot: BotConfig;
    taskId: string;
    callChain: string[];
    mode: 'sync' | 'async';
  }): string {
    return `# Delegation Task Context
You are handling a delegated task inside an isolated bot runtime.
- **Delegated by**: ${params.sourceBot.name} (\`${params.sourceBot.id}\`)
- **Task ID**: \`${params.taskId}\`
- **Call chain**: \`${params.callChain.join(' -> ')}\`
- **Mode**: \`${params.mode}\`

## Isolation & Delivery Protocol
1. Operate strictly within your own bot identity, workspace, and allowed extraDirs; do NOT assume shared state or private memory with the caller bot.
2. Focus directly on completing the delegated task and return a concise, factual final response with key findings or changes.
3. If you produce files or images that should be delivered back to the user, explicitly call \`artifact_send(filePath, caption?)\` with a path inside your own workspace/extraDirs.`;
  }

  async delegate(request: DelegationRequest): Promise<DelegationResult> {
    if (this.options.drainer?.isDraining()) {
      throw new DelegationPolicyError('Gateway is draining', 503, 'draining');
    }

    const sourceBotId = this.requireValidBotId(request.sourceBotId, 'sourceBotId');
    const targetBotId = this.requireValidBotId(request.targetBotId, 'targetBotId');
    const task = request.task?.trim();
    if (!task) {
      throw new DelegationPolicyError(
        'sourceBotId, targetBotId, and task are required',
        400,
        'invalid_request',
      );
    }

    const registry = this.getRegistry();
    if (!registry.hasBot(sourceBotId)) {
      throw new DelegationPolicyError(`Source bot "${sourceBotId}" not found`, 404, 'bot_not_found');
    }
    if (!registry.hasBot(targetBotId)) {
      throw new DelegationPolicyError(`Target bot "${targetBotId}" not found`, 404, 'bot_not_found');
    }
    const sourceBot = registry.getBot(sourceBotId);
    const targetBot = registry.getBot(targetBotId);

    // Fail-closed allowlist guard
    if (!sourceBot.delegation.enabled) {
      throw new DelegationPolicyError(
        `Delegation is disabled for bot "${sourceBotId}"`,
        403,
        'delegation_disabled',
      );
    }
    if (!sourceBot.delegation.allowedTargets.includes(targetBotId)) {
      throw new DelegationPolicyError(
        `Target bot "${targetBotId}" is not in allowedTargets for "${sourceBotId}"`,
        403,
        'target_not_allowed',
      );
    }

    // Cycle & depth guard (enforce minimum maxDepth across entire chain using hop-count semantics).
    // When parentTaskId matches an active delegation on this coordinator, prefer the authoritative
    // server-side callChain so callers cannot truncate upstream hops to bypass cycle/depth checks.
    const activeParent = request.parentTaskId ? this.active.get(request.parentTaskId) : undefined;
    const rawChain = activeParent?.callChain?.length
      ? activeParent.callChain
      : request.callChain?.length
        ? request.callChain
        : [sourceBotId];
    const effectiveChain = rawChain.map((id) => id.trim()).filter(Boolean);
    if (!effectiveChain.includes(sourceBotId)) {
      effectiveChain.push(sourceBotId);
    }
    if (effectiveChain.includes(targetBotId)) {
      throw new DelegationPolicyError(
        `Delegation cycle detected: ${[...effectiveChain, targetBotId].join(' -> ')}`,
        409,
        'cycle_detected',
      );
    }
    let minMaxDepth = sourceBot.delegation.maxDepth;
    for (const chainBotId of effectiveChain) {
      if (chainBotId === sourceBotId) continue;
      try {
        if (registry.hasBot(chainBotId)) {
          minMaxDepth = Math.min(minMaxDepth, registry.getBot(chainBotId).delegation.maxDepth);
        }
      } catch {
        // Ignore invalid/missing bot IDs in chain
      }
    }
    if (effectiveChain.length > minMaxDepth) {
      throw new DelegationPolicyError(
        `Delegation maxDepth (${minMaxDepth}) exceeded for chain ${effectiveChain.join(' -> ')}`,
        409,
        'max_depth_exceeded',
      );
    }

    const callChain = [...effectiveChain, targetBotId];
    const mode: 'sync' | 'async' = request.mode === 'async' ? 'async' : 'sync';
    const timeoutSec =
      request.timeoutSec !== undefined && Number.isFinite(request.timeoutSec) && request.timeoutSec > 0
        ? request.timeoutSec
        : mode === 'async'
          ? sourceBot.delegation.defaultAsyncTimeoutSec
          : sourceBot.delegation.defaultSyncTimeoutSec;
    const timeoutMs = Math.max(1, Math.round(timeoutSec * 1000));

    // Reserve concurrency counters atomically before any async work, with leak-proof cleanup
    const releaseConcurrency = this.acquireConcurrency(sourceBot, targetBot);
    const taskId = `del_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const startedAt = Date.now();
    const {
      adapter: originAdapter,
      target: originTarget,
      authorized: originAuthorized,
    } = this.resolveOrigin(request, effectiveChain);

    let lockedSessionKey: string | null = null;
    const releaseSessionLock = () => {
      if (lockedSessionKey) {
        this.activeSessions.delete(lockedSessionKey);
        lockedSessionKey = null;
      }
    };

    let requestedSessionHint: string | undefined;
    let entry: ActiveDelegationEntry;
    try {
      const sourceStore = this.options.sessionStore.getStore(sourceBotId);
      const explicitSessionId = request.sessionId?.trim();
      if (explicitSessionId) {
        const ownedInDelegations = sourceStore
          .listDelegationSessions(1000)
          .some((s) => s.targetBotId === targetBotId && s.acpSessionId === explicitSessionId);
        const ownedInTasks = sourceStore
          .listTaskRuns({ kind: 'delegation', limit: 1000 })
          .some((t) => t.targetBotId === targetBotId && t.sessionId === explicitSessionId);
        if (!ownedInDelegations && !ownedInTasks) {
          throw new DelegationPolicyError(
            `Delegation session "${explicitSessionId}" is not owned by "${sourceBotId}" for target "${targetBotId}"`,
            403,
            'session_not_owned',
          );
        }
      }

      requestedSessionHint =
        explicitSessionId ||
        (request.continueLatest && request.sourceChatKey
          ? sourceStore.getDelegationSession(request.sourceChatKey, targetBotId)?.acpSessionId
          : undefined);

      if (requestedSessionHint) {
        const candidateKey = `${targetBotId}:${requestedSessionHint}`;
        if (this.activeSessions.has(candidateKey)) {
          throw new DelegationPolicyError(
            `Target session "${requestedSessionHint}" on "${targetBotId}" is currently busy`,
            409,
            'session_busy',
          );
        }
        this.activeSessions.add(candidateKey);
        lockedSessionKey = candidateKey;
      }

      const abortController = new AbortController();
      entry = {
        taskId,
        sourceBotId,
        targetBotId,
        mode,
        startedAt,
        callChain,
        abortController,
        cancelled: false,
        cancelEventEmitted: false,
        client: null,
        sessionId: requestedSessionHint,
        originAdapter: originAuthorized ? originAdapter : null,
      };
      this.active.set(taskId, entry);

      sourceStore.createTaskRun({
        taskId,
        kind: 'delegation',
        status: 'running',
        title: `委派 → ${targetBot.name} (${targetBotId})`,
        sourceChannelId: originAuthorized ? (request.originChannelId ?? null) : null,
        sourceChatId: originAuthorized ? (request.originChatId ?? null) : null,
        parentTaskId: request.parentTaskId ?? null,
        targetBotId,
        sessionId: requestedSessionHint ?? null,
        summary: summarizeText(task, 200),
        startedAt,
      });
    } catch (setupErr) {
      this.active.delete(taskId);
      releaseSessionLock();
      releaseConcurrency();
      throw setupErr;
    }

    this.emit('delegation_started', {
      taskId,
      sourceBotId,
      targetBotId,
      mode,
      callChain,
      startedAt,
    });

    const sourceStore = this.options.sessionStore.getStore(sourceBotId);
    const execute = async (): Promise<DelegationResult> => {
      const runCore = () =>
        this.runDelegationExecution({
          entry,
          request,
          sourceBot,
          targetBot,
          mode,
          timeoutMs,
          originAdapter,
          originTarget,
          originAuthorized,
          acquireSessionLock: (sessionId: string) => {
            const nextKey = `${targetBotId}:${sessionId}`;
            if (lockedSessionKey === nextKey) return;
            if (this.activeSessions.has(nextKey)) {
              throw new DelegationPolicyError(
                `Target session "${sessionId}" on "${targetBotId}" is currently busy`,
                409,
                'session_busy',
              );
            }
            if (lockedSessionKey) {
              this.activeSessions.delete(lockedSessionKey);
            }
            this.activeSessions.add(nextKey);
            lockedSessionKey = nextKey;
          },
        });

      try {
        return this.options.drainer
          ? await this.options.drainer.track(`delegation:${taskId}`, runCore)
          : await runCore();
      } catch (err) {
        const durationMs = Math.max(0, Date.now() - startedAt);
        const errorMsg = err instanceof Error ? err.message : String(err);
        const status: 'cancelled' | 'failed' = entry.cancelled ? 'cancelled' : 'failed';
        const existingStatus = sourceStore.getTaskRun(taskId)?.status;
        if (existingStatus !== 'cancelled') {
          sourceStore.finishTaskRun(taskId, {
            status,
            durationMs,
            errorMessage: errorMsg,
          });
        }
        const failResult: DelegationResult = {
          taskId,
          sessionId: entry.sessionId,
          targetBotId,
          status,
          durationMs,
          error: errorMsg,
        };
        if (status === 'cancelled') {
          this.emitCancelledOnce(entry, {
            taskId,
            sourceBotId,
            targetBotId,
            mode,
            durationMs,
            error: errorMsg,
          });
        } else {
          this.emit('delegation_failed', {
            taskId,
            sourceBotId,
            targetBotId,
            mode,
            durationMs,
            error: errorMsg,
          });
        }
        return failResult;
      } finally {
        this.active.delete(taskId);
        releaseSessionLock();
        releaseConcurrency();
      }
    };

    if (mode === 'async') {
      void execute()
        .then(async (result) => {
          await this.handleAsyncCompletion(
            request,
            targetBot,
            originAdapter,
            originTarget,
            originAuthorized,
            result,
          );
        })
        .catch((err) => {
          this.log(
            `[delegation:${taskId}] unexpected async completion error: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      return {
        taskId,
        sessionId: requestedSessionHint,
        targetBotId,
        status: 'running',
      };
    }

    return await execute();
  }

  private async runDelegationExecution(ctx: {
    entry: ActiveDelegationEntry;
    request: DelegationRequest;
    sourceBot: BotConfig;
    targetBot: BotConfig;
    mode: 'sync' | 'async';
    timeoutMs: number;
    originAdapter: ChannelAdapter | null;
    originTarget: DeliveryTarget | null;
    originAuthorized: boolean;
    acquireSessionLock: (sessionId: string) => void;
  }): Promise<DelegationResult> {
    const {
      entry,
      request,
      sourceBot,
      targetBot,
      mode,
      timeoutMs,
      originAdapter,
      originTarget,
      originAuthorized,
      acquireSessionLock,
    } = ctx;
    const { taskId, startedAt, callChain, abortController } = entry;
    const sourceStore = this.options.sessionStore.getStore(sourceBot.id);
    const targetStore = this.options.sessionStore.getStore(targetBot.id);
    const delegationChatKey = `delegation:${taskId}`;

    let ledgerFinished = false;
    const finishLedgerOnce = (outcome: Parameters<typeof sourceStore.finishTaskRun>[1]) => {
      if (ledgerFinished) return;
      if (entry.cancelled && outcome.status !== 'cancelled') return;
      const existing = sourceStore.getTaskRun(taskId);
      if (existing?.status === 'cancelled') {
        ledgerFinished = true;
        return;
      }
      ledgerFinished = true;
      sourceStore.finishTaskRun(taskId, outcome);
    };

    const selection = this.options.modelRouter
      ? await this.options.modelRouter.resolveInitialModel(targetBot, 'delegation')
      : {
          model:
            targetBot.runtime.entrypointModels?.delegation?.trim() ||
            targetBot.runtime.defaultModel?.trim() ||
            undefined,
          requestedModel:
            targetBot.runtime.entrypointModels?.delegation?.trim() ||
            targetBot.runtime.defaultModel?.trim() ||
            undefined,
          fallbackUsed: false,
          fallbackReason: undefined,
          candidates: [],
        };

    const requestedModel = selection.requestedModel;
    let currentModel = selection.model;
    let fallbackReason = selection.fallbackReason;
    const triedModels: string[] = [];

    sourceStore.updateTaskRun(taskId, {
      requestedModel: requestedModel ?? null,
      actualModel: currentModel ?? null,
      fallbackReason: fallbackReason ?? null,
    });

    const cwd = getBotPaths(targetBot.id, this.options.customHome).workspaceDir;
    const systemPromptAppend = composeSystemPromptAppend(targetBot.id, {
      customHome: this.options.customHome,
      extraSection: this.buildDelegationExtraSection({
        sourceBot,
        taskId,
        callChain,
        mode,
      }),
    });

    const releaseTurn = this.options.runtimePool.acquireTurn(targetBot.id);
    let lastSessionId: string | undefined = entry.sessionId;
    let actualModel: string | undefined = currentModel;
    let totalToolCalls = 0;

    try {
      const client = await this.options.runtimePool.getClient(targetBot.id);
      entry.client = client;
      const mcpServers = this.options.runtimePool.buildMcpServers(
        targetBot.id,
        delegationChatKey,
        {
          callChain,
          parentTaskId: taskId,
          ...(originAuthorized && originTarget
            ? {
                originChannelId: originTarget.channelId,
                originChatId: originTarget.chatId,
                originChatType: originTarget.chatType,
                originUserId: request.originUserId?.trim() || undefined,
              }
            : {}),
        },
      );
      const effectiveMode = targetBot.runtime.defaultMode;
      const effectiveEffort = targetBot.runtime.defaultEffort;

      const attribution: InteractionAttribution = {
        sourceBotId: targetBot.id,
        delegatedByBotId: sourceBot.id,
        taskId,
        label: `来自委派任务 · ${targetBot.name} (${targetBot.id})`,
      };

      const canProxyInteractions = Boolean(
        this.options.interactionBridge &&
          originAdapter &&
          originTarget &&
          originAuthorized,
      );

      let attempt = 0;
      while (true) {
        if (entry.cancelled || abortController.signal.aborted) {
          throw createAbortError('Delegation cancelled');
        }
        attempt += 1;

        if (currentModel && !triedModels.includes(currentModel)) {
          triedModels.push(currentModel);
        }

        let sessionId = '';
        let responseText = '';
        let toolCallsCount = 0;
        const seenToolCallIds = new Set<string>();
        let hasOutputOrSideEffect = false;
        let timedOut = false;

        const onUpdate = (evt: AcpStreamEvent) => {
          if (!sessionId || evt.sessionId !== sessionId) return;
          this.options.runtimePool.touch(targetBot.id);
          if (evt.type === 'text_delta' && evt.text) {
            hasOutputOrSideEffect = true;
            responseText += evt.text;
          } else if (evt.type === 'tool_call') {
            hasOutputOrSideEffect = true;
            if (evt.toolCallId) {
              if (!seenToolCallIds.has(evt.toolCallId)) {
                seenToolCallIds.add(evt.toolCallId);
                toolCallsCount += 1;
              }
            } else {
              toolCallsCount += 1;
            }
          } else if (evt.type === 'tool_call_update') {
            hasOutputOrSideEffect = true;
            if (evt.toolCallId && !seenToolCallIds.has(evt.toolCallId)) {
              seenToolCallIds.add(evt.toolCallId);
              toolCallsCount += 1;
            }
          }
        };

        client.on('session_update', onUpdate);
        let disposeHandlers: (() => void) | null = null;
        let timeoutHandle: NodeJS.Timeout | null = null;
        let abortListener: (() => void) | null = null;

        try {
          const deadlineAt = startedAt + timeoutMs;
          const session = await this.resolveOrCreateSession({
            client,
            sourceStore,
            request,
            targetBotId: targetBot.id,
            cwd,
            mcpServers,
            systemPromptAppend,
            allowReuse: attempt === 1,
          });
          sessionId = session.sessionId;
          acquireSessionLock(sessionId);
          lastSessionId = sessionId;
          entry.sessionId = sessionId;

          if (entry.cancelled || abortController.signal.aborted) {
            throw createAbortError('Delegation cancelled');
          }

          if (request.sourceChatKey) {
            sourceStore.upsertDelegationSession({
              sourceChatKey: request.sourceChatKey,
              targetBotId: targetBot.id,
              acpSessionId: sessionId,
              lastTaskId: taskId,
            });
          }

          sourceStore.updateTaskRun(taskId, {
            sessionId,
            actualModel: currentModel ?? null,
            fallbackReason: fallbackReason ?? null,
          });

          const onPermission: PermissionHandler = async (params: AcpRequestPermissionParams) => {
            const evalResult = evaluateApprovalPolicy(
              targetBot.runtime.approvalPolicy,
              params,
              effectiveMode,
            );
            if (evalResult.autoApprove && evalResult.chosenOptionId) {
              return { outcome: { outcome: 'selected', optionId: evalResult.chosenOptionId } };
            }
            if (canProxyInteractions && this.options.interactionBridge && originAdapter && originTarget) {
              return await this.options.interactionBridge.requestApproval({
                botId: originAdapter.botId,
                sessionId,
                adapter: originAdapter,
                target: originTarget,
                params,
                attribution,
                allowedOperatorId: request.originUserId?.trim() || undefined,
                signal: abortController.signal,
              });
            }
            return rejectPermissionOutcome(params);
          };

          const onQuestion: QuestionHandler = async (
            _method: string,
            params: AcpQuestionParams,
          ) => {
            if (canProxyInteractions && this.options.interactionBridge && originAdapter && originTarget) {
              return await this.options.interactionBridge.requestQuestion({
                botId: originAdapter.botId,
                sessionId,
                adapter: originAdapter,
                target: originTarget,
                params,
                attribution,
                allowedOperatorId: request.originUserId?.trim() || undefined,
                signal: abortController.signal,
              });
            }
            return { action: 'cancel' };
          };

          if (hasRegisterSessionHandlers(client)) {
            disposeHandlers = client.registerSessionHandlers(sessionId, {
              onPermission,
              onQuestion,
            });
          }

          const updatedOpts = await applySessionConfig(client, sessionId, session.configOptions, {
            model: currentModel,
            effort: effectiveEffort,
            mode: effectiveMode,
          });
          actualModel = readConfigValue(updatedOpts, 'model') ?? currentModel;
          sourceStore.updateTaskRun(taskId, { actualModel: actualModel ?? null });

          if (entry.cancelled || abortController.signal.aborted) {
            throw createAbortError('Delegation cancelled');
          }

          const remainingMs = deadlineAt - Date.now();
          if (remainingMs <= 0) {
            timedOut = true;
            void client.cancel(sessionId).catch(() => undefined);
            this.options.interactionBridge?.cancelTaskInteractions(
              taskId,
              originAdapter ?? undefined,
              '委派任务已超时',
            );
            throw new Error(`Delegation timed out after ${Math.round(timeoutMs / 1000)}s`);
          }

          const promptPromise = client.prompt(
            sessionId,
            [{ type: 'text', text: request.task }],
            remainingMs,
          );
          void promptPromise.catch(() => undefined);

          const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              timedOut = true;
              void client.cancel(sessionId).catch(() => undefined);
              this.options.interactionBridge?.cancelTaskInteractions(
                taskId,
                originAdapter ?? undefined,
                '委派任务已超时',
              );
              reject(new Error(`Delegation timed out after ${Math.round(timeoutMs / 1000)}s`));
            }, remainingMs);
            timeoutHandle.unref?.();
          });

          const abortPromise = new Promise<never>((_, reject) => {
            abortListener = () => {
              void client.cancel(sessionId).catch(() => undefined);
              this.options.interactionBridge?.cancelTaskInteractions(
                taskId,
                originAdapter ?? undefined,
                '委派任务已取消',
              );
              reject(createAbortError('Delegation cancelled'));
            };
            if (abortController.signal.aborted) {
              abortListener();
            } else {
              abortController.signal.addEventListener('abort', abortListener, { once: true });
            }
          });

          await Promise.race([promptPromise, timeoutPromise, abortPromise]);
          totalToolCalls += toolCallsCount;

          if (entry.cancelled || abortController.signal.aborted) {
            throw createAbortError('Delegation cancelled');
          }

          const artifacts = await this.collectAndDeliverArtifacts({
            targetBot,
            targetStore,
            delegationChatKey,
            originAdapter: originAuthorized ? originAdapter : null,
            originTarget: originAuthorized ? originTarget : null,
          });

          const durationMs = Math.max(0, Date.now() - startedAt);
          if (entry.cancelled || abortController.signal.aborted) {
            throw createAbortError('Delegation cancelled');
          }
          const summary = summarizeText(responseText || (artifacts.length > 0 ? `已产出 ${artifacts.length} 个文件` : '任务已完成'), 240);

          finishLedgerOnce({
            status: 'succeeded',
            durationMs,
            actualModel: actualModel ?? null,
            fallbackReason: fallbackReason ?? null,
            toolCallsCount: totalToolCalls,
            summary,
          });

          const result: DelegationResult = {
            taskId,
            sessionId,
            targetBotId: targetBot.id,
            status: 'succeeded',
            summary,
            response: responseText,
            artifacts,
            durationMs,
            requestedModel,
            actualModel,
            fallbackReason,
          };

          this.emit('delegation_completed', {
            taskId,
            sourceBotId: sourceBot.id,
            targetBotId: targetBot.id,
            mode,
            sessionId,
            durationMs,
            actualModel,
            fallbackReason,
            artifactCount: artifacts.length,
          });

          return result;
        } catch (err) {
          totalToolCalls += toolCallsCount;
          if (entry.cancelled || abortController.signal.aborted) {
            const durationMs = Math.max(0, Date.now() - startedAt);
            const errorMsg = err instanceof Error ? err.message : 'Delegation cancelled';
            finishLedgerOnce({
              status: 'cancelled',
              durationMs,
              actualModel: actualModel ?? null,
              fallbackReason: fallbackReason ?? null,
              toolCallsCount: totalToolCalls,
              errorMessage: errorMsg,
            });
            this.emitCancelledOnce(entry, {
              taskId,
              sourceBotId: sourceBot.id,
              targetBotId: targetBot.id,
              mode,
              durationMs,
            });
            return {
              taskId,
              sessionId: lastSessionId,
              targetBotId: targetBot.id,
              status: 'cancelled',
              durationMs,
              requestedModel,
              actualModel,
              fallbackReason,
              error: errorMsg,
            };
          }

          if (!timedOut && !hasOutputOrSideEffect && this.options.modelRouter) {
            const next = this.options.modelRouter.selectNextFallback(targetBot, triedModels, err);
            if (next) {
              this.log(
                `[delegation:${taskId}] falling back from ${currentModel ?? 'default'} to ${next.nextModel}: ${next.reason}`,
              );
              currentModel = next.nextModel;
              actualModel = next.nextModel;
              fallbackReason = next.reason;
              sourceStore.updateTaskRun(taskId, {
                actualModel: currentModel,
                fallbackReason,
              });
              continue;
            }
          }

          const durationMs = Math.max(0, Date.now() - startedAt);
          const errorMsg = err instanceof Error ? err.message : String(err);
          finishLedgerOnce({
            status: 'failed',
            durationMs,
            actualModel: actualModel ?? null,
            fallbackReason: fallbackReason ?? null,
            toolCallsCount: totalToolCalls,
            errorMessage: errorMsg,
          });
          this.emit('delegation_failed', {
            taskId,
            sourceBotId: sourceBot.id,
            targetBotId: targetBot.id,
            mode,
            durationMs,
            error: errorMsg,
          });
          return {
            taskId,
            sessionId: lastSessionId,
            targetBotId: targetBot.id,
            status: 'failed',
            durationMs,
            requestedModel,
            actualModel,
            fallbackReason,
            error: errorMsg,
          };
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (abortListener) {
            abortController.signal.removeEventListener('abort', abortListener);
          }
          client.off('session_update', onUpdate);
          if (disposeHandlers) {
            disposeHandlers();
            disposeHandlers = null;
          }
        }
      }
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const isCancelled = entry.cancelled || abortController.signal.aborted;
      const errorMsg = err instanceof Error ? err.message : String(err);
      finishLedgerOnce({
        status: isCancelled ? 'cancelled' : 'failed',
        durationMs,
        actualModel: actualModel ?? null,
        fallbackReason: fallbackReason ?? null,
        toolCallsCount: totalToolCalls,
        errorMessage: errorMsg,
      });
      if (isCancelled) {
        this.emitCancelledOnce(entry, {
          taskId,
          sourceBotId: sourceBot.id,
          targetBotId: targetBot.id,
          mode,
          durationMs,
          error: errorMsg,
        });
      } else {
        this.emit('delegation_failed', {
          taskId,
          sourceBotId: sourceBot.id,
          targetBotId: targetBot.id,
          mode,
          durationMs,
          error: errorMsg,
        });
      }
      return {
        taskId,
        sessionId: lastSessionId,
        targetBotId: targetBot.id,
        status: isCancelled ? 'cancelled' : 'failed',
        durationMs,
        requestedModel,
        actualModel,
        fallbackReason,
        error: errorMsg,
      };
    } finally {
      this.options.interactionBridge?.cancelTaskInteractions(
        taskId,
        originAdapter ?? undefined,
        '委派任务已结束',
      );
      releaseTurn();
    }
  }

  private async resolveOrCreateSession(params: {
    client: AcpClient;
    sourceStore: ReturnType<SessionStore['getStore']>;
    request: DelegationRequest;
    targetBotId: string;
    cwd: string;
    mcpServers: ReturnType<BotRuntimePool['buildMcpServers']>;
    systemPromptAppend: string;
    allowReuse: boolean;
  }) {
    const {
      client,
      sourceStore,
      request,
      targetBotId,
      cwd,
      mcpServers,
      systemPromptAppend,
      allowReuse,
    } = params;

    if (allowReuse) {
      const explicitSessionId = request.sessionId?.trim();
      if (explicitSessionId) {
        try {
          return await client.loadSession(explicitSessionId, cwd, mcpServers);
        } catch (err) {
          this.log(
            `[delegation:${targetBotId}] loadSession(${explicitSessionId}) failed, creating new session: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (request.continueLatest && request.sourceChatKey) {
        const saved = sourceStore.getDelegationSession(request.sourceChatKey, targetBotId);
        if (saved?.acpSessionId) {
          try {
            return await client.loadSession(saved.acpSessionId, cwd, mcpServers);
          } catch (err) {
            this.log(
              `[delegation:${targetBotId}] continueLatest loadSession(${saved.acpSessionId}) failed, creating new session: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }

    return await client.newSession({
      cwd,
      mcpServers,
      _meta: {
        antigravity: {
          systemPrompt: {
            append: systemPromptAppend,
          },
        },
      },
    });
  }

  private async collectAndDeliverArtifacts(params: {
    targetBot: BotConfig;
    targetStore: ReturnType<SessionStore['getStore']>;
    delegationChatKey: string;
    originAdapter: ChannelAdapter | null;
    originTarget: DeliveryTarget | null;
  }): Promise<DelegationArtifactInfo[]> {
    const { targetBot, targetStore, delegationChatKey, originAdapter, originTarget } = params;
    const queued = targetStore.claimPendingOutboundArtifacts(delegationChatKey);
    if (queued.length === 0) return [];

    const results: DelegationArtifactInfo[] = [];
    for (const item of queued) {
      let safePath: string;
      try {
        safePath = validateArtifactPath(targetBot.id, item.filePath, this.options.customHome);
      } catch (err) {
        this.log(
          `[delegation:${targetBot.id}] rejected artifact "${item.filePath}": ${err instanceof Error ? err.message : String(err)}`,
        );
        results.push({
          filePath: item.filePath,
          fileName: basename(item.filePath),
          caption: item.caption ?? undefined,
          delivered: false,
        });
        continue;
      }

      const fileName = basename(safePath);
      const caption = item.caption?.trim()
        ? `[${targetBot.name}] ${item.caption.trim()}`
        : `[${targetBot.name}]`;
      const detectedFormat = detectImageFormatFromFile(safePath);
      const artifactKind: 'image' | 'file' =
        detectedFormat && isFeishuUploadableImageMime(detectedFormat.mimeType) ? 'image' : 'file';
      const artifact: OutboundArtifact = {
        filePath: safePath,
        fileName,
        kind: artifactKind,
        caption,
      };

      let delivered = false;
      if (originAdapter && originTarget) {
        try {
          await originAdapter.sendArtifact(originTarget, artifact);
          delivered = true;
        } catch (err) {
          this.log(
            `[delegation:${targetBot.id}] failed to deliver artifact "${fileName}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      results.push({
        filePath: safePath,
        fileName,
        caption,
        delivered,
      });
    }

    return results;
  }

  private async handleAsyncCompletion(
    request: DelegationRequest,
    targetBot: BotConfig,
    originAdapter: ChannelAdapter | null,
    originTarget: DeliveryTarget | null,
    originAuthorized: boolean,
    result: DelegationResult,
  ): Promise<void> {
    if (originAuthorized && originAdapter && originTarget) {
      const icon =
        result.status === 'succeeded' ? '✅' : result.status === 'cancelled' ? '🛑' : '❌';
      const statusLabel =
        result.status === 'succeeded' ? '完成' : result.status === 'cancelled' ? '已取消' : '失败';
      const title = `${icon} 委派${statusLabel} · ${targetBot.name} (${targetBot.id})`;
      const lines = [
        `- **任务 ID**: \`${result.taskId}\``,
        result.durationMs !== undefined ? `- **耗时**: ${formatDurationMs(result.durationMs)}` : '',
        result.actualModel
          ? `- **模型**: \`${result.actualModel}\`${result.fallbackReason ? `（已降级：${result.fallbackReason}）` : ''}`
          : '',
        result.artifacts && result.artifacts.length > 0
          ? `- **产物**: ${result.artifacts.filter((a) => a.delivered).length}/${result.artifacts.length} 已送达`
          : '',
      ].filter(Boolean);

      const body =
        result.status === 'succeeded'
          ? (result.response?.trim() || result.summary || '任务已完成').slice(0, 3500)
          : result.error || result.summary || statusLabel;
      const markdown = `${lines.join('\n')}\n\n${body}`;

      try {
        await originAdapter.sendStatusCard(originTarget, title, markdown);
      } catch {
        try {
          await originAdapter.sendText(originTarget, `${title}\n${markdown}`);
        } catch (err) {
          this.log(
            `[delegation:${result.taskId}] failed to send async completion notice: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    if (this.options.onAsyncCompleted) {
      try {
        await this.options.onAsyncCompleted({ request, result });
      } catch (err) {
        this.log(
          `[delegation:${result.taskId}] onAsyncCompleted hook failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ── Management APIs ──────────────────────────────────────────────────────

  listAllowedTargets(sourceBotId: string): DelegationTargetSummary[] {
    const sourceBot = this.requireRegisteredBot(sourceBotId, 'sourceBotId');
    if (!sourceBot.delegation.enabled || sourceBot.delegation.allowedTargets.length === 0) {
      return [];
    }
    const registry = this.getRegistry();
    const statusMap = new Map(
      this.options.runtimePool.getPoolStatus().map((entry) => [entry.botId, entry]),
    );
    const out: DelegationTargetSummary[] = [];
    for (const targetId of sourceBot.delegation.allowedTargets) {
      try {
        const target = registry.getBot(targetId);
        const status = statusMap.get(targetId);
        out.push({
          id: target.id,
          name: target.name,
          description: target.description,
          running: status?.running ?? false,
          activeTurns: status?.activeTurns ?? 0,
        });
      } catch {
        // Skip deleted/missing target bot references
      }
    }
    return out;
  }

  getTaskStatus(sourceBotId: string, taskId: string): TaskRunRecord | null {
    const bot = this.requireRegisteredBot(sourceBotId, 'sourceBotId');
    return this.options.sessionStore.getStore(bot.id).getTaskRun(taskId);
  }

  async cancelTask(botId: string, taskId: string): Promise<boolean> {
    const validBotId = this.requireValidBotId(botId, 'botId');
    const entry = this.active.get(taskId);
    if (entry && (entry.sourceBotId === validBotId || entry.targetBotId === validBotId)) {
      entry.cancelled = true;
      entry.abortController.abort(createAbortError('Delegation cancelled by request'));
      if (entry.client && entry.sessionId) {
        void entry.client.cancel(entry.sessionId).catch(() => undefined);
      }
      this.options.interactionBridge?.cancelTaskInteractions(
        taskId,
        entry.originAdapter ?? undefined,
        '委派任务已取消',
      );
      const sourceStore = this.options.sessionStore.getStore(entry.sourceBotId);
      const durationMs = Math.max(0, Date.now() - entry.startedAt);
      sourceStore.finishTaskRun(taskId, {
        status: 'cancelled',
        durationMs,
        errorMessage: 'Cancelled by user',
      });
      this.emitCancelledOnce(entry, {
        taskId,
        sourceBotId: entry.sourceBotId,
        targetBotId: entry.targetBotId,
        mode: entry.mode,
        durationMs,
      });
      return true;
    }

    if (!this.getRegistry().hasBot(validBotId)) {
      return false;
    }
    const store = this.options.sessionStore.getStore(validBotId);
    const existing = store.getTaskRun(taskId);
    if (
      !existing ||
      existing.kind !== 'delegation' ||
      (existing.status !== 'running' && existing.status !== 'queued')
    ) {
      return false;
    }
    store.finishTaskRun(taskId, {
      status: 'cancelled',
      errorMessage: 'Cancelled by user',
    });
    this.options.interactionBridge?.cancelTaskInteractions(taskId, undefined, '委派任务已取消');
    this.emit('delegation_cancelled', {
      taskId,
      sourceBotId: existing.botId,
      targetBotId: existing.targetBotId,
    });
    return true;
  }

  listActiveDelegations(): ActiveDelegationSummary[] {
    return Array.from(this.active.values())
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((entry) => ({
        taskId: entry.taskId,
        sourceBotId: entry.sourceBotId,
        targetBotId: entry.targetBotId,
        mode: entry.mode,
        startedAt: entry.startedAt,
        callChain: [...entry.callChain],
      }));
  }

  getTopologyGraph(): DelegationTopologyGraph {
    const bots = this.getRegistry().listBots();
    const edges: Array<{ from: string; to: string }> = [];
    for (const bot of bots) {
      if (!bot.delegation.enabled) continue;
      for (const targetId of bot.delegation.allowedTargets) {
        edges.push({ from: bot.id, to: targetId });
      }
    }

    const pendingInteractions = (this.options.interactionBridge?.listPending() ?? []).map((p) => {
      const title =
        p.kind === 'approval'
          ? (p.prompt as ApprovalPrompt).toolTitle
          : (p.prompt as QuestionPrompt).title;
      const summary =
        p.kind === 'approval'
          ? (p.prompt as ApprovalPrompt).inputSummary
          : (p.prompt as QuestionPrompt).prompt;
      return {
        interactionId: p.requestId,
        kind: p.kind,
        botId: p.attribution?.sourceBotId ?? p.botId,
        delegatedByBotId: p.attribution?.delegatedByBotId,
        taskId: p.attribution?.taskId,
        title,
        summary,
        createdAt: p.createdAt,
      };
    });

    return {
      bots: bots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        description: bot.description,
        delegation: bot.delegation,
      })),
      edges,
      active: this.listActiveDelegations(),
      pendingInteractions,
    };
  }
}
