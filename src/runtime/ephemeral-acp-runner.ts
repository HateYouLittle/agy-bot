import { BotRegistry } from '../bots/bot-registry.js';
import { getBotPaths } from '../config/paths.js';
import type { BotConfig } from '../config/schema.js';
import { evaluateApprovalPolicy } from '../semantic/approval-policy.js';
import type { AcpClient, PermissionHandler, QuestionHandler } from './acp-client.js';
import type {
  AcpConfigOption,
  AcpQuestionParams,
  AcpRequestPermissionParams,
  AcpStreamEvent,
} from './acp-protocol.js';
import type { BotRuntimePool } from './bot-runtime-pool.js';
import type { EntrypointKind, ModelRouter } from './model-router.js';
import { composeSystemPromptAppend } from './prompt-composer.js';

export interface EphemeralAcpPromptOptions {
  botId: string;
  prompt: string;
  pool: BotRuntimePool;
  entrypoint?: EntrypointKind;
  model?: string;
  effort?: string;
  mode?: string;
  extraSection?: string;
  activeTurnChatKey?: string;
  modelRouter?: ModelRouter;
  customHome?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (evt: AcpStreamEvent) => void;
  onFallback?: (info: { fromModel?: string; toModel: string; reason: string }) => void;
  /** Optional dependency injection seams for isolated unit testing. */
  loadBot?: (botId: string) => BotConfig;
  getCwd?: (botId: string) => string;
  composeSystemPrompt?: (
    botId: string,
    opts?: { customHome?: string; extraSection?: string },
  ) => string;
}

export interface EphemeralAcpPromptResult {
  text: string;
  toolCallsCount: number;
  durationMs: number;
  requestedModel?: string;
  actualModel?: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  sessionId: string;
  conversationId: string;
  stopReason?: string;
}

interface SessionNonInteractiveHandlers {
  permission: PermissionHandler;
  question: QuestionHandler;
}

interface ClientHandlerRegistry {
  installed: boolean;
  sessions: Map<string, SessionNonInteractiveHandlers>;
}

const legacyClientRegistries = new WeakMap<AcpClient, ClientHandlerRegistry>();

function hasRegisterSessionHandlers(
  client: AcpClient,
): client is AcpClient & {
  registerSessionHandlers: AcpClient['registerSessionHandlers'];
} {
  return typeof (client as Partial<AcpClient>).registerSessionHandlers === 'function';
}

function ensureLegacyClientRegistry(client: AcpClient): ClientHandlerRegistry {
  let registry = legacyClientRegistries.get(client);
  if (!registry) {
    registry = { installed: false, sessions: new Map() };
    legacyClientRegistries.set(client, registry);
  }
  if (!registry.installed) {
    const activeRegistry = registry;
    client.setPermissionHandler(async (params: AcpRequestPermissionParams) => {
      const handler = activeRegistry.sessions.get(params.sessionId);
      if (handler) {
        return await handler.permission(params);
      }
      return rejectPermissionOutcome(params);
    });
    client.setQuestionHandler(async (method: string, params: AcpQuestionParams) => {
      const handler = activeRegistry.sessions.get(params.sessionId);
      if (handler) {
        return await handler.question(method, params);
      }
      return { action: 'cancel' };
    });
    registry.installed = true;
  }
  return registry;
}

function rejectPermissionOutcome(
  params: AcpRequestPermissionParams,
): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  const firstReject = params.options.find((o) => o.kind.startsWith('reject'));
  return firstReject
    ? { outcome: { outcome: 'selected', optionId: firstReject.optionId } }
    : { outcome: { outcome: 'cancelled' } };
}

function createNonInteractivePermissionHandler(
  bot: BotConfig,
  effectiveMode?: string,
): PermissionHandler {
  return async (params: AcpRequestPermissionParams) => {
    const decision = evaluateApprovalPolicy(
      bot.runtime.approvalPolicy,
      params,
      effectiveMode ?? bot.runtime.defaultMode,
    );
    if (decision.autoApprove && decision.chosenOptionId) {
      return { outcome: { outcome: 'selected', optionId: decision.chosenOptionId } };
    }
    return rejectPermissionOutcome(params);
  };
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Ephemeral ACP prompt aborted');
  err.name = 'AbortError';
  return err;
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
      // keep existing live option if unsupported by current session
    }
  }
  return configOptions;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export async function runEphemeralAcpPrompt(
  options: EphemeralAcpPromptOptions,
): Promise<EphemeralAcpPromptResult> {
  if (options.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  const startedAt = Date.now();
  const entrypoint: EntrypointKind = options.entrypoint ?? 'cron';
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const bot = options.loadBot
    ? options.loadBot(options.botId)
    : new BotRegistry(options.customHome).getBot(options.botId);
  const cwd = options.getCwd
    ? options.getCwd(options.botId)
    : getBotPaths(options.botId, options.customHome).workspaceDir;
  const systemPromptAppend = options.composeSystemPrompt
    ? options.composeSystemPrompt(options.botId, {
        customHome: options.customHome,
        extraSection: options.extraSection,
      })
    : composeSystemPromptAppend(options.botId, {
        customHome: options.customHome,
        extraSection: options.extraSection,
      });

  const effectiveMode = options.mode ?? bot.runtime.defaultMode;
  const effectiveEffort = options.effort ?? bot.runtime.defaultEffort;

  const selection = options.modelRouter
    ? await options.modelRouter.resolveInitialModel(bot, entrypoint, options.model)
    : {
        model:
          options.model?.trim() ||
          bot.runtime.entrypointModels?.[entrypoint]?.trim() ||
          bot.runtime.defaultModel?.trim() ||
          undefined,
        requestedModel:
          options.model?.trim() ||
          bot.runtime.entrypointModels?.[entrypoint]?.trim() ||
          bot.runtime.defaultModel?.trim() ||
          undefined,
        fallbackUsed: false,
        fallbackReason: undefined,
        candidates: [],
      };

  const requestedModel = selection.requestedModel;
  let currentModel = selection.model;
  let fallbackUsed = selection.fallbackUsed;
  let fallbackReason = selection.fallbackReason;
  const triedModels: string[] = [];

  const releaseTurn = options.pool.acquireTurn(options.botId);
  try {
    const client = await options.pool.getClient(options.botId);
    const mcpServers = options.pool.buildMcpServers(options.botId, options.activeTurnChatKey);
    const permissionHandler = createNonInteractivePermissionHandler(bot, effectiveMode);
    const questionHandler: QuestionHandler = async () => ({ action: 'cancel' });
    let timedOut = false;

    while (true) {
      if (options.signal?.aborted) {
        throw createAbortError(options.signal);
      }
      if (timedOut || Date.now() - startedAt >= timeoutMs) {
        timedOut = true;
        throw new Error(`Ephemeral ACP prompt timed out after ${timeoutMs}ms`);
      }

      if (currentModel && !triedModels.includes(currentModel)) {
        triedModels.push(currentModel);
      }

      let sessionId = '';
      let text = '';
      let toolCallsCount = 0;
      const seenToolCallIds = new Set<string>();
      let hasOutputOrSideEffect = false;

      const onUpdate = (evt: AcpStreamEvent) => {
        if (!sessionId || evt.sessionId !== sessionId) return;
        options.pool.touch(options.botId);
        if (evt.type === 'text_delta' && evt.text) {
          hasOutputOrSideEffect = true;
          text += evt.text;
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
        }
        options.onEvent?.(evt);
      };

      client.on('session_update', onUpdate);
      let abortListener: (() => void) | null = null;
      let timeoutHandle: NodeJS.Timeout | null = null;
      let disposeHandlers: (() => void) | null = null;

      try {
        const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
        const guardTargets: Array<Promise<never>> = [];

        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            if (sessionId) {
              void client.cancel(sessionId).catch(() => undefined);
            }
            reject(new Error(`Ephemeral ACP prompt timed out after ${timeoutMs}ms`));
          }, remainingMs);
          timeoutHandle.unref?.();
        });
        guardTargets.push(timeoutPromise);

        if (options.signal) {
          const signal = options.signal;
          const abortPromise = new Promise<never>((_, reject) => {
            abortListener = () => {
              if (sessionId) {
                void client.cancel(sessionId).catch(() => undefined);
              }
              reject(createAbortError(signal));
            };
            if (signal.aborted) {
              abortListener();
            } else {
              signal.addEventListener('abort', abortListener, { once: true });
            }
          });
          guardTargets.push(abortPromise);
        }

        const newSessionPromise = client.newSession({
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
        void newSessionPromise.catch(() => undefined);
        const session = await Promise.race([newSessionPromise, ...guardTargets]);
        sessionId = session.sessionId;
        if (hasRegisterSessionHandlers(client)) {
          disposeHandlers = client.registerSessionHandlers(sessionId, {
            onPermission: permissionHandler,
            onQuestion: questionHandler,
          });
        } else {
          const registry = ensureLegacyClientRegistry(client);
          registry.sessions.set(sessionId, {
            permission: permissionHandler,
            question: questionHandler,
          });
          disposeHandlers = () => {
            registry.sessions.delete(sessionId);
          };
        }

        const updatedOpts = await applySessionConfig(client, sessionId, session.configOptions, {
          model: currentModel,
          effort: effectiveEffort,
          mode: effectiveMode,
        });
        const actualModel = readConfigValue(updatedOpts, 'model') ?? currentModel;

        if (options.signal?.aborted) {
          throw createAbortError(options.signal);
        }
        if (timedOut || Date.now() - startedAt >= timeoutMs) {
          timedOut = true;
          throw new Error(`Ephemeral ACP prompt timed out after ${timeoutMs}ms`);
        }

        const promptRemainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
        const promptPromise = client.prompt(
          sessionId,
          [{ type: 'text', text: options.prompt }],
          promptRemainingMs,
        );
        // Prevent unhandledRejection if timeout/abort wins the race and promptPromise rejects later
        void promptPromise.catch(() => undefined);

        const response = await Promise.race([promptPromise, ...guardTargets]);
        const durationMs = Math.max(0, Date.now() - startedAt);
        return {
          text,
          toolCallsCount,
          durationMs,
          requestedModel,
          actualModel,
          fallbackUsed,
          fallbackReason,
          sessionId,
          conversationId: sessionId,
          stopReason: typeof response?.stopReason === 'string' ? response.stopReason : undefined,
        };
      } catch (err) {
        if (options.signal?.aborted || timedOut || Date.now() - startedAt >= timeoutMs) {
          throw err;
        }
        if (!hasOutputOrSideEffect && options.modelRouter) {
          const next = options.modelRouter.selectNextFallback(bot, triedModels, err);
          if (next) {
            const fromModel = currentModel;
            currentModel = next.nextModel;
            fallbackUsed = true;
            fallbackReason = next.reason;
            options.onFallback?.({
              fromModel,
              toModel: next.nextModel,
              reason: next.reason,
            });
            continue;
          }
        }
        throw err;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (abortListener && options.signal) {
          options.signal.removeEventListener('abort', abortListener);
        }
        client.off('session_update', onUpdate);
        if (disposeHandlers) {
          disposeHandlers();
          disposeHandlers = null;
        }
      }
    }
  } finally {
    releaseTurn();
  }
}
