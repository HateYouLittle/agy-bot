import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { getBotPaths } from '../../src/config/paths.js';
import { DelegationStore } from '../../src/memory/delegation-store.js';
import { BotSqliteStore } from '../../src/memory/sqlite-store.js';
import type {
  AcpClient,
  PermissionHandler,
  QuestionHandler,
  SessionInteractionHandlers,
} from '../../src/runtime/acp-client.js';
import type {
  AcpNewSessionParams,
  AcpNewSessionResult,
  AcpStreamEvent,
} from '../../src/runtime/acp-protocol.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { GatewayDrainer } from '../../src/runtime/gateway-drainer.js';
import { ModelRouter } from '../../src/runtime/model-router.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import {
  DelegationCoordinator,
  DelegationPolicyError,
} from '../../src/semantic/delegation-coordinator.js';
import { InteractionBridge } from '../../src/semantic/interaction-bridge.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  DeliveryTarget,
  InteractiveCardRef,
  OutboundArtifact,
  QuestionAnswer,
  QuestionPrompt,
} from '../../src/semantic/types.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-v04-del-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Valid 1x1 PNG magic bytes
const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

class FakeAcpClient extends EventEmitter {
  isRunning = true;
  nextSessionCounter = 1;
  newSessionCalls: AcpNewSessionParams[] = [];
  loadSessionCalls: Array<{ sessionId: string; cwd: string; mcpServers: unknown }> = [];
  setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
  promptCalls: Array<{ sessionId: string; prompt: unknown; timeoutMs?: number }> = [];
  cancelCalls: string[] = [];
  sessionHandlers = new Map<string, SessionInteractionHandlers>();
  disposedSessions: string[] = [];

  onNewSession?: (params: AcpNewSessionParams) => Promise<AcpNewSessionResult>;
  onLoadSession?: (
    sessionId: string,
    cwd: string,
    mcpServers: AcpNewSessionParams['mcpServers'],
  ) => Promise<AcpNewSessionResult>;
  onPrompt?: (
    sessionId: string,
    prompt: Array<{ type: string; text?: string }>,
    client: FakeAcpClient,
  ) => Promise<{ stopReason?: string }>;

  async start(): Promise<void> {
    this.isRunning = true;
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.emit('exit', { code: 0, signal: null });
  }

  registerSessionHandlers(sessionId: string, handlers: SessionInteractionHandlers): () => void {
    this.sessionHandlers.set(sessionId, handlers);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.disposedSessions.push(sessionId);
      if (this.sessionHandlers.get(sessionId) === handlers) {
        this.sessionHandlers.delete(sessionId);
      }
    };
  }

  async newSession(params: AcpNewSessionParams): Promise<AcpNewSessionResult> {
    this.newSessionCalls.push(params);
    if (this.onNewSession) return await this.onNewSession(params);
    const id = `sess_${this.nextSessionCounter++}`;
    return {
      sessionId: id,
      configOptions: [{ id: 'model', name: 'Model', currentValue: 'gemini-default' }],
    };
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: AcpNewSessionParams['mcpServers'],
  ): Promise<AcpNewSessionResult> {
    this.loadSessionCalls.push({ sessionId, cwd, mcpServers });
    if (this.onLoadSession) return await this.onLoadSession(sessionId, cwd, mcpServers);
    return {
      sessionId,
      configOptions: [{ id: 'model', name: 'Model', currentValue: 'gemini-default' }],
    };
  }

  async setConfigOption(sessionId: string, configId: string, value: string) {
    this.setConfigCalls.push({ sessionId, configId, value });
    return {
      configOptions: [{ id: configId, name: configId, currentValue: value }],
    };
  }

  async prompt(
    sessionId: string,
    prompt: Array<{ type: string; text?: string }>,
    timeoutMs?: number,
  ): Promise<{ stopReason?: string }> {
    this.promptCalls.push({ sessionId, prompt, timeoutMs });
    if (this.onPrompt) {
      return await this.onPrompt(sessionId, prompt, this);
    }
    this.emitUpdate({ type: 'text_delta', sessionId, text: 'default reply' });
    return { stopReason: 'end_turn' };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
  }

  emitUpdate(evt: AcpStreamEvent): void {
    this.emit('session_update', evt);
  }

  getPermissionHandler(sessionId: string): PermissionHandler | undefined {
    return this.sessionHandlers.get(sessionId)?.onPermission;
  }

  getQuestionHandler(sessionId: string): QuestionHandler | undefined {
    return this.sessionHandlers.get(sessionId)?.onQuestion;
  }
}

function createFakeAdapter(params: { botId: string; channelId: string; type?: string }) {
  const sentTexts: Array<{ target: DeliveryTarget; text: string }> = [];
  const sentStatusCards: Array<{ target: DeliveryTarget; title: string; markdown: string }> = [];
  const sentArtifacts: Array<{ target: DeliveryTarget; artifact: OutboundArtifact }> = [];
  const approvalCards: Array<{ ref: InteractiveCardRef; target: DeliveryTarget; prompt: ApprovalPrompt }> = [];
  const approvalUpdates: Array<{ ref: InteractiveCardRef; decision: ApprovalDecision }> = [];
  const questionCards: Array<{ ref: InteractiveCardRef; target: DeliveryTarget; prompt: QuestionPrompt }> = [];
  const questionUpdates: Array<{ ref: InteractiveCardRef; answer: QuestionAnswer }> = [];

  let cardSeq = 1;

  const adapter: ChannelAdapter = {
    botId: params.botId,
    channelId: params.channelId,
    type: params.type ?? 'feishu',
    async start() {},
    async stop() {},
    getStatus: () => ({ connected: true, state: 'connected' }),
    async openStream() {
      throw new Error('not used');
    },
    async sendText(target, text) {
      sentTexts.push({ target, text });
      return `txt_${cardSeq++}`;
    },
    async sendApprovalCard(target, prompt) {
      const ref: InteractiveCardRef = {
        channelId: params.channelId,
        chatId: target.chatId,
        messageId: `app_${cardSeq++}`,
      };
      approvalCards.push({ ref, target, prompt });
      return ref;
    },
    async updateApprovalCard(ref, _prompt, decision) {
      approvalUpdates.push({ ref, decision });
    },
    async sendQuestionCard(target, prompt) {
      const ref: InteractiveCardRef = {
        channelId: params.channelId,
        chatId: target.chatId,
        messageId: `q_${cardSeq++}`,
      };
      questionCards.push({ ref, target, prompt });
      return ref;
    },
    async updateQuestionCard(ref, _prompt, answer) {
      questionUpdates.push({ ref, answer });
    },
    async sendEvolutionProposalCard() {
      throw new Error('not used');
    },
    async updateEvolutionProposalCard() {},
    async sendMenuCard() {},
    async sendStatusCard(target, title, markdown) {
      sentStatusCards.push({ target, title, markdown });
      return `status_${cardSeq++}`;
    },
    async sendArtifact(target, artifact) {
      sentArtifacts.push({ target, artifact });
    },
  };

  return {
    adapter,
    sentTexts,
    sentStatusCards,
    sentArtifacts,
    approvalCards,
    approvalUpdates,
    questionCards,
    questionUpdates,
  };
}

function setupMultiBotFixture(customHome: string) {
  const registry = new BotRegistry(customHome);
  registry.createBot({ id: 'chief', name: 'Chief', description: 'Lead orchestrator' });
  registry.createBot({ id: 'coder', name: 'Coder', description: 'Engineering specialist' });
  registry.createBot({ id: 'reviewer', name: 'Reviewer', description: 'Review specialist' });

  registry.updateBot('chief', (bot) => ({
    ...bot,
    delegation: {
      enabled: true,
      allowedTargets: ['coder'],
      maxDepth: 2,
      maxConcurrentOutgoing: 2,
      maxConcurrentIncoming: 2,
      defaultSyncTimeoutSec: 30,
      defaultAsyncTimeoutSec: 60,
    },
    channels: [
      {
        id: 'feishu-chief',
        type: 'feishu',
        enabled: true,
        appId: 'cli_test',
        appSecret: 'sec_test',
        domain: 'feishu',
        access: {
          dmPolicy: 'allowlist',
          allowedUsers: ['user_allowed'],
          groupPolicy: 'allowlist',
          allowedGroups: ['grp_1'],
        },
        ux: {
          enableLiveCot: true,
          enableSlashPanelSync: true,
          showToolDetails: true,
        },
      },
    ],
  }));

  registry.updateBot('coder', (bot) => ({
    ...bot,
    runtime: {
      ...bot.runtime,
      approvalPolicy: 'smart',
      defaultModel: 'gemini-primary',
      fallbackModels: ['gemini-fallback'],
      autoFallback: {
        enabled: true,
        onQuotaBelowPct: 5,
        onErrors: ['rate_limit', 'quota_exhausted', 'upstream_5xx'],
        notifyOnFallback: true,
      },
    },
    delegation: {
      enabled: true,
      allowedTargets: ['reviewer'],
      maxDepth: 2,
      maxConcurrentOutgoing: 2,
      maxConcurrentIncoming: 2,
      defaultSyncTimeoutSec: 30,
      defaultAsyncTimeoutSec: 60,
    },
  }));

  const fakeClients = new Map<string, FakeAcpClient>();
  const runtimePool = new BotRuntimePool({
    customHome,
    clientFactory: async (botId) => {
      let c = fakeClients.get(botId);
      if (!c) {
        c = new FakeAcpClient();
        fakeClients.set(botId, c);
      }
      return { client: c as unknown as AcpClient, idleTimeoutMs: 60_000 };
    },
  });

  const sessionStore = new SessionStore(customHome);
  const channelManager = new ChannelManager();
  const fakeChannel = createFakeAdapter({ botId: 'chief', channelId: 'feishu-chief', type: 'feishu' });
  channelManager.register(fakeChannel.adapter);
  const interactionBridge = new InteractionBridge({ customHome });

  return {
    registry,
    fakeClients,
    runtimePool,
    sessionStore,
    channelManager,
    fakeChannel,
    interactionBridge,
  };
}

describe('DelegationStore & BotSqliteStore forwarding', () => {
  it('supports pure SQLite CRUD, lastTaskId preservation, ordering, and sourceBotId isolation', () => {
    const db = new DatabaseSync(':memory:');
    const chiefStore = new DelegationStore(db, 'chief');
    const coderStore = new DelegationStore(db, 'coder');

    assert.equal(chiefStore.getSession('chat:1', 'coder'), null);

    const first = chiefStore.upsertSession({
      sourceChatKey: 'chat:1',
      targetBotId: 'coder',
      acpSessionId: 'acp_1',
      lastTaskId: 'del_1',
      updatedAt: 100,
    });
    assert.deepEqual(first, {
      sourceBotId: 'chief',
      sourceChatKey: 'chat:1',
      targetBotId: 'coder',
      acpSessionId: 'acp_1',
      lastTaskId: 'del_1',
      updatedAt: 100,
    });

    // Omitting lastTaskId preserves previous value
    const updatedPreserve = chiefStore.upsertSession({
      sourceChatKey: 'chat:1',
      targetBotId: 'coder',
      acpSessionId: 'acp_2',
      updatedAt: 200,
    });
    assert.equal(updatedPreserve.acpSessionId, 'acp_2');
    assert.equal(updatedPreserve.lastTaskId, 'del_1');

    // Explicit null clears lastTaskId
    const updatedClear = chiefStore.upsertSession({
      sourceChatKey: 'chat:1',
      targetBotId: 'coder',
      acpSessionId: 'acp_3',
      lastTaskId: null,
      updatedAt: 300,
    });
    assert.equal(updatedClear.lastTaskId, null);

    chiefStore.upsertSession({
      sourceChatKey: 'chat:2',
      targetBotId: 'reviewer',
      acpSessionId: 'acp_rev',
      lastTaskId: 'del_2',
      updatedAt: 400,
    });
    coderStore.upsertSession({
      sourceChatKey: 'chat:1',
      targetBotId: 'chief',
      acpSessionId: 'acp_other',
      updatedAt: 500,
    });

    const chiefList = chiefStore.listSessions(10);
    assert.equal(chiefList.length, 2);
    assert.equal(chiefList[0].acpSessionId, 'acp_rev');
    assert.equal(chiefList[1].acpSessionId, 'acp_3');
    assert.deepEqual(chiefStore.listSessions(0), []);
    assert.equal(coderStore.getSession('chat:1', 'coder'), null);
    assert.equal(coderStore.listSessions().length, 1);

    db.close();
  });

  it('wires delegationStore convenience methods into BotSqliteStore', () => {
    const customHome = makeTempHome();
    const store = BotSqliteStore.forBot('chief', customHome);
    try {
      store.upsertDelegationSession({
        sourceChatKey: 'feishu:oc_1',
        targetBotId: 'coder',
        acpSessionId: 'sess_abc',
        lastTaskId: 'del_xyz',
      });
      const got = store.getDelegationSession('feishu:oc_1', 'coder');
      assert.ok(got);
      assert.equal(got.acpSessionId, 'sess_abc');
      assert.equal(got.lastTaskId, 'del_xyz');
      assert.equal(store.listDelegationSessions(5).length, 1);
    } finally {
      store.close();
    }
  });
});

describe('DelegationCoordinator fail-closed guardrails', () => {
  it('rejects when draining, disabled, unlisted target, invalid input, missing bot, cycle, or maxDepth', async () => {
    const customHome = makeTempHome();
    const fixture = setupMultiBotFixture(customHome);
    const drainer = new GatewayDrainer();
    const coordinator = new DelegationCoordinator({
      customHome,
      runtimePool: fixture.runtimePool,
      sessionStore: fixture.sessionStore,
      channelManager: fixture.channelManager,
      drainer,
    });

    try {
      // Invalid input
      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: 'chief', targetBotId: 'coder', task: '   ' }),
        (err: unknown) => err instanceof DelegationPolicyError && err.statusCode === 400,
      );

      // Missing bots
      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: 'ghost', targetBotId: 'coder', task: 'hi' }),
        (err: unknown) => err instanceof DelegationPolicyError && err.statusCode === 404,
      );
      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: 'chief', targetBotId: 'ghost', task: 'hi' }),
        (err: unknown) => err instanceof DelegationPolicyError && err.statusCode === 404,
      );

      // Target not in allowedTargets
      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: 'chief', targetBotId: 'reviewer', task: 'review' }),
        (err: unknown) =>
          err instanceof DelegationPolicyError &&
          err.statusCode === 403 &&
          err.code === 'target_not_allowed',
      );

      // Delegation disabled
      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: 'reviewer', targetBotId: 'coder', task: 'code' }),
        (err: unknown) =>
          err instanceof DelegationPolicyError &&
          err.statusCode === 403 &&
          err.code === 'delegation_disabled',
      );

      // Self-cycle (allowlist temporarily permits self so cycle check itself triggers)
      fixture.registry.updateBot('chief', (bot) => ({
        ...bot,
        delegation: { ...bot.delegation, allowedTargets: ['coder', 'chief'] },
      }));
      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: 'chief', targetBotId: 'chief', task: 'loop' }),
        (err: unknown) =>
          err instanceof DelegationPolicyError &&
          err.statusCode === 409 &&
          err.code === 'cycle_detected',
      );

      // Indirect cycle
      await assert.rejects(
        () =>
          coordinator.delegate({
            sourceBotId: 'chief',
            targetBotId: 'coder',
            task: 'loop back',
            callChain: ['coder', 'chief'],
          }),
        (err: unknown) =>
          err instanceof DelegationPolicyError &&
          err.statusCode === 409 &&
          err.code === 'cycle_detected',
      );

      // maxDepth exceeded: hop-count semantics with chief.maxDepth = 1 rejects 2nd hop (['chief', 'coder'] -> 'reviewer')
      fixture.registry.updateBot('chief', (bot) => ({
        ...bot,
        delegation: { ...bot.delegation, maxDepth: 1 },
      }));
      await assert.rejects(
        () =>
          coordinator.delegate({
            sourceBotId: 'coder',
            targetBotId: 'reviewer',
            task: 'too deep',
            callChain: ['chief', 'coder'],
          }),
        (err: unknown) =>
          err instanceof DelegationPolicyError &&
          err.statusCode === 409 &&
          err.code === 'max_depth_exceeded',
      );
      fixture.registry.updateBot('chief', (bot) => ({
        ...bot,
        delegation: { ...bot.delegation, maxDepth: 2 },
      }));

      // Draining
      await drainer.beginDrain(100);
      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: 'chief', targetBotId: 'coder', task: 'late' }),
        (err: unknown) =>
          err instanceof DelegationPolicyError &&
          err.statusCode === 503 &&
          err.code === 'draining',
      );
    } finally {
      fixture.sessionStore.closeAll();
      await fixture.runtimePool.stopAll();
    }
  });

  it('enforces maxConcurrentOutgoing and maxConcurrentIncoming and releases counters in finally', async () => {
    const customHome = makeTempHome();
    const fixture = setupMultiBotFixture(customHome);
    fixture.registry.updateBot('chief', (bot) => ({
      ...bot,
      delegation: { ...bot.delegation, maxConcurrentOutgoing: 1 },
    }));

    const coderClient = new FakeAcpClient();
    let releasePrompt!: () => void;
    coderClient.onPrompt = async (sessionId) => {
      await new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      coderClient.emitUpdate({ type: 'text_delta', sessionId, text: 'done' });
      return { stopReason: 'end_turn' };
    };
    fixture.fakeClients.set('coder', coderClient);

    const coordinator = new DelegationCoordinator({
      customHome,
      runtimePool: fixture.runtimePool,
      sessionStore: fixture.sessionStore,
      channelManager: fixture.channelManager,
    });

    try {
      const firstPromise = coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'first',
      });
      await new Promise((r) => setTimeout(r, 20));

      await assert.rejects(
        () =>
          coordinator.delegate({
            sourceBotId: 'chief',
            targetBotId: 'coder',
            task: 'second',
          }),
        (err: unknown) =>
          err instanceof DelegationPolicyError &&
          err.statusCode === 409 &&
          err.code === 'max_concurrent_outgoing',
      );

      releasePrompt();
      const firstRes = await firstPromise;
      assert.equal(firstRes.status, 'succeeded');

      // Now increase outgoing cap on chief and test target incoming cap
      fixture.registry.updateBot('chief', (bot) => ({
        ...bot,
        delegation: { ...bot.delegation, maxConcurrentOutgoing: 5 },
      }));
      fixture.registry.updateBot('coder', (bot) => ({
        ...bot,
        delegation: { ...bot.delegation, maxConcurrentIncoming: 1 },
      }));

      const thirdPromise = coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'third',
      });
      await new Promise((r) => setTimeout(r, 20));

      await assert.rejects(
        () =>
          coordinator.delegate({
            sourceBotId: 'chief',
            targetBotId: 'coder',
            task: 'fourth',
          }),
        (err: unknown) =>
          err instanceof DelegationPolicyError &&
          err.statusCode === 409 &&
          err.code === 'max_concurrent_incoming',
      );

      releasePrompt();
      const thirdRes = await thirdPromise;
      assert.equal(thirdRes.status, 'succeeded');
    } finally {
      fixture.sessionStore.closeAll();
      await fixture.runtimePool.stopAll();
    }
  });
});

describe('DelegationCoordinator warm execution, session reuse & model fallback', () => {
  it('injects delegation context, records task ledger, reuses continueLatest session, and falls back on loadSession failure', async () => {
    const customHome = makeTempHome();
    const fixture = setupMultiBotFixture(customHome);
    const coderClient = new FakeAcpClient();
    coderClient.onPrompt = async (sessionId, _prompt, client) => {
      client.emitUpdate({
        type: 'tool_call',
        sessionId,
        toolCallId: 'tc_1',
        title: 'read_file',
        kind: 'read',
        status: 'in_progress',
      });
      client.emitUpdate({ type: 'text_delta', sessionId, text: 'Completed refactor.' });
      return { stopReason: 'end_turn' };
    };
    fixture.fakeClients.set('coder', coderClient);

    const coordinator = new DelegationCoordinator({
      customHome,
      runtimePool: fixture.runtimePool,
      sessionStore: fixture.sessionStore,
      channelManager: fixture.channelManager,
    });

    try {
      // Turn 1: creates new session and persists delegation_sessions
      const res1 = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Refactor parser module',
        parentTaskId: 'parent_1',
        sourceChatKey: 'feishu-chief:oc_abc',
      });
      assert.equal(res1.status, 'succeeded');
      assert.equal(res1.response, 'Completed refactor.');
      assert.equal(res1.sessionId, 'sess_1');
      assert.equal(coderClient.newSessionCalls.length, 1);

      const sysPrompt =
        ((coderClient.newSessionCalls[0]._meta?.antigravity as Record<string, unknown>)
          ?.systemPrompt as { append?: string })?.append ?? '';
      assert.match(sysPrompt, /Delegation Task Context/);
      assert.match(sysPrompt, /chief/);
      assert.match(sysPrompt, /chief -> coder/);
      assert.match(sysPrompt, /artifact_send/);

      const mcpEnv = (
        coderClient.newSessionCalls[0].mcpServers?.[0] as {
          env?: Array<{ name: string; value: string }>;
        }
      )?.env;
      const chatKeyEnv = mcpEnv?.find((e) => e.name === 'AGY_BOT_CHAT_KEY');
      assert.equal(chatKeyEnv?.value, `delegation:${res1.taskId}`);

      const ledger1 = coordinator.getTaskStatus('chief', res1.taskId);
      assert.ok(ledger1);
      assert.equal(ledger1.kind, 'delegation');
      assert.equal(ledger1.status, 'succeeded');
      assert.equal(ledger1.parentTaskId, 'parent_1');
      assert.equal(ledger1.targetBotId, 'coder');
      assert.equal(ledger1.sessionId, 'sess_1');
      assert.equal(ledger1.toolCallsCount, 1);

      // Session handlers disposed
      assert.ok(coderClient.disposedSessions.includes('sess_1'));

      // Turn 2: continueLatest reuses sess_1 via loadSession
      const res2 = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Follow up on tests',
        continueLatest: true,
        sourceChatKey: 'feishu-chief:oc_abc',
      });
      assert.equal(res2.status, 'succeeded');
      assert.equal(res2.sessionId, 'sess_1');
      assert.equal(coderClient.loadSessionCalls.length, 1);
      assert.equal(coderClient.loadSessionCalls[0].sessionId, 'sess_1');

      // Turn 3: owned explicit sessionId fails loadSession -> falls back cleanly to newSession
      coderClient.onLoadSession = async () => {
        throw new Error('session expired');
      };
      const res3 = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Fresh attempt',
        sessionId: 'sess_1',
        sourceChatKey: 'feishu-chief:oc_abc',
      });
      assert.equal(res3.status, 'succeeded');
      assert.equal(res3.sessionId, 'sess_2');
      assert.equal(coderClient.newSessionCalls.length, 2);

      const saved = fixture.sessionStore
        .getStore('chief')
        .getDelegationSession('feishu-chief:oc_abc', 'coder');
      assert.equal(saved?.acpSessionId, 'sess_2');
      assert.equal(saved?.lastTaskId, res3.taskId);
    } finally {
      fixture.sessionStore.closeAll();
      await fixture.runtimePool.stopAll();
    }
  });

  it('retries with fallback model on pre-side-effect 429 error and skips retry after output', async () => {
    const customHome = makeTempHome();
    const fixture = setupMultiBotFixture(customHome);
    const coderClient = new FakeAcpClient();
    let attempt = 0;
    coderClient.onPrompt = async (sessionId, _prompt, client) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('HTTP 429 rate limit exceeded');
      }
      client.emitUpdate({ type: 'text_delta', sessionId, text: 'Recovered via fallback!' });
      return { stopReason: 'end_turn' };
    };
    fixture.fakeClients.set('coder', coderClient);

    const modelRouter = new ModelRouter({
      fetchUsage: async () => ({ groups: [] }),
    });
    const coordinator = new DelegationCoordinator({
      customHome,
      runtimePool: fixture.runtimePool,
      sessionStore: fixture.sessionStore,
      channelManager: fixture.channelManager,
      modelRouter,
    });

    try {
      const res = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Do work',
      });
      assert.equal(res.status, 'succeeded');
      assert.equal(res.requestedModel, 'gemini-primary');
      assert.equal(res.actualModel, 'gemini-fallback');
      assert.ok(res.fallbackReason?.includes('rate_limit'));
      assert.equal(attempt, 2);

      const ledger = coordinator.getTaskStatus('chief', res.taskId);
      assert.equal(ledger?.requestedModel, 'gemini-primary');
      assert.equal(ledger?.actualModel, 'gemini-fallback');
      assert.ok(ledger?.fallbackReason?.includes('rate_limit'));

      // Now error AFTER text_delta must NOT retry
      let postOutputAttempts = 0;
      coderClient.onPrompt = async (sessionId, _prompt, client) => {
        postOutputAttempts += 1;
        client.emitUpdate({ type: 'text_delta', sessionId, text: 'partial' });
        throw new Error('HTTP 429 rate limit exceeded');
      };
      const failRes = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Fail midway',
      });
      assert.equal(failRes.status, 'failed');
      assert.equal(postOutputAttempts, 1);
    } finally {
      fixture.sessionStore.closeAll();
      await fixture.runtimePool.stopAll();
    }
  });
});

describe('DelegationCoordinator interaction proxying & artifacts', () => {
  it('auto-approves safe tools under smart, proxies risky approvals & questions with attribution, and fails closed for unauthorized operator', async () => {
    const customHome = makeTempHome();
    const fixture = setupMultiBotFixture(customHome);
    const coderClient = new FakeAcpClient();

    let safeDecision: unknown;
    let riskyDecision: unknown;
    let questionAnswer: unknown;

    coderClient.onPrompt = async (sessionId, _prompt, client) => {
      const onPerm = client.getPermissionHandler(sessionId)!;
      const onQ = client.getQuestionHandler(sessionId)!;

      // Smart policy auto-approves read_file
      safeDecision = await onPerm({
        sessionId,
        toolCall: { toolCallId: 't1', title: 'read_file', kind: 'read' },
        options: [
          { optionId: 'allow_1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny_1', name: 'Deny', kind: 'reject_once' },
        ],
      });

      // Smart policy requires approval for destructive command -> proxied!
      const riskyPromise = onPerm({
        sessionId,
        toolCall: {
          toolCallId: 't2',
          title: 'run_command',
          kind: 'execute',
          rawInput: { command: 'rm -rf /tmp/build' },
        },
        options: [
          { optionId: 'allow_2', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny_2', name: 'Deny', kind: 'reject_once' },
        ],
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(fixture.fakeChannel.approvalCards.length, 1);
      const sentApproval = fixture.fakeChannel.approvalCards[0];
      assert.equal(sentApproval.target.chatKey, 'feishu-chief:p2p:oc_1');
      assert.match(sentApproval.prompt.inputSummary, /来自委派任务 · Coder \(coder\)/);
      assert.match(sentApproval.prompt.inputSummary, /chief → coder/);
      assert.equal(sentApproval.prompt.botId, 'coder');

      await fixture.interactionBridge.handleCardAction(fixture.fakeChannel.adapter, {
        actionId: 'perm',
        channelId: 'feishu-chief',
        chatId: 'oc_1',
        messageId: sentApproval.ref.messageId,
        operatorId: 'user_allowed',
        value: { requestId: sentApproval.prompt.requestId, optionId: 'allow_2', label: 'Allow' },
      });
      riskyDecision = await riskyPromise;

      // Question proxying
      const qPromise = onQ('elicitation/create', {
        sessionId,
        title: 'Choose env',
        message: 'Deploy target?',
        options: [{ id: 'staging', label: 'Staging' }],
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(fixture.fakeChannel.questionCards.length, 1);
      const sentQ = fixture.fakeChannel.questionCards[0];
      assert.match(sentQ.prompt.prompt, /来自委派任务 · Coder \(coder\)/);

      await fixture.interactionBridge.handleCardAction(fixture.fakeChannel.adapter, {
        actionId: 'q',
        channelId: 'feishu-chief',
        chatId: 'oc_1',
        messageId: sentQ.ref.messageId,
        operatorId: 'user_allowed',
        value: { requestId: sentQ.prompt.requestId, optionId: 'staging' },
      });
      questionAnswer = await qPromise;

      client.emitUpdate({ type: 'text_delta', sessionId, text: 'all interactive ok' });
      return { stopReason: 'end_turn' };
    };
    fixture.fakeClients.set('coder', coderClient);

    const coordinator = new DelegationCoordinator({
      customHome,
      runtimePool: fixture.runtimePool,
      sessionStore: fixture.sessionStore,
      channelManager: fixture.channelManager,
      interactionBridge: fixture.interactionBridge,
    });

    try {
      const res = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Interactive test',
        originChannelId: 'feishu-chief',
        originChatId: 'oc_1',
        originChatType: 'p2p',
        originUserId: 'user_allowed',
      });
      assert.equal(res.status, 'succeeded');
      assert.deepEqual(safeDecision, { outcome: { outcome: 'selected', optionId: 'allow_1' } });
      assert.deepEqual(riskyDecision, { outcome: { outcome: 'selected', optionId: 'allow_2' } });
      assert.deepEqual(questionAnswer, { action: 'accept', content: { selection: 'staging' } });

      // Unauthorized originUserId fails closed without sending any card
      let deniedDecision: unknown;
      let cancelledQuestion: unknown;
      coderClient.onPrompt = async (sessionId, _prompt, client) => {
        deniedDecision = await client.getPermissionHandler(sessionId)!({
          sessionId,
          toolCall: {
            toolCallId: 't3',
            title: 'run_command',
            kind: 'execute',
            rawInput: { command: 'rm -rf /tmp/x' },
          },
          options: [
            { optionId: 'allow_3', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny_3', name: 'Deny', kind: 'reject_once' },
          ],
        });
        cancelledQuestion = await client.getQuestionHandler(sessionId)!('elicitation/create', {
          sessionId,
          message: 'Proceed?',
        });
        client.emitUpdate({ type: 'text_delta', sessionId, text: 'safe fallback' });
        return { stopReason: 'end_turn' };
      };

      const resDenied = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Unauthorized user',
        originChannelId: 'feishu-chief',
        originChatId: 'oc_1',
        originChatType: 'p2p',
        originUserId: 'user_intruder',
      });
      assert.equal(resDenied.status, 'succeeded');
      assert.deepEqual(deniedDecision, { outcome: { outcome: 'selected', optionId: 'deny_3' } });
      assert.deepEqual(cancelledQuestion, { action: 'cancel' });
      assert.equal(fixture.fakeChannel.approvalCards.length, 1);
      assert.equal(fixture.fakeChannel.questionCards.length, 1);

      // Missing/blank originUserId MUST fail closed even on open DM channels
      fixture.registry.updateBot('chief', (bot) => ({
        ...bot,
        channels: bot.channels.map((ch) =>
          ch.type === 'feishu' && ch.id === 'feishu-chief'
            ? { ...ch, access: { ...ch.access, dmPolicy: 'open' } }
            : ch,
        ),
      }));
      const resBlankUser = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Missing originUserId on open channel',
        originChannelId: 'feishu-chief',
        originChatId: 'oc_1',
        originChatType: 'p2p',
        originUserId: '   ',
      });
      assert.equal(resBlankUser.status, 'succeeded');
      assert.deepEqual(deniedDecision, { outcome: { outcome: 'selected', optionId: 'deny_3' } });
      assert.deepEqual(cancelledQuestion, { action: 'cancel' });
      assert.equal(fixture.fakeChannel.approvalCards.length, 1);
      assert.equal(fixture.fakeChannel.questionCards.length, 1);

      // No origin channel at all -> also denies/cancels without hanging
      const resNoOrigin = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Background no origin',
      });
      assert.equal(resNoOrigin.status, 'succeeded');
      assert.deepEqual(deniedDecision, { outcome: { outcome: 'selected', optionId: 'deny_3' } });
      assert.deepEqual(cancelledQuestion, { action: 'cancel' });
    } finally {
      fixture.sessionStore.closeAll();
      await fixture.runtimePool.stopAll();
    }
  });

  it('collects, validates, magic-byte sniffs, and delivers target bot artifacts with attribution', async () => {
    const customHome = makeTempHome();
    const fixture = setupMultiBotFixture(customHome);
    const coderWorkspace = getBotPaths('coder', customHome).workspaceDir;
    const pngPath = join(coderWorkspace, 'chart.png');
    writeFileSync(pngPath, MINIMAL_PNG);
    const outsidePath = join(customHome, 'secret.txt');
    writeFileSync(outsidePath, 'secret');

    const coderClient = new FakeAcpClient();
    coderClient.onPrompt = async (sessionId, _prompt, client) => {
      const mcpEnv = (
        coderClient.newSessionCalls[0].mcpServers?.[0] as {
          env?: Array<{ name: string; value: string }>;
        }
      )?.env;
      const delegationChatKey = mcpEnv!.find((e) => e.name === 'AGY_BOT_CHAT_KEY')!.value;
      const coderStore = fixture.sessionStore.getStore('coder');
      coderStore.enqueueOutboundArtifact(delegationChatKey, pngPath, 'Latency chart');
      coderStore.enqueueOutboundArtifact(delegationChatKey, outsidePath, 'Escape attempt');
      client.emitUpdate({ type: 'text_delta', sessionId, text: 'Generated chart' });
      return { stopReason: 'end_turn' };
    };
    fixture.fakeClients.set('coder', coderClient);

    const coordinator = new DelegationCoordinator({
      customHome,
      runtimePool: fixture.runtimePool,
      sessionStore: fixture.sessionStore,
      channelManager: fixture.channelManager,
    });

    try {
      const res = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Render chart',
        originChannelId: 'feishu-chief',
        originChatId: 'oc_1',
        originChatType: 'p2p',
        originUserId: 'user_allowed',
      });
      assert.equal(res.status, 'succeeded');
      assert.equal(res.artifacts?.length, 2);
      assert.equal(res.artifacts?.[0].delivered, true);
      assert.equal(res.artifacts?.[0].fileName, 'chart.png');
      assert.equal(res.artifacts?.[0].caption, '[Coder] Latency chart');
      assert.equal(res.artifacts?.[1].delivered, false);

      assert.equal(fixture.fakeChannel.sentArtifacts.length, 1);
      assert.equal(fixture.fakeChannel.sentArtifacts[0].artifact.kind, 'image');
      assert.equal(fixture.fakeChannel.sentArtifacts[0].artifact.caption, '[Coder] Latency chart');
    } finally {
      fixture.sessionStore.closeAll();
      await fixture.runtimePool.stopAll();
    }
  });
});

describe('DelegationCoordinator sync timeout, async mode & management APIs', () => {
  it('cancels ACP session and bridged interactions on sync timeout', async () => {
    const customHome = makeTempHome();
    const fixture = setupMultiBotFixture(customHome);
    const coderClient = new FakeAcpClient();
    coderClient.onPrompt = async (sessionId, _prompt, client) => {
      // Trigger a pending permission card while hanging
      void client.getPermissionHandler(sessionId)!({
        sessionId,
        toolCall: { toolCallId: 't_hang', title: 'run_command', kind: 'execute' },
        options: [
          { optionId: 'a', name: 'Allow', kind: 'allow_once' },
          { optionId: 'd', name: 'Deny', kind: 'reject_once' },
        ],
      });
      return await new Promise(() => {}); // never resolves
    };
    fixture.fakeClients.set('coder', coderClient);

    const coordinator = new DelegationCoordinator({
      customHome,
      runtimePool: fixture.runtimePool,
      sessionStore: fixture.sessionStore,
      channelManager: fixture.channelManager,
      interactionBridge: fixture.interactionBridge,
    });

    try {
      const res = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Hang forever',
        timeoutSec: 0.08,
        originChannelId: 'feishu-chief',
        originChatId: 'oc_1',
        originChatType: 'p2p',
        originUserId: 'user_allowed',
      });
      assert.equal(res.status, 'failed');
      assert.match(res.error ?? '', /timed out/i);
      assert.ok(coderClient.cancelCalls.length >= 1);
      assert.equal(fixture.interactionBridge.pendingCount, 0);
      assert.equal(coordinator.listActiveDelegations().length, 0);
    } finally {
      fixture.sessionStore.closeAll();
      await fixture.runtimePool.stopAll();
    }
  });

  it('supports async mode completion notice, SSE events, cancellation, targets list & topology graph', async () => {
    const customHome = makeTempHome();
    const fixture = setupMultiBotFixture(customHome);
    const events: Array<{ type: string; data: unknown }> = [];
    const asyncCompleted: Array<{ taskId: string; status: string }> = [];

    const coderClient = new FakeAcpClient();
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });

    let callNum = 0;
    coderClient.onPrompt = async (sessionId, _prompt, client) => {
      callNum += 1;
      if (callNum === 1) {
        firstStarted();
        // Also hold a pending interaction so topology graph can surface it
        void client.getPermissionHandler(sessionId)!({
          sessionId,
          toolCall: { toolCallId: 't_bg', title: 'run_command', kind: 'execute' },
          options: [
            { optionId: 'a', name: 'Allow', kind: 'allow_once' },
            { optionId: 'd', name: 'Deny', kind: 'reject_once' },
          ],
        });
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        client.emitUpdate({ type: 'text_delta', sessionId, text: 'Async finished!' });
        return { stopReason: 'end_turn' };
      }
      return await new Promise(() => {}); // hang for cancel test
    };
    fixture.fakeClients.set('coder', coderClient);

    const coordinator = new DelegationCoordinator({
      customHome,
      runtimePool: fixture.runtimePool,
      sessionStore: fixture.sessionStore,
      channelManager: fixture.channelManager,
      interactionBridge: fixture.interactionBridge,
      onEvent: (evt) => events.push(evt),
      onAsyncCompleted: ({ result }) => {
        asyncCompleted.push({ taskId: result.taskId, status: result.status });
      },
    });

    try {
      // listAllowedTargets reflects enabled allowlist & disabled bots return []
      assert.deepEqual(coordinator.listAllowedTargets('reviewer'), []);
      const targets = coordinator.listAllowedTargets('chief');
      assert.equal(targets.length, 1);
      assert.equal(targets[0].id, 'coder');
      assert.equal(targets[0].running, false);

      // Start async delegation
      const startRes = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Long job',
        mode: 'async',
        originChannelId: 'feishu-chief',
        originChatId: 'oc_1',
        originChatType: 'p2p',
        originUserId: 'user_allowed',
      });
      assert.equal(startRes.status, 'running');

      await firstStartedPromise;
      await new Promise((r) => setTimeout(r, 15));

      const active = coordinator.listActiveDelegations();
      assert.equal(active.length, 1);
      assert.equal(active[0].taskId, startRes.taskId);
      assert.deepEqual(active[0].callChain, ['chief', 'coder']);

      const graph = coordinator.getTopologyGraph();
      assert.equal(graph.bots.length, 3);
      assert.deepEqual(graph.edges, [
        { from: 'chief', to: 'coder' },
        { from: 'coder', to: 'reviewer' },
      ]);
      assert.equal(graph.active.length, 1);
      assert.equal(graph.pendingInteractions.length, 1);
      assert.equal(graph.pendingInteractions[0].taskId, startRes.taskId);
      assert.equal(graph.pendingInteractions[0].delegatedByBotId, 'chief');

      releaseFirst();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(coordinator.getTaskStatus('chief', startRes.taskId)?.status, 'succeeded');
      assert.equal(fixture.fakeChannel.sentStatusCards.length, 1);
      assert.match(fixture.fakeChannel.sentStatusCards[0].title, /委派完成/);
      assert.match(fixture.fakeChannel.sentStatusCards[0].markdown, /Async finished!/);
      assert.equal(asyncCompleted.length, 1);
      assert.equal(asyncCompleted[0].status, 'succeeded');
      assert.ok(events.some((e) => e.type === 'delegation_started'));
      assert.ok(events.some((e) => e.type === 'delegation_completed'));

      // Start second async task and cancel it
      const cancelStart = await coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Cancel me',
        mode: 'async',
      });
      await new Promise((r) => setTimeout(r, 20));
      const cancelled = await coordinator.cancelTask('chief', cancelStart.taskId);
      assert.equal(cancelled, true);
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(coordinator.getTaskStatus('chief', cancelStart.taskId)?.status, 'cancelled');
      assert.equal(await coordinator.cancelTask('chief', cancelStart.taskId), false);
      const cancelEvents = events.filter(
        (e) =>
          e.type === 'delegation_cancelled' &&
          (e.data as { taskId?: string }).taskId === cancelStart.taskId,
      );
      assert.equal(cancelEvents.length, 1);

      // Race test: cancelTask fires right as promptPromise resolves -> stays cancelled, emits once
      let raceTaskId = '';
      coderClient.onPrompt = async (sessionId, _prompt, client) => {
        client.emitUpdate({ type: 'text_delta', sessionId, text: 'late result' });
        await coordinator.cancelTask('chief', raceTaskId);
        return { stopReason: 'end_turn' };
      };
      const racePromise = coordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Cancel race',
      });
      // Grab the taskId synchronously created before prompt awaits
      const activeRace = coordinator.listActiveDelegations();
      assert.equal(activeRace.length, 1);
      raceTaskId = activeRace[0].taskId;
      const raceRes = await racePromise;
      assert.equal(raceRes.status, 'cancelled');
      assert.equal(coordinator.getTaskStatus('chief', raceTaskId)?.status, 'cancelled');
      const raceCancelEvents = events.filter(
        (e) =>
          e.type === 'delegation_cancelled' &&
          (e.data as { taskId?: string }).taskId === raceTaskId,
      );
      assert.equal(raceCancelEvents.length, 1);
      assert.equal(
        events.filter(
          (e) =>
            e.type === 'delegation_completed' &&
            (e.data as { taskId?: string }).taskId === raceTaskId,
        ).length,
        0,
      );
    } finally {
      fixture.sessionStore.closeAll();
      await fixture.runtimePool.stopAll();
    }
  });
});
