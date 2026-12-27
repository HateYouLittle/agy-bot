import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { getBotPaths } from '../../src/config/paths.js';
import {
  callControlPlaneJsonLong,
  createHermesMcpServer,
} from '../../src/mcp/hermes-mcp-server.js';
import type { AcpClient, SessionInteractionHandlers } from '../../src/runtime/acp-client.js';
import type {
  AcpConfigOption,
  AcpNewSessionParams,
  AcpNewSessionResult,
  AcpStreamEvent,
} from '../../src/runtime/acp-protocol.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { ModelRouter } from '../../src/runtime/model-router.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { handleModelFallbackCommand } from '../../src/semantic/commands/model.js';
import {
  DelegationCoordinator,
  DelegationPolicyError,
} from '../../src/semantic/delegation-coordinator.js';
import { InteractionBridge } from '../../src/semantic/interaction-bridge.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import { TurnCoordinator } from '../../src/semantic/turn-coordinator.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  ChannelStreamHandle,
  DeliveryTarget,
  InboundMessage,
  InteractiveCardRef,
  OutboundArtifact,
  QuestionAnswer,
  QuestionPrompt,
} from '../../src/semantic/types.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-revfix-sem-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeTarget(
  channelId: string,
  chatId: string,
  chatType: 'p2p' | 'group' = 'p2p',
): DeliveryTarget {
  return {
    channelId,
    channelType: 'feishu',
    chatId,
    chatType,
    chatKey: `${channelId}:${chatType}:${chatId}`,
  };
}

function makeInbound(params: {
  channelId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  senderId: string;
  text: string;
}): InboundMessage {
  const target = makeTarget(params.channelId, params.chatId, params.chatType);
  return {
    eventId: `evt_${Math.random().toString(36).slice(2, 8)}`,
    messageId: `msg_${Math.random().toString(36).slice(2, 8)}`,
    channelId: params.channelId,
    channelType: 'feishu',
    chatId: params.chatId,
    chatType: params.chatType,
    senderId: params.senderId,
    text: params.text,
    mentionsBot: true,
    attachments: [],
    receivedAt: Date.now(),
    target,
  };
}

class FakeAcpClient extends EventEmitter {
  isRunning = true;
  sessionSeq = 1;
  cancelCalls: string[] = [];
  setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
  promptCalls: Array<{ sessionId: string; prompt: unknown }> = [];
  sessionHandlers = new Map<string, SessionInteractionHandlers>();
  onSetConfigOption?: (
    sessionId: string,
    configId: string,
    value: string,
  ) => Promise<{ configOptions: AcpConfigOption[] }>;
  onPrompt?: (
    sessionId: string,
    prompt: unknown,
    client: FakeAcpClient,
  ) => Promise<{ stopReason?: string }>;
  onNewSession?: (params: AcpNewSessionParams) => Promise<AcpNewSessionResult>;

  async start(): Promise<void> {}
  async stop(): Promise<void> {
    this.isRunning = false;
  }

  registerSessionHandlers(sessionId: string, handlers: SessionInteractionHandlers): () => void {
    this.sessionHandlers.set(sessionId, handlers);
    return () => {
      if (this.sessionHandlers.get(sessionId) === handlers) {
        this.sessionHandlers.delete(sessionId);
      }
    };
  }

  async newSession(params: AcpNewSessionParams): Promise<AcpNewSessionResult> {
    if (this.onNewSession) return await this.onNewSession(params);
    return {
      sessionId: `sess_${this.sessionSeq++}`,
      configOptions: [{ id: 'model', name: 'Model', currentValue: 'model-live-primary' }],
    };
  }

  async loadSession(sessionId: string): Promise<AcpNewSessionResult> {
    return {
      sessionId,
      configOptions: [{ id: 'model', name: 'Model', currentValue: 'model-live-primary' }],
    };
  }

  async resumeSession(sessionId: string): Promise<AcpNewSessionResult> {
    return await this.loadSession(sessionId);
  }

  async setConfigOption(sessionId: string, configId: string, value: string) {
    this.setConfigCalls.push({ sessionId, configId, value });
    if (this.onSetConfigOption) {
      return await this.onSetConfigOption(sessionId, configId, value);
    }
    return {
      configOptions: [{ id: configId, name: configId, currentValue: value }],
    };
  }

  async prompt(sessionId: string, prompt: unknown): Promise<{ stopReason?: string }> {
    this.promptCalls.push({ sessionId, prompt });
    if (this.onPrompt) return await this.onPrompt(sessionId, prompt, this);
    this.emit('session_update', {
      type: 'text_delta',
      sessionId,
      text: 'ok',
    } satisfies AcpStreamEvent);
    return { stopReason: 'end_turn' };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
  }
}

function createFakeAdapter(params: {
  botId: string;
  channelId: string;
  onSendApprovalCard?: (target: DeliveryTarget, prompt: ApprovalPrompt) => Promise<InteractiveCardRef>;
  onSendQuestionCard?: (target: DeliveryTarget, prompt: QuestionPrompt) => Promise<InteractiveCardRef>;
  onOpenStream?: () => Promise<ChannelStreamHandle>;
}) {
  let seq = 1;
  const sentTexts: Array<{ target: DeliveryTarget; text: string }> = [];
  const sentStatusCards: Array<{ target: DeliveryTarget; title: string; markdown: string }> = [];
  const sentArtifacts: Array<{ target: DeliveryTarget; artifact: OutboundArtifact }> = [];
  const approvalCards: Array<{ ref: InteractiveCardRef; prompt: ApprovalPrompt }> = [];
  const approvalUpdates: Array<{ ref: InteractiveCardRef; decision: ApprovalDecision }> = [];
  const questionCards: Array<{ ref: InteractiveCardRef; prompt: QuestionPrompt }> = [];
  const questionUpdates: Array<{ ref: InteractiveCardRef; answer: QuestionAnswer }> = [];

  const stream: ChannelStreamHandle = {
    messageId: 'stream_1',
    setContent: vi.fn(async () => undefined),
    pushProgress: vi.fn(async () => undefined),
    rotate: vi.fn(async () => undefined),
    interactionPresented: vi.fn(),
    finish: vi.fn(async () => ({ providerMessageIds: ['m_final'] })),
    abort: vi.fn(async () => undefined),
  };

  const adapter: ChannelAdapter = {
    botId: params.botId,
    channelId: params.channelId,
    type: 'feishu',
    async start() {},
    async stop() {},
    getStatus: () => ({ connected: true, state: 'connected' }),
    async openStream() {
      if (params.onOpenStream) return await params.onOpenStream();
      return stream;
    },
    async sendText(target, text) {
      sentTexts.push({ target, text });
      return `txt_${seq++}`;
    },
    async sendApprovalCard(target, prompt) {
      const ref = params.onSendApprovalCard
        ? await params.onSendApprovalCard(target, prompt)
        : { channelId: params.channelId, chatId: target.chatId, messageId: `app_${seq++}` };
      approvalCards.push({ ref, prompt });
      return ref;
    },
    async updateApprovalCard(ref, _prompt, decision) {
      approvalUpdates.push({ ref, decision });
    },
    async sendQuestionCard(target, prompt) {
      const ref = params.onSendQuestionCard
        ? await params.onSendQuestionCard(target, prompt)
        : { channelId: params.channelId, chatId: target.chatId, messageId: `q_${seq++}` };
      questionCards.push({ ref, prompt });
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
      return `status_${seq++}`;
    },
    async sendArtifact(target, artifact) {
      sentArtifacts.push({ target, artifact });
    },
  };

  return {
    adapter,
    stream,
    sentTexts,
    sentStatusCards,
    sentArtifacts,
    approvalCards,
    approvalUpdates,
    questionCards,
    questionUpdates,
  };
}

function seedBotWithFeishu(
  home: string,
  botId: string,
  channelId: string,
  access: {
    dmPolicy: 'open' | 'allowlist';
    allowedUsers?: string[];
    groupPolicy: 'mention' | 'allowlist' | 'disabled';
    allowedGroups?: string[];
  },
) {
  const registry = new BotRegistry(home);
  registry.createBot({ id: botId, name: botId });
  registry.addChannel(botId, {
    id: channelId,
    type: 'feishu',
    enabled: true,
    appId: 'cli_test',
    appSecret: 'sec_test',
    domain: 'feishu',
    access: {
      dmPolicy: access.dmPolicy,
      allowedUsers: access.allowedUsers ?? [],
      groupPolicy: access.groupPolicy,
      allowedGroups: access.allowedGroups ?? [],
    },
    ux: {
      enableLiveCot: true,
      enableSlashPanelSync: false,
      showToolDetails: true,
    },
  });
  return registry;
}

describe('P0-3 BusyTurnDispatcher crash-proofing', () => {
  it('catches rejected turns without unhandledRejection and drains queued messages', async () => {
    const errors: unknown[] = [];
    const dispatcher = new BusyTurnDispatcher({
      onError: (err) => errors.push(err),
    });

    const ran: string[] = [];
    const first = dispatcher.dispatch(
      makeInbound({ channelId: 'ch1', chatId: 'c1', chatType: 'p2p', senderId: 'u1', text: 'first' }),
      async (msg) => {
        ran.push(msg.text);
        if (msg.text === 'first') {
          await new Promise((r) => setTimeout(r, 15));
          throw new Error('boom');
        }
      },
    );
    dispatcher.dispatch(
      makeInbound({ channelId: 'ch1', chatId: 'c1', chatType: 'p2p', senderId: 'u1', text: 'second' }),
      async (msg) => {
        ran.push(msg.text);
      },
    );

    await first.done;
    assert.deepEqual(ran, ['first', 'second']);
    assert.equal(errors.length, 1);
    assert.equal(dispatcher.isBusy('ch1:p2p:c1'), false);
    assert.equal(dispatcher.queueDepth('ch1:p2p:c1'), 0);
  });
});

describe('P0-2 + P1-5 + P1-10 + P2-5 InteractionBridge hardening', () => {
  it('prevents cross-chat hijack, messageId mismatch, non-owner group click, and guessed target bypass', async () => {
    const home = makeTempHome();
    seedBotWithFeishu(home, 'bot1', 'ch1', {
      dmPolicy: 'open',
      groupPolicy: 'allowlist',
      allowedGroups: ['grp_allowed'],
    });
    const bridge = new InteractionBridge({ customHome: home });
    const ch = createFakeAdapter({ botId: 'bot1', channelId: 'ch1' });

    const target = makeTarget('ch1', 'grp_allowed', 'group');
    const permPromise = bridge.requestApproval({
      botId: 'bot1',
      sessionId: 's1',
      adapter: ch.adapter,
      target,
      allowedOperatorId: 'owner_1',
      attribution: { sourceBotId: 'sub-bot', delegatedByBotId: 'bot1', taskId: 'del_1' },
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'run_command' },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
    await vi.waitFor(() => expect(ch.approvalCards).toHaveLength(1));
    const card = ch.approvalCards[0];

    // Summary exposes sourceBotId and options
    const summaries = bridge.listPendingSummaries();
    assert.equal(summaries[0].botId, 'sub-bot');
    assert.deepEqual(summaries[0].options, [
      { id: 'allow_once', label: 'Allow' },
      { id: 'reject_once', label: 'Reject' },
    ]);

    // Wrong chatId rejected even if caller passes a guessed p2p target
    const crossChat = (await bridge.handleCardAction(
      ch.adapter,
      {
        actionId: 'a1',
        channelId: 'ch1',
        chatId: 'other_chat',
        messageId: card.ref.messageId,
        operatorId: 'owner_1',
        value: { requestId: card.prompt.requestId, optionId: 'allow_once' },
      },
      makeTarget('ch1', 'other_chat', 'p2p'),
    )) as { toast?: { type: string } };
    assert.equal(crossChat.toast?.type, 'error');
    assert.equal(bridge.pendingCount, 1);

    // Wrong messageId rejected
    const wrongMsg = (await bridge.handleCardAction(ch.adapter, {
      actionId: 'a2',
      channelId: 'ch1',
      chatId: 'grp_allowed',
      messageId: 'wrong_msg_id',
      operatorId: 'owner_1',
      value: { requestId: card.prompt.requestId, optionId: 'allow_once' },
    })) as { toast?: { type: string } };
    assert.equal(wrongMsg.toast?.type, 'error');
    assert.equal(bridge.pendingCount, 1);

    // Different user in allowed group rejected due to allowedOperatorId
    const otherUser = (await bridge.handleCardAction(ch.adapter, {
      actionId: 'a3',
      channelId: 'ch1',
      chatId: 'grp_allowed',
      messageId: card.ref.messageId,
      operatorId: 'other_member',
      value: { requestId: card.prompt.requestId, optionId: 'allow_once' },
    })) as { toast?: { type: string } };
    assert.equal(otherUser.toast?.type, 'error');
    assert.equal(bridge.pendingCount, 1);

    // Guessed p2p target for disallowed group is ignored; pending.target (group) still enforced
    const guessedP2p = (await bridge.handleCardAction(
      ch.adapter,
      {
        actionId: 'a4',
        channelId: 'ch1',
        chatId: 'grp_allowed',
        messageId: card.ref.messageId,
        operatorId: 'owner_1',
        value: { requestId: card.prompt.requestId, optionId: 'allow_once' },
      },
      makeTarget('ch1', 'grp_allowed', 'p2p'),
    )) as { toast?: { type: string } };
    assert.equal(guessedP2p.toast?.type, 'success');
    assert.deepEqual(await permPromise, {
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
  });

  it('cancels send-in-flight interaction without leaking a ghost pending entry', async () => {
    const home = makeTempHome();
    seedBotWithFeishu(home, 'bot1', 'ch1', { dmPolicy: 'open', groupPolicy: 'mention' });
    const bridge = new InteractionBridge({ customHome: home });

    let releaseSend!: () => void;
    const ch = createFakeAdapter({
      botId: 'bot1',
      channelId: 'ch1',
      onSendApprovalCard: async (target) => {
        await new Promise<void>((r) => {
          releaseSend = r;
        });
        return { channelId: 'ch1', chatId: target.chatId, messageId: 'late_app_1' };
      },
    });

    const permPromise = bridge.requestApproval({
      botId: 'bot1',
      sessionId: 'sess_race',
      adapter: ch.adapter,
      target: makeTarget('ch1', 'oc_1', 'p2p'),
      attribution: { taskId: 'del_race' },
      params: {
        sessionId: 'sess_race',
        toolCall: { toolCallId: 'tc', title: 'exec' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
    });

    await vi.waitFor(() => expect(typeof releaseSend).toBe('function'));
    assert.equal(bridge.cancelTaskInteractions('del_race'), 1);

    // ACP waiter resolves immediately before sendApprovalCard finishes
    assert.deepEqual(await permPromise, { outcome: { outcome: 'cancelled' } });

    releaseSend();
    await new Promise((r) => setTimeout(r, 15));

    // No ghost pending entry, and late card is updated to cancelled
    assert.equal(bridge.pendingCount, 0);
    assert.equal(ch.approvalUpdates.length, 1);
    assert.equal(ch.approvalUpdates[0].decision.outcome, 'cancelled');
  });

  it('validates optionId and rejects allow without allow option in respondFromControlPlane', async () => {
    const home = makeTempHome();
    seedBotWithFeishu(home, 'bot1', 'ch1', { dmPolicy: 'open', groupPolicy: 'mention' });
    const bridge = new InteractionBridge({ customHome: home });
    const ch = createFakeAdapter({ botId: 'bot1', channelId: 'ch1' });

    const p1 = bridge.requestApproval({
      botId: 'bot1',
      sessionId: 's1',
      adapter: ch.adapter,
      target: makeTarget('ch1', 'oc_1', 'p2p'),
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: 'tc1', title: 'reject-only' },
        options: [{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }],
      },
    });
    await vi.waitFor(() => expect(ch.approvalCards).toHaveLength(1));
    const id1 = ch.approvalCards[0].prompt.requestId;

    const badOpt = await bridge.respondFromControlPlane(id1, { optionId: 'fabricated_id' });
    assert.equal(badOpt.ok, false);
    assert.equal(bridge.pendingCount, 1);

    const noAllow = await bridge.respondFromControlPlane(id1, { decision: 'allow' });
    assert.equal(noAllow.ok, false);
    assert.equal(bridge.pendingCount, 1);

    const denyRes = await bridge.respondFromControlPlane(id1, { decision: 'deny' });
    assert.equal(denyRes.ok, true);
    assert.deepEqual(await p1, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
  });
});

describe('P0-2 + P0-3 + P1-1 + P1-9 + P2-6b TurnCoordinator & model command fixes', () => {
  it('fails closed on openStream error without unhandled rejection and marks task failed', async () => {
    const home = makeTempHome();
    seedBotWithFeishu(home, 'bot1', 'ch1', { dmPolicy: 'open', groupPolicy: 'mention' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const ch = createFakeAdapter({
      botId: 'bot1',
      channelId: 'ch1',
      onOpenStream: async () => {
        throw new Error('feishu stream 500');
      },
    });
    channelManager.register(ch.adapter);
    const fakeClient = new FakeAcpClient();
    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({ client: fakeClient as unknown as AcpClient, idleTimeoutMs: 60_000 }),
    });
    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager,
    });

    try {
      await coordinator.handleInboundMessage(
        ch.adapter,
        makeInbound({ channelId: 'ch1', chatId: 'c1', chatType: 'p2p', senderId: 'u1', text: 'hi' }),
      );
      await vi.waitFor(() => {
        const tasks = sessionStore.getStore('bot1').listTaskRuns();
        expect(tasks).toHaveLength(1);
        expect(tasks[0].status).toBe('failed');
      });
      assert.ok(ch.sentTexts.some((t) => t.text.includes('feishu stream 500')));
      assert.equal(coordinator.getActiveTurnContext('ch1:p2p:c1'), undefined);
    } finally {
      sessionStore.closeAll();
      await runtimePool.stopAll();
    }
  });

  it('tracks live ActiveTurnContext, handles stopReason=cancelled cleanly, and cancels interactions on /stop', async () => {
    const home = makeTempHome();
    seedBotWithFeishu(home, 'bot1', 'ch1', { dmPolicy: 'open', groupPolicy: 'mention' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const ch = createFakeAdapter({ botId: 'bot1', channelId: 'ch1' });
    channelManager.register(ch.adapter);
    const fakeClient = new FakeAcpClient();
    const seenContexts: Array<unknown> = [];
    const turnCompleted = vi.fn();

    fakeClient.onPrompt = async (sessionId) => {
      seenContexts.push(coordinator.getActiveTurnContext('ch1:group:grp_1'));
      fakeClient.emit('session_update', {
        type: 'text_delta',
        sessionId,
        text: 'partial text',
      } satisfies AcpStreamEvent);
      return { stopReason: 'cancelled' };
    };

    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({ client: fakeClient as unknown as AcpClient, idleTimeoutMs: 60_000 }),
    });
    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager,
      onTurnCompleted: turnCompleted,
    });

    try {
      await coordinator.handleInboundMessage(
        ch.adapter,
        makeInbound({
          channelId: 'ch1',
          chatId: 'grp_1',
          chatType: 'group',
          senderId: 'u_alice',
          text: 'do something',
        }),
      );
      await vi.waitFor(() => {
        const tasks = sessionStore.getStore('bot1').listTaskRuns();
        expect(tasks).toHaveLength(1);
        expect(tasks[0].status).toBe('cancelled');
      });
      assert.equal(turnCompleted.mock.calls.length, 0);
      assert.equal(sessionStore.getStore('bot1').getRecentMessages('sess_1', 10).length, 0);
      assert.equal((seenContexts[0] as { originUserId?: string })?.originUserId, 'u_alice');
      assert.equal((seenContexts[0] as { originChatType?: string })?.originChatType, 'group');
      assert.equal(coordinator.getActiveTurnContext('ch1:group:grp_1'), undefined);
    } finally {
      sessionStore.closeAll();
      await runtimePool.stopAll();
    }
  });

  it('does not silently swallow fallback setConfigOption failure or retry same live model', async () => {
    const home = makeTempHome();
    const registry = seedBotWithFeishu(home, 'bot1', 'ch1', {
      dmPolicy: 'open',
      groupPolicy: 'mention',
    });
    registry.updateBot('bot1', (b) => ({
      ...b,
      runtime: {
        ...b.runtime,
        defaultModel: undefined,
        fallbackModels: ['model-live-primary', 'model-backup'],
        autoFallback: {
          enabled: true,
          onQuotaBelowPct: 10,
          onErrors: ['rate_limit'],
          notifyOnFallback: true,
        },
      },
    }));

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const ch = createFakeAdapter({ botId: 'bot1', channelId: 'ch1' });
    channelManager.register(ch.adapter);
    const fakeClient = new FakeAcpClient();
    fakeClient.onPrompt = async () => {
      throw new Error('HTTP 429 rate limit exceeded');
    };
    fakeClient.onSetConfigOption = async () => {
      throw new Error('model switch rejected');
    };
    const events: Array<{ type: string; data: unknown }> = [];
    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({ client: fakeClient as unknown as AcpClient, idleTimeoutMs: 60_000 }),
    });
    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager,
      modelRouter: new ModelRouter({ fetchUsage: async () => ({ groups: [] }) }),
      onEvent: (e) => events.push(e),
    });

    try {
      await coordinator.handleInboundMessage(
        ch.adapter,
        makeInbound({ channelId: 'ch1', chatId: 'c1', chatType: 'p2p', senderId: 'u1', text: 'test' }),
      );
      await vi.waitFor(() => {
        const tasks = sessionStore.getStore('bot1').listTaskRuns();
        expect(tasks).toHaveLength(1);
        expect(tasks[0].status).toBe('failed');
      });
      // Seeded live model skipped -> only attempted model-backup once, rejected switch -> no model_fallback emitted
      assert.deepEqual(
        fakeClient.setConfigCalls.map((c) => c.value),
        ['model-backup'],
      );
      assert.equal(events.filter((e) => e.type === 'model_fallback').length, 0);
      assert.equal(fakeClient.promptCalls.length, 1);

      // /model fallback list displays '< 10%' to match ModelRouter
      await handleModelFallbackCommand(
        {
          deps: {
            customHome: home,
            runtimePool,
            sessionStore,
            dispatcher: coordinator.dispatcher,
          },
          cacheConfigOptions: () => {},
          getCachedConfigOptions: () => [],
          loadUsage: async () => ({ groups: [] }),
          handleTextCommand: async () => false,
          usageCardRefreshing: new Set(),
        },
        ch.adapter,
        makeTarget('ch1', 'c1', 'p2p'),
        'list',
      );
      assert.match(ch.sentStatusCards[0].markdown, /< 10%/);
      assert.doesNotMatch(ch.sentStatusCards[0].markdown, /≤ 10%/);
    } finally {
      sessionStore.closeAll();
      await runtimePool.stopAll();
    }
  });
});

describe('P0-1 + P1-2 + P1-4 + P1-7 + P1-10 + P2-1 DelegationCoordinator hardening', () => {
  it('validates botId traversal, enforces min maxDepth across chain, origin botId/chatType, session ownership, and session busy lock', async () => {
    const home = makeTempHome();
    const registry = seedBotWithFeishu(home, 'bot_a', 'ch_a', {
      dmPolicy: 'allowlist',
      allowedUsers: ['u_owner'],
      groupPolicy: 'disabled',
    });
    registry.createBot({ id: 'bot_b', name: 'Bot B' });
    registry.createBot({ id: 'bot_c', name: 'Bot C' });
    seedBotWithFeishu(home, 'bot_z', 'ch_z', { dmPolicy: 'open', groupPolicy: 'mention' });

    registry.updateBot('bot_a', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: true, allowedTargets: ['bot_b'], maxDepth: 1 },
    }));
    registry.updateBot('bot_b', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: true, allowedTargets: ['bot_c'], maxDepth: 5 },
    }));

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const chA = createFakeAdapter({ botId: 'bot_a', channelId: 'ch_a' });
    const chZ = createFakeAdapter({ botId: 'bot_z', channelId: 'ch_z' });
    channelManager.register(chA.adapter);
    channelManager.register(chZ.adapter);

    const botBClient = new FakeAcpClient();
    let releasePrompt!: () => void;
    botBClient.onPrompt = async (sessionId) => {
      await new Promise<void>((r) => {
        releasePrompt = r;
      });
      botBClient.emit('session_update', {
        type: 'text_delta',
        sessionId,
        text: 'done',
      } satisfies AcpStreamEvent);
      return { stopReason: 'end_turn' };
    };
    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({ client: botBClient as unknown as AcpClient, idleTimeoutMs: 60_000 }),
    });
    const bridge = new InteractionBridge({ customHome: home });
    const coordinator = new DelegationCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager,
      interactionBridge: bridge,
    });

    try {
      // P0-1: Path traversal rejected with 400
      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: '../../tmp/pwn', targetBotId: 'bot_b', task: 'x' }),
        (e: unknown) => e instanceof DelegationPolicyError && e.statusCode === 400,
      );
      assert.throws(
        () => coordinator.listAllowedTargets('../../tmp/pwn'),
        (e: unknown) => e instanceof DelegationPolicyError && e.statusCode === 400,
      );
      assert.throws(
        () => coordinator.getTaskStatus('../../tmp/pwn', 't1'),
        (e: unknown) => e instanceof DelegationPolicyError && e.statusCode === 400,
      );
      await assert.rejects(
        () => coordinator.cancelTask('../../tmp/pwn', 't1'),
        (e: unknown) => e instanceof DelegationPolicyError && e.statusCode === 400,
      );

      // P2-1: maxDepth=1 permits 1-hop bot_a -> bot_b, and prevents bot_b (maxDepth=5) -> bot_c bypass
      await assert.rejects(
        () =>
          coordinator.delegate({
            sourceBotId: 'bot_b',
            targetBotId: 'bot_c',
            task: 'bypass depth',
            callChain: ['bot_a', 'bot_b'],
          }),
        (e: unknown) =>
          e instanceof DelegationPolicyError &&
          e.statusCode === 409 &&
          e.code === 'max_depth_exceeded',
      );

      // P1-4: Unowned explicit sessionId rejected with 403
      await assert.rejects(
        () =>
          coordinator.delegate({
            sourceBotId: 'bot_a',
            targetBotId: 'bot_b',
            task: 'hijack',
            sessionId: 'foreign_sess',
          }),
        (e: unknown) =>
          e instanceof DelegationPolicyError &&
          e.statusCode === 403 &&
          e.code === 'session_not_owned',
      );

      // P1-2: Spoofed origin channel belonging to unrelated bot_z does NOT deliver artifacts or async notices
      const bWork = getBotPaths('bot_b', home).workspaceDir;
      const pngPath = join(bWork, 'out.png');
      writeFileSync(pngPath, MINIMAL_PNG);
      botBClient.onPrompt = async (sessionId) => {
        const bStore = sessionStore.getStore('bot_b');
        const active = coordinator.listActiveDelegations()[0];
        if (active) {
          bStore.enqueueOutboundArtifact(`delegation:${active.taskId}`, pngPath, 'secret');
        }
        botBClient.emit('session_update', {
          type: 'text_delta',
          sessionId,
          text: 'finished',
        } satisfies AcpStreamEvent);
        return { stopReason: 'end_turn' };
      };
      const spoofRes = await coordinator.delegate({
        sourceBotId: 'bot_a',
        targetBotId: 'bot_b',
        task: 'spoof origin',
        mode: 'sync',
        originChannelId: 'ch_z',
        originChatId: 'oc_victim',
        originChatType: 'p2p',
        originUserId: 'u_owner',
      });
      assert.equal(spoofRes.status, 'succeeded');
      assert.equal(chZ.sentArtifacts.length, 0);
      assert.equal(spoofRes.artifacts?.[0].delivered, false);

      // P1-4: Concurrent reuse of same owned session rejected with 409 session_busy
      botBClient.onPrompt = async (sessionId) => {
        await new Promise<void>((r) => {
          releasePrompt = r;
        });
        botBClient.emit('session_update', {
          type: 'text_delta',
          sessionId,
          text: 'slow done',
        } satisfies AcpStreamEvent);
        return { stopReason: 'end_turn' };
      };
      const firstSlow = coordinator.delegate({
        sourceBotId: 'bot_a',
        targetBotId: 'bot_b',
        task: 'first',
        sessionId: spoofRes.sessionId,
      });
      await vi.waitFor(() => expect(typeof releasePrompt).toBe('function'));
      await assert.rejects(
        () =>
          coordinator.delegate({
            sourceBotId: 'bot_a',
            targetBotId: 'bot_b',
            task: 'second same session',
            sessionId: spoofRes.sessionId,
          }),
        (e: unknown) =>
          e instanceof DelegationPolicyError &&
          e.statusCode === 409 &&
          e.code === 'session_busy',
      );
      releasePrompt();
      assert.equal((await firstSlow).status, 'succeeded');
    } finally {
      sessionStore.closeAll();
      await runtimePool.stopAll();
    }
  });

  it('releases concurrency counter when store.createTaskRun throws before execute()', async () => {
    const home = makeTempHome();
    const registry = seedBotWithFeishu(home, 'bot_a', 'ch_a', { dmPolicy: 'open', groupPolicy: 'mention' });
    registry.createBot({ id: 'bot_b', name: 'Bot B' });
    registry.updateBot('bot_a', (b) => ({
      ...b,
      delegation: {
        ...b.delegation,
        enabled: true,
        allowedTargets: ['bot_b'],
        maxConcurrentOutgoing: 1,
      },
    }));

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const botBClient = new FakeAcpClient();
    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({ client: botBClient as unknown as AcpClient, idleTimeoutMs: 60_000 }),
    });
    const coordinator = new DelegationCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager,
    });

    try {
      const store = sessionStore.getStore('bot_a');
      const spy = vi.spyOn(store, 'createTaskRun').mockImplementationOnce(() => {
        throw new Error('SQLITE_BUSY');
      });

      await assert.rejects(
        () => coordinator.delegate({ sourceBotId: 'bot_a', targetBotId: 'bot_b', task: 'fail setup' }),
        /SQLITE_BUSY/,
      );
      spy.mockRestore();
      assert.equal(coordinator.listActiveDelegations().length, 0);

      // Slot was released so next call succeeds instead of returning 409
      const ok = await coordinator.delegate({
        sourceBotId: 'bot_a',
        targetBotId: 'bot_b',
        task: 'should succeed',
      });
      assert.equal(ok.status, 'succeeded');
    } finally {
      sessionStore.closeAll();
      await runtimePool.stopAll();
    }
  });
});

describe('P2-4 + Nit MCP delegation server fixes', () => {
  it('posts mode=sync over node:http for default timeoutSec=300 preserving full response & artifacts', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const fullResponse = `FULL_RESPONSE_${'x'.repeat(1200)}`;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              taskId: 'del_sync_300',
              targetBotId: 'coder',
              status: 'succeeded',
              summary: fullResponse.slice(0, 200),
              response: fullResponse,
              artifacts: [{ filePath: '/w/out.png', fileName: 'out.png', delivered: true }],
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const prevUrl = process.env.AGY_BOT_CONTROL_URL;
    const prevToken = process.env.AGY_BOT_CONTROL_TOKEN;
    const home = makeTempHome();
    try {
      process.env.AGY_BOT_CONTROL_URL = `http://127.0.0.1:${addr.port}`;
      process.env.AGY_BOT_CONTROL_TOKEN = 'tok_test';
      const registry = new BotRegistry(home);
      registry.createBot({ id: 'chief', name: 'Chief' });
      registry.updateBot('chief', (b) => ({
        ...b,
        delegation: {
          ...b.delegation,
          enabled: true,
          allowedTargets: ['coder'],
          defaultSyncTimeoutSec: 300,
        },
      }));

      const mcp = createHermesMcpServer('chief', home);
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
      try {
        const out = (await client.callTool({
          name: 'bot_delegate',
          arguments: {
            targetBotId: 'coder',
            task: 'Return full response',
          },
        })) as { isError?: boolean; content: Array<{ text: string }> };
        assert.equal(out.isError, undefined);
        assert.equal(receivedBodies.length, 1);
        assert.equal(receivedBodies[0].mode, 'sync');
        const parsed = JSON.parse(out.content[0].text) as {
          result: { response: string; artifacts: Array<{ fileName: string }> };
        };
        assert.equal(parsed.result.response, fullResponse);
        assert.equal(parsed.result.artifacts[0].fileName, 'out.png');
      } finally {
        await client.close();
        await mcp.close();
      }
    } finally {
      if (prevUrl === undefined) delete process.env.AGY_BOT_CONTROL_URL;
      else process.env.AGY_BOT_CONTROL_URL = prevUrl;
      if (prevToken === undefined) delete process.env.AGY_BOT_CONTROL_TOKEN;
      else process.env.AGY_BOT_CONTROL_TOKEN = prevToken;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts hung node:http request cleanly when timeoutMs expires', async () => {
    const server = createServer((_req, _res) => {
      // intentionally hang
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const prevUrl = process.env.AGY_BOT_CONTROL_URL;
    const prevToken = process.env.AGY_BOT_CONTROL_TOKEN;
    try {
      process.env.AGY_BOT_CONTROL_URL = `http://127.0.0.1:${addr.port}`;
      process.env.AGY_BOT_CONTROL_TOKEN = 'tok_test';
      const res = await callControlPlaneJsonLong('POST', '/api/v1/internal/delegations/run', {}, 80);
      assert.equal(res.ok, false);
      assert.equal(res.status, 504);
      assert.match(res.error, /timed out/i);
    } finally {
      if (prevUrl === undefined) delete process.env.AGY_BOT_CONTROL_URL;
      else process.env.AGY_BOT_CONTROL_URL = prevUrl;
      if (prevToken === undefined) delete process.env.AGY_BOT_CONTROL_TOKEN;
      else process.env.AGY_BOT_CONTROL_TOKEN = prevToken;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('registers updated bot_task_status description without misleading artifacts claim', () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.updateBot('chief', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: true, allowedTargets: ['coder'] },
    }));
    const server = createHermesMcpServer('chief', home) as unknown as {
      _registeredTools?: Record<string, { description?: string }>;
    };
    const desc = server._registeredTools?.bot_task_status?.description ?? '';
    assert.ok(desc.length > 0);
    assert.doesNotMatch(desc, /artifacts/i);
  });
});
