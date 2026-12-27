import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { initHomeStorage } from '../../src/config/store.js';
import { AcpClient, type PermissionHandler, type QuestionHandler } from '../../src/runtime/acp-client.js';
import type {
  AcpConfigOption,
  AcpQuestionParams,
  AcpRequestPermissionParams,
  AcpStreamEvent,
} from '../../src/runtime/acp-protocol.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { runEphemeralAcpPrompt } from '../../src/runtime/ephemeral-acp-runner.js';
import { GatewayDrainer } from '../../src/runtime/gateway-drainer.js';
import { ModelRouter } from '../../src/runtime/model-router.js';
import type { ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { CommandRouter } from '../../src/semantic/command-router.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { InteractionBridge } from '../../src/semantic/interaction-bridge.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import { TurnCoordinator } from '../../src/semantic/turn-coordinator.js';
import type {
  ApprovalDecision,
  ApprovalPrompt,
  ChannelStreamHandle,
  DeliveryTarget,
  InboundMessage,
  QuestionAnswer,
  QuestionPrompt,
} from '../../src/semantic/types.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createStubPerSessionAcpBinary(): { dir: string; binPath: string } {
  const dir = createTempDir('agy-acp-persess-');
  const binPath = join(dir, 'agy');
  const script = `#!${process.execPath}
let buffer = '';
const pendingPrompts = new Map();
let reqSeq = 5000;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) handle(JSON.parse(line));
    idx = buffer.indexOf('\\n');
  }
});

function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    return;
  }

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const text = (msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || '';
    const agentReqId = reqSeq++;
    pendingPrompts.set(agentReqId, { promptId: msg.id, sessionId, kind: text });
    if (text === 'ask') {
      send({
        jsonrpc: '2.0',
        id: agentReqId,
        method: 'elicitation/create',
        params: {
          sessionId,
          title: 'Need choice',
          message: 'Pick one for ' + sessionId,
          options: [{ id: 'opt_a', label: 'A' }],
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: agentReqId,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { title: 'tool-' + sessionId, kind: 'execute' },
          options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
    }
    return;
  }

  if (pendingPrompts.has(msg.id)) {
    const entry = pendingPrompts.get(msg.id);
    pendingPrompts.delete(msg.id);
    send({
      jsonrpc: '2.0',
      id: entry.promptId,
      result: { stopReason: 'end_turn', echo: msg.result },
    });
  }
}
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  return { dir, binPath };
}

class FakeAcpClient extends EventEmitter {
  isRunning = true;
  permissionHandler: PermissionHandler | null = null;
  questionHandler: QuestionHandler | null = null;
  sessionHandlers = new Map<string, { onPermission?: PermissionHandler; onQuestion?: QuestionHandler }>();
  globalSetCalls = 0;
  registerCalls: string[] = [];
  disposeCalls: string[] = [];
  cancelledSessions: string[] = [];
  configCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
  currentModel = 'gemini-4-neon';
  nextSessionNum = 1;
  onPrompt?: (
    sessionId: string,
    text: string,
    emit: (evt: AcpStreamEvent) => void,
    client: FakeAcpClient,
  ) => Promise<{ stopReason?: string }>;

  setPermissionHandler(handler: PermissionHandler): void {
    this.globalSetCalls += 1;
    this.permissionHandler = handler;
  }

  setQuestionHandler(handler: QuestionHandler): void {
    this.globalSetCalls += 1;
    this.questionHandler = handler;
  }

  registerSessionHandlers(
    sessionId: string,
    handlers: { onPermission?: PermissionHandler; onQuestion?: QuestionHandler },
  ): () => void {
    this.registerCalls.push(sessionId);
    const entry = { ...handlers };
    this.sessionHandlers.set(sessionId, entry);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.disposeCalls.push(sessionId);
      if (this.sessionHandlers.get(sessionId) === entry) {
        this.sessionHandlers.delete(sessionId);
      }
    };
  }

  async start(): Promise<void> {
    this.isRunning = true;
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.sessionHandlers.clear();
    this.emit('exit', { code: 0, signal: null });
  }

  private makeConfigOptions(): AcpConfigOption[] {
    return [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: this.currentModel,
        options: [
          { value: 'gemini-4-neon', name: 'Neon' },
          { value: 'gemini-4-helium', name: 'Helium' },
          { value: 'claude-sonnet-4-6', name: 'Sonnet' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Effort',
        type: 'select',
        currentValue: 'medium',
        options: [{ value: 'medium', name: 'Medium' }],
      },
      {
        id: 'mode',
        name: 'Mode',
        type: 'select',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
    ];
  }

  async newSession() {
    const sessionId = `sess-${this.nextSessionNum++}`;
    return {
      sessionId,
      configOptions: this.makeConfigOptions(),
      models: { currentModelId: this.currentModel },
      modes: { currentModeId: 'default' },
    };
  }

  async loadSession(sessionId: string) {
    return {
      sessionId,
      configOptions: this.makeConfigOptions(),
    };
  }

  async resumeSession(sessionId: string) {
    return {
      sessionId,
      configOptions: this.makeConfigOptions(),
    };
  }

  async setConfigOption(sessionId: string, configId: string, value: string) {
    this.configCalls.push({ sessionId, configId, value });
    if (configId === 'model') this.currentModel = value;
    return { configOptions: this.makeConfigOptions() };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelledSessions.push(sessionId);
  }

  async prompt(sessionId: string, blocks: Array<{ type: string; text?: string }>) {
    const text = blocks[0]?.text ?? '';
    const emit = (evt: AcpStreamEvent) => this.emit('session_update', evt);
    if (this.onPrompt) {
      return await this.onPrompt(sessionId, text, emit, this);
    }
    emit({ type: 'text_delta', sessionId, text: 'ok' });
    return { stopReason: 'end_turn' };
  }
}

function setupBotHome(allowedUsers = ['ou_owner']) {
  const home = createTempDir('agy-v03-wire-');
  initHomeStorage(home);
  const registry = new BotRegistry(home);
  registry.createBot({
    id: 'bot-a',
    name: 'Bot A',
    defaultModel: 'gemini-4-neon',
  });
  registry.updateBot('bot-a', (bot) => ({
    ...bot,
    runtime: {
      ...bot.runtime,
      defaultModel: 'gemini-4-neon',
      approvalPolicy: 'strict',
      fallbackModels: ['gemini-4-helium', 'claude-sonnet-4-6'],
      autoFallback: {
        enabled: true,
        onQuotaBelowPct: 5,
        onErrors: ['rate_limit', 'quota_exhausted', 'upstream_5xx'],
        notifyOnFallback: true,
      },
    },
  }));
  registry.addChannel('bot-a', {
    id: 'feishu-a',
    type: 'feishu',
    enabled: true,
    appId: 'cli_test',
    appSecret: 'sec_test',
    domain: 'feishu',
    access: {
      dmPolicy: 'allowlist',
      allowedUsers,
      groupPolicy: 'disabled',
      allowedGroups: [],
    },
    ux: {
      enableLiveCot: true,
      enableSlashPanelSync: false,
      showToolDetails: true,
    },
  });
  return { home, registry };
}

function createMockAdapter(botId = 'bot-a', channelId = 'feishu-a') {
  const sentTexts: string[] = [];
  const sentCards: Array<{ title: string; markdown: string }> = [];
  const sentApprovals: ApprovalPrompt[] = [];
  const updatedApprovals: Array<{ prompt: ApprovalPrompt; decision: ApprovalDecision }> = [];
  const sentQuestions: QuestionPrompt[] = [];
  const updatedQuestions: Array<{ prompt: QuestionPrompt; answer: QuestionAnswer }> = [];
  const streamEvents: Array<{ kind: string; content?: string; meta?: unknown }> = [];
  let rotatedCount = 0;
  let interactionPresentedCount = 0;

  const adapter: ChannelAdapter = {
    channelId,
    botId,
    type: 'feishu',
    async start() {},
    async stop() {},
    getStatus: () => ({ connected: true, state: 'connected' }),
    async openStream() {
      const handle: ChannelStreamHandle = {
        messageId: 'stream-msg-1',
        async setContent(content) {
          streamEvents.push({ kind: 'content', content });
        },
        async pushProgress() {},
        async rotate() {
          rotatedCount += 1;
        },
        interactionPresented() {
          interactionPresentedCount += 1;
        },
        async finish(finalContent, meta) {
          streamEvents.push({ kind: 'finish', content: finalContent, meta });
          return { providerMessageIds: ['stream-msg-1'] };
        },
        async abort(reason) {
          streamEvents.push({ kind: 'abort', content: reason });
        },
      };
      return handle;
    },
    async sendText(_target, text) {
      sentTexts.push(text);
      return `msg_${sentTexts.length}`;
    },
    async sendApprovalCard(target, prompt) {
      sentApprovals.push(prompt);
      return { channelId, messageId: `perm_card_${sentApprovals.length}`, chatId: target.chatId };
    },
    async updateApprovalCard(_ref, prompt, decision) {
      updatedApprovals.push({ prompt, decision });
    },
    async sendQuestionCard(target, prompt) {
      sentQuestions.push(prompt);
      return { channelId, messageId: `q_card_${sentQuestions.length}`, chatId: target.chatId };
    },
    async updateQuestionCard(_ref, prompt, answer) {
      updatedQuestions.push({ prompt, answer });
    },
    async sendEvolutionProposalCard(target) {
      return { channelId, messageId: 'evo_1', chatId: target.chatId };
    },
    async updateEvolutionProposalCard() {},
    async sendMenuCard() {},
    async sendStatusCard(_target, title, markdown) {
      sentCards.push({ title, markdown });
      return `card_${sentCards.length}`;
    },
    async sendArtifact() {},
  };

  return {
    adapter,
    sentTexts,
    sentCards,
    sentApprovals,
    updatedApprovals,
    sentQuestions,
    updatedQuestions,
    streamEvents,
    getRotatedCount: () => rotatedCount,
    getInteractionPresentedCount: () => interactionPresentedCount,
  };
}

function makeTarget(channelId = 'feishu-a', chatId = 'oc_1'): DeliveryTarget {
  return {
    channelId,
    channelType: 'feishu',
    chatId,
    chatType: 'p2p',
    chatKey: `${channelId}:p2p:${chatId}`,
  };
}

function makeMessage(text: string, senderId = 'ou_owner', chatId = 'oc_1'): InboundMessage {
  return {
    eventId: `ev_${Math.random().toString(36).slice(2, 8)}`,
    messageId: `om_${Math.random().toString(36).slice(2, 8)}`,
    channelId: 'feishu-a',
    channelType: 'feishu',
    chatId,
    chatType: 'p2p',
    senderId,
    text,
    mentionsBot: true,
    attachments: [],
    receivedAt: Date.now(),
    target: makeTarget('feishu-a', chatId),
  };
}

describe('AcpClient per-session handler routing', () => {
  it('routes permission/question requests per session, falls back globally, respects idempotent disposer, and clears on exit', async () => {
    const { dir, binPath } = createStubPerSessionAcpBinary();
    const client = new AcpClient({ agyBinary: binPath, cwd: dir });

    client.setPermissionHandler(async () => ({
      outcome: { outcome: 'selected', optionId: 'reject_once' },
    }));
    client.setQuestionHandler(async () => ({ action: 'accept', content: { who: 'global' } }));

    const disposeA = client.registerSessionHandlers('sess-a', {
      onPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }),
      onQuestion: async () => ({ action: 'accept', content: { who: 'sess-a' } }),
    });
    const disposeB = client.registerSessionHandlers('sess-b', {
      onQuestion: async () => ({ action: 'accept', content: { who: 'sess-b' } }),
    });

    try {
      await client.start();

      // Concurrent per-session permission + question routing + fallback
      const [resA, resB, resFallback, qA, qB, qFallback] = await Promise.all([
        client.prompt('sess-a', [{ type: 'text', text: 'perm' }]),
        client.prompt('sess-b', [{ type: 'text', text: 'perm' }]),
        client.prompt('sess-unreg', [{ type: 'text', text: 'perm' }]),
        client.prompt('sess-a', [{ type: 'text', text: 'ask' }]),
        client.prompt('sess-b', [{ type: 'text', text: 'ask' }]),
        client.prompt('sess-unreg', [{ type: 'text', text: 'ask' }]),
      ]);

      expect((resA as { echo?: unknown }).echo).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      });
      // sess-b registered only onQuestion -> permission falls back to global reject_once
      expect((resB as { echo?: unknown }).echo).toEqual({
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      });
      expect((resFallback as { echo?: unknown }).echo).toEqual({
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      });
      expect((qA as { echo?: unknown }).echo).toEqual({ action: 'accept', content: { who: 'sess-a' } });
      expect((qB as { echo?: unknown }).echo).toEqual({ action: 'accept', content: { who: 'sess-b' } });
      expect((qFallback as { echo?: unknown }).echo).toEqual({
        action: 'accept',
        content: { who: 'global' },
      });

      // Re-registering sess-a then calling old disposer must NOT remove the new handler
      const disposeA2 = client.registerSessionHandlers('sess-a', {
        onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      });
      disposeA();
      disposeA(); // idempotent
      const afterOldDispose = await client.prompt('sess-a', [{ type: 'text', text: 'perm' }]);
      expect((afterOldDispose as { echo?: unknown }).echo).toEqual({
        outcome: { outcome: 'cancelled' },
      });

      // Calling new disposer reverts to global handler
      disposeA2();
      disposeB();
      const afterNewDispose = await client.prompt('sess-a', [{ type: 'text', text: 'perm' }]);
      expect((afterNewDispose as { echo?: unknown }).echo).toEqual({
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      });

      // Register handler, exit process, restart -> map must have been cleared on exit
      client.registerSessionHandlers('sess-exit', {
        onPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }),
      });
      await client.stop();
      await client.start();
      const afterRestart = await client.prompt('sess-exit', [{ type: 'text', text: 'perm' }]);
      expect((afterRestart as { echo?: unknown }).echo).toEqual({
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      });
    } finally {
      await client.stop();
    }
  });
});

describe('runEphemeralAcpPrompt per-session handler integration', () => {
  it('uses client.registerSessionHandlers without touching global handlers and disposes in finally', async () => {
    const { home, registry } = setupBotHome();
    const fakeClient = new FakeAcpClient();
    const pool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({
        client: fakeClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    vi.spyOn(pool, 'buildMcpServers').mockReturnValue([]);

    let permResult: unknown = null;
    fakeClient.onPrompt = async (sessionId, _text, emit, client) => {
      const h = client.sessionHandlers.get(sessionId);
      permResult = await h?.onPermission?.({
        sessionId,
        toolCall: { title: 'read_file', kind: 'read' },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      emit({ type: 'text_delta', sessionId, text: 'done' });
      return { stopReason: 'end_turn' };
    };

    const bot = registry.getBot('bot-a');
    const result = await runEphemeralAcpPrompt({
      botId: bot.id,
      prompt: 'test',
      pool,
      loadBot: () => ({ ...bot, runtime: { ...bot.runtime, approvalPolicy: 'smart' } }),
      getCwd: () => home,
      composeSystemPrompt: () => 'SYS',
    });

    expect(result.text).toBe('done');
    expect(permResult).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    expect(fakeClient.globalSetCalls).toBe(0);
    expect(fakeClient.registerCalls).toEqual([result.sessionId]);
    expect(fakeClient.disposeCalls).toEqual([result.sessionId]);
    expect(fakeClient.sessionHandlers.size).toBe(0);
  });

  it('disposes registered session handlers even when prompt throws', async () => {
    const { home, registry } = setupBotHome();
    const fakeClient = new FakeAcpClient();
    const pool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({
        client: fakeClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    vi.spyOn(pool, 'buildMcpServers').mockReturnValue([]);
    fakeClient.onPrompt = async () => {
      throw new Error('boom');
    };

    await expect(
      runEphemeralAcpPrompt({
        botId: 'bot-a',
        prompt: 'fail',
        pool,
        loadBot: () => registry.getBot('bot-a'),
        getCwd: () => home,
        composeSystemPrompt: () => 'SYS',
      }),
    ).rejects.toThrow('boom');

    expect(fakeClient.globalSetCalls).toBe(0);
    expect(fakeClient.disposeCalls).toHaveLength(1);
    expect(fakeClient.sessionHandlers.size).toBe(0);
  });
});

describe('InteractionBridge', () => {
  it('enforces fail-closed operator access and handles attribution + approval/question lifecycle', async () => {
    const { home } = setupBotHome(['ou_owner']);
    const bridge = new InteractionBridge({ customHome: home });
    const mock = createMockAdapter('bot-a', 'feishu-a');
    const target = makeTarget('feishu-a', 'oc_1');

    // Fail-closed access checks
    expect(
      bridge.validateOperatorAccess(
        mock.adapter,
        { actionId: 'a1', channelId: 'feishu-a', chatId: 'oc_1', messageId: 'm1', operatorId: 'ou_intruder', value: {} },
        target,
      ).allowed,
    ).toBe(false);
    expect(
      bridge.validateOperatorAccess(
        createMockAdapter('bot-a', 'nonexistent-ch').adapter,
        { actionId: 'a2', channelId: 'nonexistent-ch', chatId: 'oc_1', messageId: 'm1', operatorId: 'ou_owner', value: {} },
        target,
      ).allowed,
    ).toBe(false);
    expect(
      bridge.validateOperatorAccess(
        createMockAdapter('missing-bot', 'feishu-a').adapter,
        { actionId: 'a3', channelId: 'feishu-a', chatId: 'oc_1', messageId: 'm1', operatorId: 'ou_owner', value: {} },
        target,
      ).allowed,
    ).toBe(false);
    expect(
      bridge.validateOperatorAccess(
        mock.adapter,
        { actionId: 'a4', channelId: 'feishu-a', chatId: 'oc_1', messageId: 'm1', operatorId: 'ou_owner', value: {} },
        target,
      ).allowed,
    ).toBe(true);

    // Request approval with v0.4-ready attribution
    const stream = await mock.adapter.openStream(target);
    const permPromise = bridge.requestApproval({
      botId: 'bot-a',
      sessionId: 'sess-1',
      adapter: mock.adapter,
      target,
      stream,
      params: {
        sessionId: 'sess-1',
        toolCall: { title: 'run_command', kind: 'execute', rawInput: { command: 'rm -rf build' } },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
      attribution: {
        sourceBotId: 'worker-b',
        delegatedByBotId: 'bot-a',
        taskId: 'task_1234567890abcdef',
        label: '子任务审批',
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(mock.getRotatedCount()).toBe(1);
    expect(mock.getInteractionPresentedCount()).toBe(1);
    expect(mock.sentApprovals).toHaveLength(1);
    expect(mock.sentApprovals[0].botId).toBe('worker-b');
    expect(mock.sentApprovals[0].inputSummary).toContain('子任务审批');
    expect(mock.sentApprovals[0].inputSummary).toContain('bot-a → worker-b');
    expect(mock.sentApprovals[0].inputSummary).toContain('task_1234567');

    const reqId = mock.sentApprovals[0].requestId;

    // Unauthorized callback must NOT consume the pending interaction
    const denied = await bridge.handleCardAction(
      mock.adapter,
      {
        actionId: 'cb1',
        channelId: 'feishu-a',
        chatId: 'oc_1',
        messageId: 'perm_card_1',
        operatorId: 'ou_attacker',
        value: { kind: 'approval', requestId: reqId, optionId: 'allow_once', label: 'Allow' },
      },
      target,
    );
    expect((denied.toast as { type?: string }).type).toBe('error');
    expect(bridge.pendingCount).toBe(1);

    // Authorized callback resolves cleanly
    const accepted = await bridge.handleCardAction(
      mock.adapter,
      {
        actionId: 'cb2',
        channelId: 'feishu-a',
        chatId: 'oc_1',
        messageId: 'perm_card_1',
        operatorId: 'ou_owner',
        value: { kind: 'approval', requestId: reqId, optionId: 'allow_once', label: 'Allow' },
      },
      target,
    );
    expect((accepted.toast as { type?: string }).type).toBe('success');
    await expect(permPromise).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
    expect(bridge.pendingCount).toBe(0);

    // cancelTaskInteractions resolves pending question cleanly
    const qPromise = bridge.requestQuestion({
      botId: 'bot-a',
      sessionId: 'sess-1',
      adapter: mock.adapter,
      target,
      params: {
        sessionId: 'sess-1',
        title: 'Confirm',
        message: 'Proceed?',
        options: [{ id: 'yes', label: 'Yes' }],
      } as AcpQuestionParams,
      attribution: { taskId: 'task_cancel_me' },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(bridge.cancelTaskInteractions('task_cancel_me', mock.adapter, 'cancelled')).toBe(1);
    await expect(qPromise).resolves.toEqual({ action: 'cancel' });
    expect(mock.updatedQuestions).toHaveLength(1);
  });
});

describe('TurnCoordinator v0.3 kernel wiring', () => {
  it('politely rejects non-bypass messages during drain while allowing bypass commands', async () => {
    const { home } = setupBotHome();
    const sessionStore = new SessionStore(home);
    const fakeClient = new FakeAcpClient();
    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({
        client: fakeClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    const drainer = new GatewayDrainer();
    await drainer.beginDrain(100);

    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager: new ChannelManager(),
      drainer,
    });
    const mock = createMockAdapter();

    try {
      await coordinator.handleInboundMessage(mock.adapter, makeMessage('hello world'));
      expect(mock.sentTexts).toHaveLength(1);
      expect(mock.sentTexts[0]).toContain('网关正在优雅排空重启');
      expect(coordinator.dispatcher.isBusy('feishu-a:p2p:oc_1')).toBe(false);

      // Non-bypass slash command is also rejected while draining
      await coordinator.handleInboundMessage(mock.adapter, makeMessage('/new'));
      expect(mock.sentTexts).toHaveLength(2);
      expect(mock.sentTexts[1]).toContain('网关正在优雅排空重启');

      // Bypass command (/status) still executes cleanly
      await coordinator.handleInboundMessage(mock.adapter, makeMessage('/status'));
      expect(mock.sentCards).toHaveLength(1);
      expect(mock.sentCards[0].title).toContain('状态面板');
    } finally {
      sessionStore.closeAll();
    }
  });

  it('switches to fallback model before side effects, records TaskLedger, emits events, and keeps persisted session.model intact', async () => {
    const { home } = setupBotHome();
    const sessionStore = new SessionStore(home);
    const fakeClient = new FakeAcpClient();
    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({
        client: fakeClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    vi.spyOn(runtimePool, 'buildMcpServers').mockReturnValue([]);

    const drainer = new GatewayDrainer();
    const modelRouter = new ModelRouter({
      fetchUsage: async () => ({ status: 'SUCCESS', groups: [] }),
    });
    const events: Array<{ type: string; data: unknown }> = [];

    let attempt = 0;
    fakeClient.onPrompt = async (sessionId, _text, emit) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('429 Too Many Requests');
      }
      emit({
        type: 'tool_call',
        sessionId,
        toolCallId: 't1',
        title: 'search',
        kind: 'read',
        status: 'completed',
      });
      emit({ type: 'text_delta', sessionId, text: 'Recovered answer' });
      return { stopReason: 'end_turn' };
    };

    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager: new ChannelManager(),
      modelRouter,
      drainer,
      onEvent: (evt) => events.push(evt),
    });
    const mock = createMockAdapter();

    try {
      await coordinator.handleInboundMessage(mock.adapter, makeMessage('Explain ACP'));
      await new Promise((r) => setTimeout(r, 80));

      expect(attempt).toBe(2);
      expect(fakeClient.disposeCalls.length).toBeGreaterThanOrEqual(1);
      expect(runtimePool.getPoolStatus().find((s) => s.botId === 'bot-a')?.activeTurns ?? 0).toBe(0);
      expect(drainer.activeCount()).toBe(0);

      const finishEvt = mock.streamEvents.find((e) => e.kind === 'finish');
      expect(finishEvt?.content).toContain('Recovered answer');
      expect(finishEvt?.content).toContain('gemini-4-helium');
      expect(finishEvt?.content).toContain('rate_limit');
      expect((finishEvt?.meta as { model?: string })?.model).toBe('gemini-4-helium');

      // Persisted session model stays primary requested model, not transient fallback
      expect(sessionStore.getSession('bot-a', 'feishu-a:p2p:oc_1')?.model).toBe('gemini-4-neon');

      // Task ledger recorded complete im_turn row
      const tasks = sessionStore.getStore('bot-a').listTaskRuns({ kind: 'im_turn' });
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        kind: 'im_turn',
        status: 'succeeded',
        sourceChannelId: 'feishu-a',
        sourceChatId: 'oc_1',
        requestedModel: 'gemini-4-neon',
        actualModel: 'gemini-4-helium',
        toolCallsCount: 1,
      });
      expect(tasks[0].fallbackReason).toContain('rate_limit');
      expect(tasks[0].durationMs).toBeGreaterThanOrEqual(0);

      expect(events.map((e) => e.type)).toEqual(
        expect.arrayContaining(['task_started', 'model_fallback', 'task_finished']),
      );

      // Now verify NO retry after text_delta side effect
      let sideEffectAttempts = 0;
      fakeClient.onPrompt = async (sessionId, _text, emit) => {
        sideEffectAttempts += 1;
        emit({ type: 'text_delta', sessionId, text: 'partial' });
        throw new Error('503 Service Unavailable');
      };

      await coordinator.handleInboundMessage(mock.adapter, makeMessage('Fail after delta'));
      await new Promise((r) => setTimeout(r, 80));
      expect(sideEffectAttempts).toBe(1);
      const latestTask = sessionStore.getStore('bot-a').listTaskRuns({ limit: 1 })[0];
      expect(latestTask.status).toBe('failed');
      expect(latestTask.errorMessage).toContain('503 Service Unavailable');
    } finally {
      sessionStore.closeAll();
    }
  });

  it('uses quota-based initial fallback from ModelRouter without clobbering persisted session.model', async () => {
    const { home } = setupBotHome();
    const sessionStore = new SessionStore(home);
    const fakeClient = new FakeAcpClient();
    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({
        client: fakeClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    vi.spyOn(runtimePool, 'buildMcpServers').mockReturnValue([]);

    const modelRouter = new ModelRouter({
      fetchUsage: async () => ({
        status: 'SUCCESS',
        groups: [
          {
            id: 'grp-neon',
            name: 'Gemini Neon',
            buckets: [
              { id: 'neon-weekly', name: 'Neon weekly', remaining_fraction: 0.02, reset_time: '' },
            ],
          },
          {
            id: 'grp-helium',
            name: 'Gemini Helium',
            buckets: [
              { id: 'helium-weekly', name: 'Helium weekly', remaining_fraction: 0.85, reset_time: '' },
            ],
          },
        ],
      }),
    });

    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager: new ChannelManager(),
      modelRouter,
    });
    const mock = createMockAdapter();

    try {
      await coordinator.handleInboundMessage(mock.adapter, makeMessage('Hello with low quota'));
      await new Promise((r) => setTimeout(r, 80));

      expect(fakeClient.currentModel).toBe('gemini-4-helium');
      expect(sessionStore.getSession('bot-a', 'feishu-a:p2p:oc_1')?.model).toBe('gemini-4-neon');

      const tasks = sessionStore.getStore('bot-a').listTaskRuns({ kind: 'im_turn' });
      expect(tasks).toHaveLength(1);
      expect(tasks[0].requestedModel).toBe('gemini-4-neon');
      expect(tasks[0].actualModel).toBe('gemini-4-helium');
      expect(tasks[0].fallbackReason).toContain('quota_low');

      const finishEvt = mock.streamEvents.find((e) => e.kind === 'finish');
      expect(finishEvt?.content).toContain('gemini-4-helium');
      expect(finishEvt?.content).toContain('quota_low');
    } finally {
      sessionStore.closeAll();
    }
  });

  it('supports cancelTask on active turn (cancelling pending approval) and stale DB tasks', async () => {
    const { home } = setupBotHome();
    const sessionStore = new SessionStore(home);
    const fakeClient = new FakeAcpClient();
    const runtimePool = new BotRuntimePool({
      customHome: home,
      clientFactory: async () => ({
        client: fakeClient as unknown as AcpClient,
        idleTimeoutMs: 60_000,
      }),
    });
    vi.spyOn(runtimePool, 'buildMcpServers').mockReturnValue([]);

    let permissionOutcome: unknown = null;
    fakeClient.onPrompt = async (sessionId, _text, _emit, client) => {
      const h = client.sessionHandlers.get(sessionId);
      permissionOutcome = await h?.onPermission?.({
        sessionId,
        toolCall: { title: 'run_command', kind: 'execute' },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      } as AcpRequestPermissionParams);
      // Throw to finish the aborted prompt loop
      throw new Error('aborted');
    };

    const coordinator = new TurnCoordinator({
      customHome: home,
      runtimePool,
      sessionStore,
      channelManager: new ChannelManager(),
    });
    const mock = createMockAdapter();

    try {
      await coordinator.handleInboundMessage(mock.adapter, makeMessage('Needs approval'));
      await new Promise((r) => setTimeout(r, 40));

      const activeTasks = sessionStore.getStore('bot-a').listTaskRuns({ activeOnly: true });
      expect(activeTasks).toHaveLength(1);
      expect(mock.sentApprovals).toHaveLength(1);

      // Cancel via TurnCoordinator.cancelTask
      const cancelled = await coordinator.cancelTask('bot-a', activeTasks[0].taskId);
      expect(cancelled).toBe(true);
      await new Promise((r) => setTimeout(r, 40));

      expect(fakeClient.cancelledSessions).toHaveLength(1);
      expect(permissionOutcome).toEqual({ outcome: { outcome: 'cancelled' } });
      expect(sessionStore.getStore('bot-a').getTaskRun(activeTasks[0].taskId)?.status).toBe(
        'cancelled',
      );
      expect(coordinator.interactionBridge.pendingCount).toBe(0);

      // Already-terminal task returns false
      expect(await coordinator.cancelTask('bot-a', activeTasks[0].taskId)).toBe(false);

      // Stale DB task not in memory gets marked cancelled
      const stale = sessionStore.getStore('bot-a').createTaskRun({
        kind: 'cron',
        status: 'running',
        title: 'Stale cron',
      });
      expect(await coordinator.cancelTask('bot-a', stale.taskId)).toBe(true);
      expect(sessionStore.getStore('bot-a').getTaskRun(stale.taskId)?.status).toBe('cancelled');
    } finally {
      sessionStore.closeAll();
    }
  });
});

describe('CommandRouter /tasks and /model fallback', () => {
  it('lists active/recent tasks and cancels by exact or unique prefix match', async () => {
    const { home } = setupBotHome();
    const sessionStore = new SessionStore(home);
    const store = sessionStore.getStore('bot-a');
    const tActive = store.createTaskRun({
      taskId: 'task_aaa111222333',
      kind: 'im_turn',
      status: 'running',
      requestedModel: 'gemini-4-neon',
      title: 'Running task',
    });
    const tDone = store.createTaskRun({
      taskId: 'task_bbb444555666',
      kind: 'cron',
      status: 'succeeded',
      requestedModel: 'gemini-4-neon',
      actualModel: 'gemini-4-helium',
      fallbackReason: 'rate_limit: 429',
      durationMs: 1500,
      title: 'Daily digest',
    });
    store.createTaskRun({
      taskId: 'task_aaazzz999000',
      kind: 'webhook',
      status: 'queued',
      title: 'Ambiguous prefix peer',
    });

    const cancelledIds: string[] = [];
    const router = new CommandRouter({
      customHome: home,
      runtimePool: {} as unknown as BotRuntimePool,
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
      onCancelTask: async (_botId, taskId) => {
        cancelledIds.push(taskId);
        store.finishTaskRun(taskId, { status: 'cancelled' });
        return true;
      },
    });
    const mock = createMockAdapter();
    const ensureSession = async () => ({ sessionId: 's1', configOptions: [] });

    try {
      await router.handleTextCommand(mock.adapter, makeMessage('/tasks recent'), ensureSession);
      expect(mock.sentCards[0].markdown).toContain('task_bbb4445');
      expect(mock.sentCards[0].markdown).toContain('gemini-4-helium');
      expect(mock.sentCards[0].markdown).toContain('1.5s');

      await router.handleTextCommand(mock.adapter, makeMessage('/tasks active'), ensureSession);
      expect(mock.sentCards[1].markdown).toContain('task_aaa1112');
      expect(mock.sentCards[1].markdown).not.toContain('task_bbb4445');

      // Ambiguous prefix rejected
      await router.handleTextCommand(mock.adapter, makeMessage('/tasks cancel task_aaa'), ensureSession);
      expect(mock.sentTexts.at(-1)).toContain('匹配到多个任务');

      // Unique prefix cancels active task
      await router.handleTextCommand(mock.adapter, makeMessage('/tasks cancel task_aaa111'), ensureSession);
      expect(cancelledIds).toEqual([tActive.taskId]);
      expect(mock.sentTexts.at(-1)).toContain('已取消任务');

      // Terminal task rejected cleanly
      await router.handleTextCommand(
        mock.adapter,
        makeMessage(`/tasks cancel ${tDone.taskId}`),
        ensureSession,
      );
      expect(mock.sentTexts.at(-1)).toContain('已结束');
    } finally {
      sessionStore.closeAll();
    }
  });

  it('persists /model fallback list|set|on|off|clear|quota changes via BotRegistry', async () => {
    const { home, registry } = setupBotHome();
    const sessionStore = new SessionStore(home);
    const router = new CommandRouter({
      customHome: home,
      runtimePool: {} as unknown as BotRuntimePool,
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
    });
    const mock = createMockAdapter();
    const ensureSession = async () => ({ sessionId: 's1', configOptions: [] });

    try {
      await router.handleTextCommand(mock.adapter, makeMessage('/model fallback list'), ensureSession);
      expect(mock.sentCards[0].title).toContain('模型回退配置');
      expect(mock.sentCards[0].markdown).toContain('gemini-4-helium');

      await router.handleTextCommand(
        mock.adapter,
        makeMessage('/model fallback set claude-sonnet-4-6, gemini-4-helium, claude-sonnet-4-6'),
        ensureSession,
      );
      expect(registry.getBot('bot-a').runtime.fallbackModels).toEqual([
        'claude-sonnet-4-6',
        'gemini-4-helium',
      ]);

      await router.handleTextCommand(mock.adapter, makeMessage('/model fallback off'), ensureSession);
      expect(registry.getBot('bot-a').runtime.autoFallback.enabled).toBe(false);

      await router.handleTextCommand(mock.adapter, makeMessage('/model fallback on'), ensureSession);
      expect(registry.getBot('bot-a').runtime.autoFallback.enabled).toBe(true);

      await router.handleTextCommand(
        mock.adapter,
        makeMessage('/model fallback quota 15'),
        ensureSession,
      );
      expect(registry.getBot('bot-a').runtime.autoFallback.onQuotaBelowPct).toBe(15);

      await router.handleTextCommand(
        mock.adapter,
        makeMessage('/model fallback quota 99'),
        ensureSession,
      );
      expect(mock.sentTexts.at(-1)).toContain('0–95');
      expect(registry.getBot('bot-a').runtime.autoFallback.onQuotaBelowPct).toBe(15);

      await router.handleTextCommand(mock.adapter, makeMessage('/model fallback clear'), ensureSession);
      expect(registry.getBot('bot-a').runtime.fallbackModels).toEqual([]);
    } finally {
      sessionStore.closeAll();
    }
  });
});
