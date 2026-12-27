import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { initHomeStorage, loadGlobalConfig, saveGlobalConfig } from '../../src/config/store.js';
import { AgyBotGateway } from '../../src/gateway/daemon.js';
import type { AcpClient, SessionInteractionHandlers } from '../../src/runtime/acp-client.js';
import type {
  AcpContentBlock,
  AcpRequestPermissionParams,
  AcpStreamEvent,
} from '../../src/runtime/acp-protocol.js';
import type { ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import type { ApprovalPrompt, ChannelStreamHandle, InboundMessage } from '../../src/semantic/types.js';

function makeTempHome(): { home: string; token: string } {
  const home = mkdtempSync(join(tmpdir(), 'agy-bot-v04-e2e-'));
  initHomeStorage(home);
  const cfg = loadGlobalConfig(home);
  saveGlobalConfig(
    {
      ...cfg,
      controlPlane: {
        ...cfg.controlPlane,
        port: 0,
      },
      watchdog: {
        ...cfg.watchdog,
        enabled: false,
      },
    },
    home,
  );
  return { home, token: cfg.controlPlane.token };
}

interface FakeAcpClientHandle {
  client: AcpClient;
  triggerPermission: (sessionId: string, params: AcpRequestPermissionParams) => Promise<unknown>;
  cancelCalls: string[];
  newSessionCalls: Array<{ cwd: string; mcpServers: unknown[] }>;
}

function makeFakeAcpClient(opts: {
  promptImpl: (args: {
    sessionId: string;
    prompt: AcpContentBlock[];
    onUpdate: (evt: AcpStreamEvent) => void;
    handle: FakeAcpClientHandle;
  }) => Promise<{ stopReason: string }>;
}): FakeAcpClientHandle {
  let seq = 1;
  const sessionHandlers = new Map<string, SessionInteractionHandlers>();
  const cancelCalls: string[] = [];
  const newSessionCalls: Array<{ cwd: string; mcpServers: unknown[] }> = [];

  const handle: FakeAcpClientHandle = {
    cancelCalls,
    newSessionCalls,
    client: null as unknown as AcpClient,
    triggerPermission: async (sessionId, params) => {
      const h = sessionHandlers.get(sessionId);
      if (!h?.onPermission) {
        return { outcome: { outcome: 'cancelled' } };
      }
      return await h.onPermission(params);
    },
  };

  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(...args);
    }
  };

  const client = {
    isRunning: true,
    on(event: string, fn: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return client;
    },
    once(event: string, fn: (...args: unknown[]) => void) {
      const wrapper = (...args: unknown[]) => {
        client.off(event, wrapper);
        fn(...args);
      };
      return client.on(event, wrapper);
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
      return client;
    },
    registerSessionHandlers(sessionId: string, handlers: SessionInteractionHandlers) {
      sessionHandlers.set(sessionId, handlers);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        if (sessionHandlers.get(sessionId) === handlers) {
          sessionHandlers.delete(sessionId);
        }
      };
    },
    async newSession(params: { cwd: string; mcpServers?: unknown[] }) {
      newSessionCalls.push({ cwd: params.cwd, mcpServers: params.mcpServers ?? [] });
      return { sessionId: `sess_${seq++}`, configOptions: [] };
    },
    async loadSession(sessionId: string, cwd: string, mcpServers: unknown[]) {
      newSessionCalls.push({ cwd, mcpServers });
      return { sessionId, configOptions: [] };
    },
    async resumeSession(sessionId: string, cwd: string, mcpServers: unknown[]) {
      newSessionCalls.push({ cwd, mcpServers });
      return { sessionId, configOptions: [] };
    },
    async setConfigOption() {
      return { configOptions: [] };
    },
    async cancel(sessionId: string) {
      cancelCalls.push(sessionId);
    },
    async prompt(sessionId: string, prompt: AcpContentBlock[]) {
      return await opts.promptImpl({
        sessionId,
        prompt,
        handle,
        onUpdate: (evt) => emit('session_update', evt),
      });
    },
    async stop() {
      (client as { isRunning: boolean }).isRunning = false;
    },
  } as unknown as AcpClient;

  handle.client = client;
  return handle;
}

function makeFakeAdapter(botId: string, channelId: string) {
  const sentTexts: string[] = [];
  const sentStatusCards: Array<{ title: string; markdown: string }> = [];
  const approvalCards: Array<{ requestId: string; prompt: ApprovalPrompt }> = [];
  const updatedApprovals: Array<{ requestId: string; decision: unknown }> = [];

  const stream: ChannelStreamHandle = {
    messageId: 'stream_1',
    setContent: vi.fn(async () => undefined),
    pushProgress: vi.fn(async () => undefined),
    rotate: vi.fn(async () => undefined),
    interactionPresented: vi.fn(),
    finish: vi.fn(async () => ({ providerMessageIds: ['msg_final'] })),
    abort: vi.fn(async () => undefined),
  };

  const adapter = {
    botId,
    channelId,
    type: 'feishu',
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getStatus: () => ({ connected: true, state: 'connected', lastError: null }),
    openStream: vi.fn(async () => stream),
    sendText: vi.fn(async (_target, text: string) => {
      sentTexts.push(text);
      return `msg_${sentTexts.length}`;
    }),
    sendApprovalCard: vi.fn(async (_target, prompt: ApprovalPrompt) => {
      approvalCards.push({ requestId: prompt.requestId, prompt });
      return { cardId: `card_${prompt.requestId}`, messageId: `msg_${prompt.requestId}` };
    }),
    updateApprovalCard: vi.fn(async (_ref, prompt: ApprovalPrompt, decision: unknown) => {
      updatedApprovals.push({ requestId: prompt.requestId, decision });
    }),
    sendQuestionCard: vi.fn(),
    updateQuestionCard: vi.fn(),
    sendEvolutionProposalCard: vi.fn(),
    updateEvolutionProposalCard: vi.fn(),
    sendMenuCard: vi.fn(),
    sendStatusCard: vi.fn(async (_target, title: string, markdown: string) => {
      sentStatusCards.push({ title, markdown });
      return 'status_card';
    }),
    sendArtifact: vi.fn(async () => undefined),
  } as unknown as ChannelAdapter;

  return { adapter, sentTexts, sentStatusCards, approvalCards, updatedApprovals, stream };
}

function makeInbound(botId: string, channelId: string, text: string, userId = 'ou_owner'): InboundMessage {
  return {
    messageId: `in_${Math.random().toString(36).slice(2, 8)}`,
    channelId,
    channelType: 'feishu',
    chatId: 'oc_room',
    chatType: 'p2p',
    senderId: userId,
    text,
    attachments: [],
    mentionsBot: true,
    target: {
      channelId,
      channelType: 'feishu',
      chatId: 'oc_room',
      chatType: 'p2p',
      chatKey: `${channelId}:p2p:oc_room`,
    },
  };
}

function setupMultiBotRegistry(home: string): void {
  const registry = new BotRegistry(home);
  registry.createBot({ id: 'chief', name: 'Chief', defaultMode: 'default' });
  registry.createBot({ id: 'researcher', name: 'Researcher', defaultMode: 'default' });
  registry.createBot({ id: 'analyst', name: 'Analyst', defaultMode: 'default' });

  registry.updateBot('chief', (b) => ({
    ...b,
    runtime: { ...b.runtime, approvalPolicy: 'strict' },
    delegation: {
      ...b.delegation,
      enabled: true,
      allowedTargets: ['researcher'],
      maxDepth: 3,
      maxConcurrentOutgoing: 3,
      maxConcurrentIncoming: 2,
      defaultSyncTimeoutSec: 30,
    },
    channels: [
      {
        id: 'feishu-chief',
        type: 'feishu',
        enabled: true,
        appId: 'cli_test',
        appSecret: 'secret_test',
        domain: 'feishu',
        access: {
          dmPolicy: 'allowlist',
          allowedUsers: ['ou_owner'],
          groupPolicy: 'mention',
          allowedGroups: [],
        },
        ux: {
          enableLiveCot: true,
          enableSlashPanelSync: false,
          showToolDetails: true,
          showStopButton: true,
          showFooterStats: true,
          completionNotify: false,
          completionNotifyMinSeconds: 30,
        },
      },
    ],
  }));

  registry.updateBot('researcher', (b) => ({
    ...b,
    runtime: { ...b.runtime, approvalPolicy: 'strict' },
    delegation: {
      ...b.delegation,
      enabled: true,
      allowedTargets: ['analyst'],
      maxDepth: 3,
      maxConcurrentOutgoing: 2,
      maxConcurrentIncoming: 2,
      defaultSyncTimeoutSec: 30,
    },
  }));

  registry.updateBot('analyst', (b) => ({
    ...b,
    runtime: { ...b.runtime, approvalPolicy: 'turbo' },
    delegation: {
      ...b.delegation,
      enabled: false,
      allowedTargets: [],
      maxDepth: 3,
      maxConcurrentOutgoing: 1,
      maxConcurrentIncoming: 2,
      defaultSyncTimeoutSec: 30,
    },
  }));
}

function extractMcpEnv(mcpServers: unknown[], name = 'hermes-memory'): Record<string, string> {
  const entry = mcpServers.find(
    (s) => (s as { name?: string }).name === name,
  ) as { env?: Array<{ name: string; value: string }> } | undefined;
  const out: Record<string, string> = {};
  for (const item of entry?.env ?? []) {
    out[item.name] = item.value;
  }
  return out;
}

describe('v0.4 end-to-end delegation wiring on AgyBotGateway', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('wires IM /ask -> DelegationCoordinator -> target ACP and propagates MCP delegation context across nested chains', async () => {
    const { home } = makeTempHome();
    dirs.push(home);
    setupMultiBotRegistry(home);

    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });
    const fakeChief = makeFakeAdapter('chief', 'feishu-chief');
    gateway.channelManager.register(fakeChief.adapter);

    const chiefAcp = makeFakeAcpClient({
      promptImpl: async ({ sessionId, onUpdate }) => {
        onUpdate({ sessionId, type: 'text_delta', text: 'Chief reply' });
        return { stopReason: 'end_turn' };
      },
    });
    const researcherAcp = makeFakeAcpClient({
      promptImpl: async ({ sessionId, onUpdate }) => {
        onUpdate({ sessionId, type: 'text_delta', text: 'Researcher findings: OK' });
        return { stopReason: 'end_turn' };
      },
    });
    const analystAcp = makeFakeAcpClient({
      promptImpl: async ({ sessionId, onUpdate }) => {
        onUpdate({ sessionId, type: 'text_delta', text: 'Analyst verdict: PASS' });
        return { stopReason: 'end_turn' };
      },
    });

    vi.spyOn(gateway.runtimePool, 'getClient').mockImplementation(async (botId) => {
      if (botId === 'chief') return chiefAcp.client;
      if (botId === 'researcher') return researcherAcp.client;
      return analystAcp.client;
    });

    await gateway.start();
    try {
      // 1) Live IM turn on chief should pass AGY_BOT_CALL_CHAIN / PARENT_TASK_ID / ORIGIN_* to hermes-memory MCP
      await gateway.turnCoordinator.handleInboundMessage(
        fakeChief.adapter,
        makeInbound('chief', 'feishu-chief', 'Hello chief'),
      );
      await vi.waitFor(() => {
        expect(chiefAcp.newSessionCalls).toHaveLength(1);
        const imTasks = gateway.sessionStore.getStore('chief').listTaskRuns({ kind: 'im_turn' });
        expect(imTasks).toHaveLength(1);
        expect(imTasks[0].status).toBe('succeeded');
      });
      const chiefEnv = extractMcpEnv(chiefAcp.newSessionCalls[0].mcpServers);
      expect(JSON.parse(chiefEnv.AGY_BOT_CALL_CHAIN)).toEqual(['chief']);
      expect(chiefEnv.AGY_BOT_PARENT_TASK_ID).toBeTruthy();
      expect(chiefEnv.AGY_BOT_ORIGIN_CHANNEL_ID).toBe('feishu-chief');
      expect(chiefEnv.AGY_BOT_ORIGIN_CHAT_ID).toBe('oc_room');
      expect(chiefEnv.AGY_BOT_ORIGIN_CHAT_TYPE).toBe('p2p');
      expect(chiefEnv.AGY_BOT_ORIGIN_USER_ID).toBe('ou_owner');

      // 2) IM /ask routes through TurnCoordinator -> DelegationCoordinator -> researcher ACP
      await gateway.turnCoordinator.handleInboundMessage(
        fakeChief.adapter,
        makeInbound('chief', 'feishu-chief', '/ask researcher Summarize roadmap'),
      );
      expect(
        fakeChief.sentStatusCards.some((c) => c.markdown.includes('Researcher findings: OK')),
      ).toBe(true);

      const chiefTasks = gateway.sessionStore.getStore('chief').listTaskRuns({ kind: 'delegation' });
      expect(chiefTasks).toHaveLength(1);
      expect(chiefTasks[0].targetBotId).toBe('researcher');
      expect(chiefTasks[0].status).toBe('succeeded');

      const researcherEnv = extractMcpEnv(researcherAcp.newSessionCalls[0].mcpServers);
      expect(JSON.parse(researcherEnv.AGY_BOT_CALL_CHAIN)).toEqual(['chief', 'researcher']);
      expect(researcherEnv.AGY_BOT_PARENT_TASK_ID).toBe(chiefTasks[0].taskId);
      expect(researcherEnv.AGY_BOT_ORIGIN_USER_ID).toBe('ou_owner');

      // 3) Nested delegation researcher -> analyst extends callChain to ['chief', 'researcher', 'analyst']
      const nested = await gateway.delegationCoordinator.delegate({
        sourceBotId: 'researcher',
        targetBotId: 'analyst',
        task: 'Verify conclusions',
        mode: 'sync',
        callChain: JSON.parse(researcherEnv.AGY_BOT_CALL_CHAIN),
        parentTaskId: researcherEnv.AGY_BOT_PARENT_TASK_ID,
        originChannelId: researcherEnv.AGY_BOT_ORIGIN_CHANNEL_ID,
        originChatId: researcherEnv.AGY_BOT_ORIGIN_CHAT_ID,
        originChatType: researcherEnv.AGY_BOT_ORIGIN_CHAT_TYPE as 'p2p',
        originUserId: researcherEnv.AGY_BOT_ORIGIN_USER_ID,
      });
      expect(nested.status).toBe('succeeded');
      expect(nested.response).toContain('Analyst verdict: PASS');
      const analystEnv = extractMcpEnv(analystAcp.newSessionCalls[0].mcpServers);
      expect(JSON.parse(analystEnv.AGY_BOT_CALL_CHAIN)).toEqual(['chief', 'researcher', 'analyst']);
      expect(analystEnv.AGY_BOT_PARENT_TASK_ID).toBe(nested.taskId);
    } finally {
      await gateway.stop();
    }
  });

  it('shares InteractionBridge so proxied sub-bot approvals resolve via both IM card action and Control Plane API', async () => {
    const { home, token } = makeTempHome();
    dirs.push(home);
    setupMultiBotRegistry(home);

    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });
    const fakeChief = makeFakeAdapter('chief', 'feishu-chief');
    gateway.channelManager.register(fakeChief.adapter);

    let callIndex = 0;
    const researcherAcp = makeFakeAcpClient({
      promptImpl: async ({ sessionId, onUpdate, handle }) => {
        callIndex += 1;
        const perm = (await handle.triggerPermission(sessionId, {
          sessionId,
          toolCall: { title: `Run check #${callIndex}`, kind: 'execute', rawInput: { cmd: `echo ${callIndex}` } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        })) as { outcome: { outcome: string; optionId?: string } };
        onUpdate({
          sessionId,
          type: 'text_delta',
          text: `Decision:${perm.outcome.optionId ?? perm.outcome.outcome}`,
        });
        return { stopReason: 'end_turn' };
      },
    });
    vi.spyOn(gateway.runtimePool, 'getClient').mockResolvedValue(researcherAcp.client);

    await gateway.start();
    try {
      const headers = {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      };

      // Flow A: resolve proxied sub-bot approval via Control Plane POST /api/v1/interactions/:id/respond
      const cpDelegation = gateway.delegationCoordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'researcher',
        task: 'Needs CP approval',
        mode: 'sync',
        originChannelId: 'feishu-chief',
        originChatId: 'oc_room',
        originChatType: 'p2p',
        originUserId: 'ou_owner',
      });
      await vi.waitFor(() => {
        expect(fakeChief.approvalCards).toHaveLength(1);
      });
      const req1 = fakeChief.approvalCards[0].requestId;

      const graphResp = await fetch(`${gateway.controlServer.baseUrl}/api/v1/delegations/graph`, { headers });
      expect(graphResp.status).toBe(200);
      const graphData = (await graphResp.json()) as { pendingInteractions: Array<{ interactionId: string; delegatedByBotId?: string }> };
      expect(graphData.pendingInteractions).toEqual([
        expect.objectContaining({ interactionId: req1, delegatedByBotId: 'chief' }),
      ]);

      const respondResp = await fetch(
        `${gateway.controlServer.baseUrl}/api/v1/interactions/${encodeURIComponent(req1)}/respond`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ decision: 'allow' }),
        },
      );
      expect(respondResp.status).toBe(200);
      const res1 = await cpDelegation;
      expect(res1.status).toBe('succeeded');
      expect(res1.response).toBe('Decision:allow_once');
      expect(gateway.interactionBridge.pendingCount).toBe(0);

      // Flow B: resolve proxied sub-bot approval via IM handleCardAction on shared InteractionBridge
      const imDelegation = gateway.delegationCoordinator.delegate({
        sourceBotId: 'chief',
        targetBotId: 'researcher',
        task: 'Needs IM approval',
        mode: 'sync',
        originChannelId: 'feishu-chief',
        originChatId: 'oc_room',
        originChatType: 'p2p',
        originUserId: 'ou_owner',
      });
      await vi.waitFor(() => {
        expect(fakeChief.approvalCards).toHaveLength(2);
      });
      const req2 = fakeChief.approvalCards[1].requestId;

      await gateway.turnCoordinator.handleCardAction(fakeChief.adapter, {
        channelId: 'feishu-chief',
        operatorId: 'ou_owner',
        messageId: `msg_${req2}`,
        chatId: 'oc_room',
        value: {
          kind: 'approval',
          requestId: req2,
          optionId: 'reject_once',
          label: 'Reject',
        },
      });
      const res2 = await imDelegation;
      expect(res2.status).toBe('succeeded');
      expect(res2.response).toBe('Decision:reject_once');
      expect(fakeChief.updatedApprovals).toHaveLength(2);
    } finally {
      await gateway.stop();
    }
  });

  it('wires Control Plane internal delegation routes and unified cancelTask without hijacking active IM turns', async () => {
    const { home, token } = makeTempHome();
    dirs.push(home);
    setupMultiBotRegistry(home);

    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });
    const fakeChief = makeFakeAdapter('chief', 'feishu-chief');
    gateway.channelManager.register(fakeChief.adapter);

    let promptEntered!: () => void;
    const promptEnteredPromise = new Promise<void>((resolve) => {
      promptEntered = resolve;
    });
    let releaseAsync!: () => void;
    const researcherAcp = makeFakeAcpClient({
      promptImpl: async () => {
        promptEntered();
        await new Promise<void>((resolve) => {
          releaseAsync = resolve;
        });
        return { stopReason: 'cancelled' };
      },
    });
    const origCancel = researcherAcp.client.cancel.bind(researcherAcp.client);
    researcherAcp.client.cancel = async (sessionId: string) => {
      await origCancel(sessionId);
      releaseAsync?.();
    };
    vi.spyOn(gateway.runtimePool, 'getClient').mockResolvedValue(researcherAcp.client);

    await gateway.start();
    try {
      const headers = {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      };

      const targetsResp = await fetch(
        `${gateway.controlServer.baseUrl}/api/v1/internal/delegations/targets?botId=chief`,
        { headers },
      );
      expect(targetsResp.status).toBe(200);
      const targetsJson = (await targetsResp.json()) as { targets: Array<{ id: string }> };
      expect(targetsJson.targets.map((t) => t.id)).toEqual(['researcher']);

      const runResp = await fetch(
        `${gateway.controlServer.baseUrl}/api/v1/internal/delegations/run`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            sourceBotId: 'chief',
            targetBotId: 'researcher',
            task: 'Long async job',
            mode: 'async',
          }),
        },
      );
      expect(runResp.status).toBe(200);
      const { result: started } = (await runResp.json()) as {
        ok: boolean;
        result: { taskId: string; status: string };
      };
      expect(started.status).toBe('running');

      await vi.waitFor(() => {
        expect(gateway.delegationCoordinator.listActiveDelegations()).toHaveLength(1);
      });
      await promptEnteredPromise;

      const statusResp = await fetch(
        `${gateway.controlServer.baseUrl}/api/v1/internal/delegations/tasks/${encodeURIComponent(started.taskId)}?botId=chief`,
        { headers },
      );
      expect(statusResp.status).toBe(200);

      // Cancel active async delegation via unified gateway.cancelTask
      const cancelled = await gateway.cancelTask('chief', started.taskId);
      expect(cancelled).toBe(true);
      releaseAsync?.();
      expect(researcherAcp.cancelCalls.length).toBeGreaterThanOrEqual(1);
      expect(gateway.sessionStore.getStore('chief').getTaskRun(started.taskId)?.status).toBe(
        'cancelled',
      );

      // Regression: active im_turn row must NOT be cancelled by DelegationCoordinator stale-DB fallback
      const imTask = gateway.sessionStore
        .getStore('chief')
        .createTaskRun({ kind: 'im_turn', status: 'running', title: 'Live IM Turn' });
      const turnCancelSpy = vi
        .spyOn(gateway.turnCoordinator, 'cancelTask')
        .mockResolvedValueOnce(true);
      expect(await gateway.cancelTask('chief', imTask.taskId)).toBe(true);
      expect(turnCancelSpy).toHaveBeenCalledWith('chief', imTask.taskId);
    } finally {
      releaseAsync?.();
      await gateway.stop();
    }
  });
});
