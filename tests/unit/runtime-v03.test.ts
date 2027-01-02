import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BotConfigSchema,
  GlobalConfigSchema,
  WebhookEndpointSchema,
  type BotConfig,
} from '../../src/config/schema.js';
import type { AcpClient, PermissionHandler, QuestionHandler } from '../../src/runtime/acp-client.js';
import type {
  AcpConfigOption,
  AcpQuestionParams,
  AcpRequestPermissionParams,
  AcpStreamEvent,
} from '../../src/runtime/acp-protocol.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { runEphemeralAcpPrompt } from '../../src/runtime/ephemeral-acp-runner.js';
import {
  DrainInProgressError,
  GatewayDrainer,
} from '../../src/runtime/gateway-drainer.js';
import {
  ModelRouter,
  classifyModelError,
  mapModelToQuotaBucket,
  resolveEntrypointModel,
} from '../../src/runtime/model-router.js';
import type { AgyUsageResult } from '../../src/runtime/usage-fetcher.js';

class MockAcpClient extends EventEmitter {
  isRunning = false;
  startCalls = 0;
  stopCalls = 0;
  cancelledSessions: string[] = [];
  newSessionParams: Array<Record<string, unknown>> = [];
  configOptionCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
  promptCalls: Array<{ sessionId: string; text: string }> = [];

  permissionHandler: PermissionHandler | null = null;
  questionHandler: QuestionHandler | null = null;

  onNewSession?: (params: Record<string, unknown>, callIdx: number) => Promise<{
    sessionId: string;
    configOptions?: AcpConfigOption[];
  }>;
  onPrompt?: (
    sessionId: string,
    text: string,
    emit: (evt: AcpStreamEvent) => void,
    client: MockAcpClient,
  ) => Promise<{ stopReason?: string }>;

  async start(): Promise<void> {
    this.startCalls += 1;
    this.isRunning = true;
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    this.isRunning = false;
    this.emit('exit', { code: 0, signal: 'SIGTERM' });
  }

  simulateCrash(code = 1, signal: NodeJS.Signals | null = null): void {
    this.isRunning = false;
    this.emit('exit', { code, signal });
  }

  setPermissionHandler(handler: PermissionHandler): void {
    this.permissionHandler = handler;
  }

  setQuestionHandler(handler: QuestionHandler): void {
    this.questionHandler = handler;
  }

  async newSession(params: Record<string, unknown>) {
    this.newSessionParams.push(params);
    if (this.onNewSession) {
      return await this.onNewSession(params, this.newSessionParams.length);
    }
    return {
      sessionId: `sess-${this.newSessionParams.length}`,
      configOptions: [
        { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [] },
        { id: 'thought_level', name: 'Thinking', type: 'select', currentValue: 'medium', options: [] },
        { id: 'mode', name: 'Mode', type: 'select', currentValue: 'default', options: [] },
      ],
    };
  }

  async setConfigOption(sessionId: string, configId: string, value: string) {
    this.configOptionCalls.push({ sessionId, configId, value });
    return {
      configOptions: [
        {
          id: configId,
          name: configId,
          type: 'select',
          currentValue: value,
          options: [],
        },
      ],
    };
  }

  async prompt(sessionId: string, blocks: Array<{ type: string; text?: string }>) {
    const text = blocks.map((b) => b.text ?? '').join('');
    this.promptCalls.push({ sessionId, text });
    if (this.onPrompt) {
      return await this.onPrompt(
        sessionId,
        text,
        (evt) => this.emit('session_update', evt),
        this,
      );
    }
    this.emit('session_update', { type: 'text_delta', sessionId, text: `ok:${text}` });
    return { stopReason: 'end_turn' };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelledSessions.push(sessionId);
  }
}

function makeBot(overrides: Partial<BotConfig> = {}): BotConfig {
  return BotConfigSchema.parse({
    id: 'test-bot',
    name: 'Test Bot',
    ...overrides,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('v0.3 Schema extensions', () => {
  it('provides backward-compatible defaults on BotConfigSchema', () => {
    const bot = BotConfigSchema.parse({ id: 'legacy-bot', name: 'Legacy' });
    expect(bot.runtime.fallbackModels).toEqual([]);
    expect(bot.runtime.autoFallback).toEqual({
      enabled: false,
      onQuotaBelowPct: 5,
      onErrors: ['rate_limit', 'quota_exhausted', 'upstream_5xx'],
      notifyOnFallback: true,
    });
    expect(bot.runtime.entrypointModels).toEqual({});
    expect(bot.delegation).toEqual({
      enabled: false,
      allowedTargets: [],
      maxDepth: 2,
      maxConcurrentOutgoing: 3,
      maxConcurrentIncoming: 2,
      defaultSyncTimeoutSec: 300,
      defaultAsyncTimeoutSec: 1800,
    });
  });

  it('validates custom fallback, entrypoint, delegation, webhook executionMode, and watchdog configs', () => {
    const bot = BotConfigSchema.parse({
      id: 'rich-bot',
      name: 'Rich',
      runtime: {
        defaultModel: 'gemini-4-neon',
        fallbackModels: ['  gemini-4-helium ', 'claude-sonnet-4-6'],
        autoFallback: {
          enabled: true,
          onQuotaBelowPct: 10,
          onErrors: ['rate_limit', 'timeout'],
          notifyOnFallback: false,
        },
        entrypointModels: {
          chat: 'gemini-4-neon',
          cron: 'gemini-4-helium',
          webhook: 'gemini-4-hydrogen',
          delegation: 'claude-opus-4-6',
        },
      },
      delegation: {
        enabled: true,
        allowedTargets: ['worker-a', 'worker-b'],
        maxDepth: 3,
        maxConcurrentOutgoing: 4,
        maxConcurrentIncoming: 3,
        defaultSyncTimeoutSec: 120,
        defaultAsyncTimeoutSec: 900,
      },
    });
    expect(bot.runtime.fallbackModels).toEqual(['gemini-4-helium', 'claude-sonnet-4-6']);
    expect(bot.runtime.autoFallback.onErrors).toEqual(['rate_limit', 'timeout']);
    expect(bot.runtime.entrypointModels.delegation).toBe('claude-opus-4-6');
    expect(bot.delegation.enabled).toBe(true);
    expect(bot.delegation.allowedTargets).toEqual(['worker-a', 'worker-b']);

    const hookDefault = WebhookEndpointSchema.parse({
      id: 'gh',
      name: 'GitHub',
      secret: 'env:GH_SECRET',
    });
    expect(hookDefault.executionMode).toBe('acp');

    const hookHeadless = WebhookEndpointSchema.parse({
      id: 'gh-h',
      name: 'GitHub Headless',
      secret: 'env:GH_SECRET',
      executionMode: 'headless',
    });
    expect(hookHeadless.executionMode).toBe('headless');

    const globalDefault = GlobalConfigSchema.parse({});
    expect(globalDefault.watchdog).toEqual({
      enabled: true,
      checkIntervalSeconds: 60,
      channelDisconnectThresholdSeconds: 300,
      crashLoopThreshold: 3,
      crashLoopWindowSeconds: 300,
      alertCooldownSeconds: 900,
    });
  });

  it('rejects invalid autoFallback.onQuotaBelowPct or blank fallback models', () => {
    expect(() =>
      BotConfigSchema.parse({
        id: 'bad-bot',
        name: 'Bad',
        runtime: { fallbackModels: ['   '] },
      }),
    ).toThrow();

    expect(() =>
      BotConfigSchema.parse({
        id: 'bad-bot-2',
        name: 'Bad 2',
        runtime: { autoFallback: { onQuotaBelowPct: 96 } },
      }),
    ).toThrow();
  });
});

describe('BotRuntimePool idle reaping & crash-loop tracking', () => {
  it('reaps idle clients only when activeTurns === 0 and idle >= idleTimeoutMs', async () => {
    let fakeNow = 1_000;
    const mocks = new Map<string, MockAcpClient>();
    const pool = new BotRuntimePool({
      now: () => fakeNow,
      clientFactory: async (botId) => {
        const client = new MockAcpClient();
        mocks.set(botId, client);
        return { client: client as unknown as AcpClient, idleTimeoutMs: 5_000 };
      },
    });

    await pool.getClient('bot-a');
    await pool.getClient('bot-b');

    const releaseA = pool.acquireTurn('bot-a');

    // Advance past idleTimeoutMs: bot-a has active turn so must NOT be reaped; bot-b MUST be reaped
    fakeNow = 7_000;
    const reaped1 = await pool.reapIdleClients();
    expect(reaped1).toEqual(['bot-b']);
    expect(mocks.get('bot-b')?.stopCalls).toBe(1);
    expect(mocks.get('bot-a')?.stopCalls).toBe(0);
    expect(pool.getRunningClient('bot-a')).toBeDefined();
    expect(pool.getRunningClient('bot-b')).toBeUndefined();

    // Release bot-a twice (idempotent guard)
    releaseA();
    releaseA();
    expect(pool.getPoolStatus().find((s) => s.botId === 'bot-a')?.activeTurns).toBe(0);

    // Still fresh right after release
    expect(await pool.reapIdleClients()).toEqual([]);

    // Advance past idleTimeoutMs again -> bot-a reaped; manual stop must NOT record crash
    fakeNow = 13_000;
    expect(await pool.reapIdleClients()).toEqual(['bot-a']);
    expect(mocks.get('bot-a')?.stopCalls).toBe(1);
    expect(pool.getCrashStats('bot-a').totalCrashes).toBe(0);
    expect(pool.getCrashStats('bot-b').totalCrashes).toBe(0);
  });

  it('runs background unref reaper timer cleanly', async () => {
    vi.useFakeTimers();
    let mockClient: MockAcpClient | null = null;
    const pool = new BotRuntimePool({
      clientFactory: async () => {
        mockClient = new MockAcpClient();
        return { client: mockClient as unknown as AcpClient, idleTimeoutMs: 500 };
      },
    });

    await pool.getClient('timer-bot');
    pool.startIdleReaper(100);
    await vi.advanceTimersByTimeAsync(700);
    expect(mockClient?.stopCalls).toBe(1);
    expect(pool.getRunningClient('timer-bot')).toBeUndefined();
    pool.stopIdleReaper();
  });

  it('continues reaping remaining idle clients if one client stop() rejects', async () => {
    let fakeNow = 1_000;
    const mocks = new Map<string, MockAcpClient>();
    const pool = new BotRuntimePool({
      now: () => fakeNow,
      clientFactory: async (botId) => {
        const client = new MockAcpClient();
        if (botId === 'bot-a') {
          client.stop = async () => {
            client.stopCalls += 1;
            throw new Error('SIGTERM failed');
          };
        }
        mocks.set(botId, client);
        return { client: client as unknown as AcpClient, idleTimeoutMs: 1_000 };
      },
    });

    await pool.getClient('bot-a');
    await pool.getClient('bot-b');

    fakeNow = 5_000;
    const reaped = await pool.reapIdleClients();
    expect(reaped).toEqual(['bot-a', 'bot-b']);
    expect(mocks.get('bot-a')?.stopCalls).toBe(1);
    expect(mocks.get('bot-b')?.stopCalls).toBe(1);
    expect(pool.getRunningClient('bot-a')).toBeUndefined();
    expect(pool.getRunningClient('bot-b')).toBeUndefined();
  });

  it('tracks unexpected crashes in sliding window, triggers onCrashLoop, and ignores manual stops', async () => {
    let fakeNow = 10_000;
    const crashEvents: Array<{ botId: string; crashesInWindow: number }> = [];
    const created: MockAcpClient[] = [];
    const pool = new BotRuntimePool({
      now: () => fakeNow,
      crashLoopThreshold: 3,
      crashLoopWindowMs: 10_000,
      crashCooldownMs: 5_000,
      onCrashLoop: (evt) => crashEvents.push({ botId: evt.botId, crashesInWindow: evt.crashesInWindow }),
      clientFactory: async () => {
        const c = new MockAcpClient();
        created.push(c);
        return { client: c as unknown as AcpClient, idleTimeoutMs: 60_000 };
      },
    });

    // Crash 1
    await pool.getClient('flaky');
    created.at(-1)!.simulateCrash(1);
    expect(pool.getCrashStats('flaky').crashesInWindow).toBe(1);
    expect(pool.isInCrashCooldown('flaky')).toBe(false);

    // Manual stop should NOT count as a crash
    await pool.getClient('flaky');
    await pool.stopBot('flaky');
    expect(pool.getCrashStats('flaky').crashesInWindow).toBe(1);
    expect(pool.getCrashStats('flaky').totalCrashes).toBe(1);

    // Crash 2
    fakeNow += 2_000;
    await pool.getClient('flaky');
    created.at(-1)!.simulateCrash(137, 'SIGKILL');
    expect(pool.getCrashStats('flaky').crashesInWindow).toBe(2);
    expect(crashEvents).toHaveLength(0);

    // Crash 3 -> enters cooldown & emits onCrashLoop once
    fakeNow += 2_000;
    await pool.getClient('flaky');
    created.at(-1)!.simulateCrash(1);
    expect(pool.getCrashStats('flaky').crashesInWindow).toBe(3);
    expect(pool.isInCrashCooldown('flaky')).toBe(true);
    expect(crashEvents).toEqual([{ botId: 'flaky', crashesInWindow: 3 }]);

    // Crash 4 while still in cooldown -> updates count, does NOT spam onCrashLoop
    fakeNow += 1_000;
    await pool.getClient('flaky');
    created.at(-1)!.simulateCrash(1);
    expect(pool.getCrashStats('flaky').crashesInWindow).toBe(4);
    expect(crashEvents).toHaveLength(1);

    // After cooldown & window elapse -> old crashes drop off
    fakeNow += 20_000;
    expect(pool.isInCrashCooldown('flaky')).toBe(false);
    const stats = pool.getCrashStats('flaky');
    expect(stats.crashesInWindow).toBe(0);
    expect(stats.totalCrashes).toBe(4);

    const status = pool.getPoolStatus();
    expect(status.find((s) => s.botId === 'flaky')?.crashStats.totalCrashes).toBe(4);
  });
});

describe('ModelRouter', () => {
  const sampleUsage: AgyUsageResult = {
    status: 'SUCCESS',
    groups: [
      {
        name: 'Gemini Neon Group',
        description: 'Models within this group: gemini-4-neon, gemini-4-carbon',
        buckets: [
          { id: 'neon-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.02 },
          { id: 'neon-5h', name: '5h', window: '5h', remaining_fraction: 0.85 },
        ],
      },
      {
        name: 'Helium Fast',
        description: 'Models within this group: gemini-4-helium',
        buckets: [{ id: 'helium-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.7 }],
      },
      {
        name: 'Claude Group',
        buckets: [
          { id: 'opus-weekly', name: 'Claude Opus Weekly', remaining_fraction: 0.04 },
          { id: 'sonnet-weekly', name: 'Claude Sonnet Weekly', remaining_fraction: 0.6 },
        ],
      },
    ],
  };

  it('classifies fallback errors accurately', () => {
    expect(classifyModelError(new Error('HTTP 429 Too Many Requests'))).toBe('rate_limit');
    expect(classifyModelError(new Error('Rate limit exceeded'))).toBe('rate_limit');
    expect(classifyModelError(new Error('Quota exhausted for this model'))).toBe('quota_exhausted');
    expect(classifyModelError(new Error('Your quota has been exceeded'))).toBe('quota_exhausted');
    expect(classifyModelError(new Error('RESOURCE_EXHAUSTED: insufficient quota'))).toBe('quota_exhausted');
    expect(classifyModelError(new Error('503 Service Unavailable: overloaded'))).toBe('upstream_5xx');
    expect(classifyModelError(new Error('504 Gateway Timeout'))).toBe('upstream_5xx');
    expect(classifyModelError(new Error('ACP request timeout after 30000ms'))).toBe('timeout');
    expect(classifyModelError(new Error('401 Unauthorized: invalid token'))).toBeNull();
  });

  it('maps model ids to the most constraining matching quota bucket', () => {
    expect(mapModelToQuotaBucket('gemini-4-neon', sampleUsage)?.id).toBe('neon-weekly');
    expect(mapModelToQuotaBucket('gemini-4-helium', sampleUsage)?.id).toBe('helium-weekly');
    expect(mapModelToQuotaBucket('claude-opus-4-6', sampleUsage)?.id).toBe('opus-weekly');
    expect(mapModelToQuotaBucket('claude-sonnet-4-6', sampleUsage)?.id).toBe('sonnet-weekly');
    expect(mapModelToQuotaBucket('unknown-model-x', sampleUsage)).toBeNull();
  });

  it('resolves entrypoint model priority (explicit > entrypoint > default)', () => {
    const bot = makeBot({
      runtime: {
        defaultModel: 'gemini-4-neon',
        entrypointModels: { cron: 'gemini-4-helium', webhook: 'gemini-4-hydrogen' },
        fallbackModels: [],
        autoFallback: { enabled: false, onQuotaBelowPct: 5, onErrors: ['rate_limit'], notifyOnFallback: true },
        defaultMode: 'default',
        approvalPolicy: 'smart',
        sandbox: false,
        extraDirs: [],
        idleTimeoutMs: 60_000,
      },
    });
    expect(resolveEntrypointModel(bot, 'chat')).toBe('gemini-4-neon');
    expect(resolveEntrypointModel(bot, 'cron')).toBe('gemini-4-helium');
    expect(resolveEntrypointModel(bot, 'webhook')).toBe('gemini-4-hydrogen');
    expect(resolveEntrypointModel(bot, 'cron', 'claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
  });

  it('uses TTL-cached usage for proactive quota fallback and selects runtime error fallbacks', async () => {
    let fakeNow = 1_000;
    const fetchUsage = vi.fn(async () => sampleUsage);
    const router = new ModelRouter({
      fetchUsage,
      usageCacheTtlMs: 30_000,
      now: () => fakeNow,
    });

    const bot = makeBot({
      runtime: {
        defaultModel: 'gemini-4-neon',
        fallbackModels: ['gemini-4-helium', 'claude-sonnet-4-6'],
        autoFallback: {
          enabled: true,
          onQuotaBelowPct: 5,
          onErrors: ['rate_limit', 'quota_exhausted', 'upstream_5xx'],
          notifyOnFallback: true,
        },
        entrypointModels: {},
        defaultMode: 'default',
        approvalPolicy: 'smart',
        sandbox: false,
        extraDirs: [],
        idleTimeoutMs: 60_000,
      },
    });

    // First call fetches usage, skips gemini-4-neon (2% < 5%), picks gemini-4-helium
    const sel1 = await router.resolveInitialModel(bot, 'chat');
    expect(sel1.model).toBe('gemini-4-helium');
    expect(sel1.requestedModel).toBe('gemini-4-neon');
    expect(sel1.fallbackUsed).toBe(true);
    expect(sel1.fallbackReason).toContain('quota_low');
    expect(fetchUsage).toHaveBeenCalledTimes(1);

    // Within TTL -> cache hit
    fakeNow += 10_000;
    const sel2 = await router.resolveInitialModel(bot, 'chat');
    expect(sel2.model).toBe('gemini-4-helium');
    expect(fetchUsage).toHaveBeenCalledTimes(1);

    // After TTL -> refetch
    fakeNow += 30_000;
    await router.resolveInitialModel(bot, 'chat');
    expect(fetchUsage).toHaveBeenCalledTimes(2);

    // Runtime fallback selection
    const next1 = router.selectNextFallback(bot, ['gemini-4-neon'], new Error('429 Too Many Requests'));
    expect(next1?.nextModel).toBe('gemini-4-helium');
    expect(next1?.errorKind).toBe('rate_limit');

    const next2 = router.selectNextFallback(
      bot,
      ['gemini-4-neon', 'gemini-4-helium'],
      new Error('503 Service Unavailable'),
    );
    expect(next2?.nextModel).toBe('claude-sonnet-4-6');

    // Exhausted candidate list -> null
    expect(
      router.selectNextFallback(
        bot,
        ['gemini-4-neon', 'gemini-4-helium', 'claude-sonnet-4-6'],
        new Error('429'),
      ),
    ).toBeNull();

    // Error kind not in onErrors ('timeout') -> null
    expect(router.selectNextFallback(bot, ['gemini-4-neon'], new Error('request timeout'))).toBeNull();
  });
});

describe('runEphemeralAcpPrompt', () => {
  it('runs isolated session with composed prompt, acquires/releases turn, and collects stream metrics', async () => {
    const mockClient = new MockAcpClient();
    mockClient.onPrompt = async (sessionId, _text, emit) => {
      emit({
        type: 'tool_call',
        sessionId,
        toolCallId: 'tc_1',
        title: 'read_file',
        kind: 'read',
        status: 'in_progress',
      });
      emit({
        type: 'tool_call_update',
        sessionId,
        toolCallId: 'tc_1',
        status: 'completed',
      });
      emit({ type: 'text_delta', sessionId, text: 'Hello ' });
      emit({ type: 'text_delta', sessionId, text: 'World' });
      return { stopReason: 'end_turn' };
    };

    const pool = new BotRuntimePool({
      clientFactory: async () => ({
        client: mockClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    vi.spyOn(pool, 'buildMcpServers').mockReturnValue([{ name: 'hermes-memory', command: 'node', args: [], env: [] }]);

    const bot = makeBot({
      runtime: {
        defaultModel: 'gemini-4-neon',
        fallbackModels: [],
        autoFallback: { enabled: false, onQuotaBelowPct: 5, onErrors: ['rate_limit'], notifyOnFallback: true },
        entrypointModels: { cron: 'gemini-4-helium' },
        defaultMode: 'accept-edits',
        approvalPolicy: 'smart',
        sandbox: false,
        extraDirs: [],
        idleTimeoutMs: 60_000,
      },
    });

    const result = await runEphemeralAcpPrompt({
      botId: bot.id,
      prompt: 'Run daily summary',
      entrypoint: 'cron',
      pool,
      loadBot: () => bot,
      getCwd: () => '/tmp/bot-ws',
      composeSystemPrompt: () => 'SOUL + USER + MEMORY',
    });

    expect(result.text).toBe('Hello World');
    expect(result.toolCallsCount).toBe(1);
    expect(result.requestedModel).toBe('gemini-4-helium');
    expect(result.actualModel).toBe('gemini-4-helium');
    expect(result.conversationId).toBe(result.sessionId);
    expect(result.fallbackUsed).toBe(false);
    expect(result.stopReason).toBe('end_turn');
    expect(mockClient.newSessionParams[0]).toMatchObject({
      cwd: '/tmp/bot-ws',
      _meta: { antigravity: { systemPrompt: { append: 'SOUL + USER + MEMORY' } } },
    });
    expect(pool.getPoolStatus().find((s) => s.botId === bot.id)?.activeTurns).toBe(0);
  });

  it('enforces non-interactive permission policies (turbo/smart/strict) and cancels questions', async () => {
    const permCases: Array<{
      policy: 'turbo' | 'smart' | 'strict';
      req: AcpRequestPermissionParams;
      expected: string;
    }> = [
      {
        policy: 'turbo',
        req: {
          sessionId: 'sess-1',
          toolCall: { title: 'run_command', kind: 'execute', rawInput: { command: 'rm -rf /tmp/x' } },
          options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
        expected: 'allow_once',
      },
      {
        policy: 'smart',
        req: {
          sessionId: 'sess-1',
          toolCall: { title: 'read_file', kind: 'read' },
          options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
        expected: 'allow_once',
      },
      {
        policy: 'smart',
        req: {
          sessionId: 'sess-1',
          toolCall: { title: 'run_command', kind: 'execute', rawInput: { command: 'ls && rm a' } },
          options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
        expected: 'reject_once',
      },
      {
        policy: 'strict',
        req: {
          sessionId: 'sess-1',
          toolCall: { title: 'read_file', kind: 'read' },
          options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
        expected: 'reject_once',
      },
    ];

    for (const tc of permCases) {
      const mockClient = new MockAcpClient();
      let permOutcome: unknown = null;
      let questionOutcome: unknown = null;
      mockClient.onPrompt = async (sessionId, _text, _emit, client) => {
        permOutcome = await client.permissionHandler?.({ ...tc.req, sessionId });
        questionOutcome = await client.questionHandler?.('elicitation/create', {
          sessionId,
          message: 'Pick one',
        } as AcpQuestionParams);
        return { stopReason: 'end_turn' };
      };

      const pool = new BotRuntimePool({
        clientFactory: async () => ({
          client: mockClient as unknown as AcpClient,
          idleTimeoutMs: 60_000,
        }),
      });
      vi.spyOn(pool, 'buildMcpServers').mockReturnValue([]);

      const bot = makeBot({
        runtime: {
          fallbackModels: [],
          autoFallback: { enabled: false, onQuotaBelowPct: 5, onErrors: ['rate_limit'], notifyOnFallback: true },
          entrypointModels: {},
          defaultMode: 'default',
          approvalPolicy: tc.policy,
          sandbox: false,
          extraDirs: [],
          idleTimeoutMs: 60_000,
        },
      });

      await runEphemeralAcpPrompt({
        botId: bot.id,
        prompt: 'check perm',
        pool,
        loadBot: () => bot,
        getCwd: () => '/tmp',
        composeSystemPrompt: () => 'SYS',
      });

      expect(permOutcome).toEqual({ outcome: { outcome: 'selected', optionId: tc.expected } });
      expect(questionOutcome).toEqual({ action: 'cancel' });
    }
  });

  it('retries with fallback model before side effects, but does NOT retry after output starts', async () => {
    const mockClient = new MockAcpClient();
    let attempt = 0;
    mockClient.onPrompt = async (sessionId, _text, emit) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('429 Too Many Requests');
      }
      emit({ type: 'text_delta', sessionId, text: 'Recovered on fallback' });
      return { stopReason: 'end_turn' };
    };

    const pool = new BotRuntimePool({
      clientFactory: async () => ({
        client: mockClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    vi.spyOn(pool, 'buildMcpServers').mockReturnValue([]);

    const bot = makeBot({
      runtime: {
        defaultModel: 'gemini-4-neon',
        fallbackModels: ['gemini-4-helium'],
        autoFallback: {
          enabled: true,
          onQuotaBelowPct: 0,
          onErrors: ['rate_limit', 'upstream_5xx'],
          notifyOnFallback: true,
        },
        entrypointModels: {},
        defaultMode: 'default',
        approvalPolicy: 'smart',
        sandbox: false,
        extraDirs: [],
        idleTimeoutMs: 60_000,
      },
    });
    const router = new ModelRouter({ fetchUsage: async () => ({ status: 'SUCCESS', groups: [] }) });
    const fallbackEvents: Array<{ fromModel?: string; toModel: string; reason: string }> = [];

    const res = await runEphemeralAcpPrompt({
      botId: bot.id,
      prompt: 'hi',
      pool,
      modelRouter: router,
      onFallback: (info) => fallbackEvents.push(info),
      loadBot: () => bot,
      getCwd: () => '/tmp',
      composeSystemPrompt: () => 'SYS',
    });

    expect(res.text).toBe('Recovered on fallback');
    expect(res.requestedModel).toBe('gemini-4-neon');
    expect(res.actualModel).toBe('gemini-4-helium');
    expect(res.fallbackUsed).toBe(true);
    expect(res.fallbackReason).toContain('rate_limit');
    expect(fallbackEvents).toHaveLength(1);
    expect(fallbackEvents[0].toModel).toBe('gemini-4-helium');

    // Now test NO retry once text_delta has already been emitted
    let sideEffectAttempts = 0;
    mockClient.onPrompt = async (sessionId, _text, emit) => {
      sideEffectAttempts += 1;
      emit({ type: 'text_delta', sessionId, text: 'partial' });
      throw new Error('503 Service Unavailable');
    };

    await expect(
      runEphemeralAcpPrompt({
        botId: bot.id,
        prompt: 'hi again',
        pool,
        modelRouter: router,
        loadBot: () => bot,
        getCwd: () => '/tmp',
        composeSystemPrompt: () => 'SYS',
      }),
    ).rejects.toThrow('503 Service Unavailable');
    expect(sideEffectAttempts).toBe(1);
    expect(pool.getPoolStatus().find((s) => s.botId === bot.id)?.activeTurns).toBe(0);
  });

  it('supports AbortSignal cancellation and releases turn guard', async () => {
    const mockClient = new MockAcpClient();
    mockClient.onPrompt = async () => await new Promise(() => {});

    const pool = new BotRuntimePool({
      clientFactory: async () => ({
        client: mockClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    vi.spyOn(pool, 'buildMcpServers').mockReturnValue([]);
    const bot = makeBot();

    const controller = new AbortController();
    const promise = runEphemeralAcpPrompt({
      botId: bot.id,
      prompt: 'hang',
      pool,
      signal: controller.signal,
      loadBot: () => bot,
      getCwd: () => '/tmp',
      composeSystemPrompt: () => 'SYS',
    });

    setTimeout(() => controller.abort(new Error('user aborted')), 20);
    await expect(promise).rejects.toThrow('user aborted');
    expect(mockClient.cancelledSessions).toHaveLength(1);
    expect(pool.getPoolStatus().find((s) => s.botId === bot.id)?.activeTurns).toBe(0);
  });

  it('does not leak unhandledRejection when prompt rejects after abort/timeout wins the race', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const mockClient = new MockAcpClient();
      let rejectPrompt!: (err: Error) => void;
      mockClient.onPrompt = async () =>
        await new Promise((_resolve, reject) => {
          rejectPrompt = reject;
        });

      const pool = new BotRuntimePool({
        clientFactory: async () => ({
          client: mockClient as unknown as AcpClient,
          idleTimeoutMs: 60_000,
        }),
      });
      vi.spyOn(pool, 'buildMcpServers').mockReturnValue([]);
      const bot = makeBot();

      await expect(
        runEphemeralAcpPrompt({
          botId: bot.id,
          prompt: 'timeout then reject',
          pool,
          timeoutMs: 25,
          loadBot: () => bot,
          getCwd: () => '/tmp',
          composeSystemPrompt: () => 'SYS',
        }),
      ).rejects.toThrow(/timed out/i);

      // Reject late after timeout already settled the race
      rejectPrompt(new Error('late cancelled RPC error'));
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
      expect(mockClient.cancelledSessions).toHaveLength(1);
      expect(pool.getPoolStatus().find((s) => s.botId === bot.id)?.activeTurns).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('GatewayDrainer', () => {
  it('waits for in-flight work, rejects new work while draining/stopped, and reports remaining on timeout', async () => {
    const drainer = new GatewayDrainer();
    expect(drainer.getState()).toBe('running');
    expect(drainer.isDraining()).toBe(false);

    let finishTask1!: () => void;
    const p1 = drainer.track(
      'turn:chat-1',
      () =>
        new Promise<string>((resolve) => {
          finishTask1 = () => resolve('done-1');
        }),
    );

    expect(drainer.activeCount()).toBe(1);
    expect(drainer.getActiveLabels()).toEqual(['turn:chat-1']);

    const drainPromise = drainer.beginDrain(2_000);
    expect(drainer.getState()).toBe('draining');
    expect(drainer.isDraining()).toBe(true);

    // Rejects new work while draining
    await expect(drainer.track('turn:chat-2', async () => 'nope')).rejects.toBeInstanceOf(
      DrainInProgressError,
    );

    finishTask1();
    await expect(p1).resolves.toBe('done-1');
    const drainRes = await drainPromise;
    expect(drainRes.drained).toBe(true);
    expect(drainRes.remaining).toEqual([]);

    drainer.markStopped();
    expect(drainer.getState()).toBe('stopped');
    await expect(drainer.track('turn:chat-3', async () => 'nope')).rejects.toBeInstanceOf(
      DrainInProgressError,
    );
  });

  it('returns remaining labels when beginDrain times out', async () => {
    const drainer = new GatewayDrainer();
    let release!: () => void;
    const stuck = drainer.track(
      'cron:nightly',
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const res = await drainer.beginDrain(30);
    expect(res.drained).toBe(false);
    expect(res.remaining).toEqual(['cron:nightly']);

    release();
    await stuck;
    expect(drainer.activeCount()).toBe(0);
  });
});
