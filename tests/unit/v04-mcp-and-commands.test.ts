import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { WorkspaceSync } from '../../src/bots/workspace-sync.js';
import { createHermesMcpServer, parseCallChainEnv } from '../../src/mcp/hermes-mcp-server.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { composeSystemPromptAppend } from '../../src/runtime/prompt-composer.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import type { ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import {
  CommandRouter,
  isBypassCommand,
  parseAskArgs,
  type CommandDelegationRequest,
  type CommandDelegationResult,
} from '../../src/semantic/command-router.js';
import { buildTaskHierarchyLines } from '../../src/semantic/commands/delegation.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import type { DeliveryTarget, InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];
const activeServers: Array<{ close: () => Promise<void> }> = [];
const savedEnv = new Map<string, string | undefined>();

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-v04-mcp-cmd-'));
  tempDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function restoreEnv(): void {
  for (const [key, val] of savedEnv.entries()) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  savedEnv.clear();
}

async function connectInMemoryMcp(botId: string, home: string) {
  const server = createHermesMcpServer(botId, home);
  const client = new Client({ name: 'v04-test-client', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

interface RecordedRequest {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}

async function startMockControlPlane(
  handler: (req: RecordedRequest) => { status: number; body: unknown },
): Promise<{ url: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown = undefined;
      if (raw) {
        try {
          parsedBody = JSON.parse(raw);
        } catch {
          parsedBody = raw;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        auth: req.headers.authorization,
        body: parsedBody,
      };
      requests.push(recorded);
      const out = handler(recorded);
      res.statusCode = out.status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(out.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock control plane');
  }
  activeServers.push({
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  });
  return { url: `http://127.0.0.1:${addr.port}`, requests };
}

function makeTarget(chatKey = 'feishu:ch-1:chat-1'): DeliveryTarget {
  return {
    channelId: 'ch-1',
    chatId: 'chat-1',
    chatType: 'p2p',
    chatKey,
  };
}

function makeInbound(text: string, target = makeTarget()): InboundMessage {
  return {
    eventId: 'ev-1',
    messageId: 'msg-1',
    channelId: target.channelId,
    channelType: 'feishu',
    chatId: target.chatId,
    chatType: target.chatType,
    senderId: 'user-1',
    text,
    mentionsBot: true,
    attachments: [],
    receivedAt: Date.now(),
    target,
  };
}

function makeMockAdapter(botId = 'chief', type: 'feishu' | 'weixin' = 'feishu') {
  const texts: string[] = [];
  const cards: Array<{ title: string; markdown: string }> = [];
  const adapter = {
    botId,
    channelId: 'ch-1',
    type,
    sendText: vi.fn(async (_t: DeliveryTarget, text: string) => {
      texts.push(text);
    }),
    sendStatusCard: vi.fn(async (_t: DeliveryTarget, title: string, markdown: string) => {
      cards.push({ title, markdown });
    }),
    sendMenuCard: vi.fn(async () => undefined),
    updateEvolutionProposalCard: vi.fn(async () => undefined),
    getStatus: vi.fn(() => ({ state: 'connected' })),
  } as unknown as ChannelAdapter;
  return { adapter, texts, cards };
}

const noopEnsureSession = async () => ({ sessionId: 'sess-1', configOptions: [] });

afterEach(async () => {
  restoreEnv();
  for (const srv of activeServers.splice(0)) {
    await srv.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.4 conditional delegation MCP tools', () => {
  it('registers ZERO delegation tools when disabled or allowedTargets is empty (fail-closed)', async () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'disabled-bot', name: 'Disabled' });
    registry.createBot({ id: 'empty-targets-bot', name: 'Empty' });
    registry.updateBot('empty-targets-bot', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: true, allowedTargets: [] },
    }));

    const conn1 = await connectInMemoryMcp('disabled-bot', home);
    const conn2 = await connectInMemoryMcp('empty-targets-bot', home);
    const connMissing = await connectInMemoryMcp('ghost-bot', home);
    try {
      for (const conn of [conn1, conn2, connMissing]) {
        const names = (await conn.client.listTools()).tools.map((t) => t.name);
        expect(names).not.toContain('bot_list');
        expect(names).not.toContain('bot_delegate');
        expect(names).not.toContain('bot_task_status');
        expect(names).not.toContain('bot_task_cancel');
        expect(names).toContain('memory_read');
      }
    } finally {
      await conn1.close();
      await conn2.close();
      await connMissing.close();
    }
  });

  it('exposes all 4 delegation tools and falls back to BotRegistry for bot_list when control URL absent', async () => {
    setEnv('AGY_BOT_CONTROL_URL', undefined);
    setEnv('AGY_BOT_CONTROL_TOKEN', undefined);

    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.createBot({ id: 'coder', name: 'Coder Bot', description: 'Writes TypeScript' });
    registry.updateBot('chief', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: true, allowedTargets: ['coder', 'unknown-bot'] },
    }));

    const conn = await connectInMemoryMcp('chief', home);
    try {
      const names = (await conn.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('bot_list');
      expect(names).toContain('bot_delegate');
      expect(names).toContain('bot_task_status');
      expect(names).toContain('bot_task_cancel');

      const res = await conn.client.callTool({ name: 'bot_list', arguments: {} });
      const data = JSON.parse(((res.content as Array<{ text?: string }>)[0]?.text) ?? '{}');
      expect(data.source).toBe('registry-fallback');
      expect(data.targets).toEqual([
        {
          id: 'coder',
          name: 'Coder Bot',
          description: 'Writes TypeScript',
          running: false,
          activeTurns: 0,
        },
        {
          id: 'unknown-bot',
          name: 'unknown-bot',
          description: '',
          running: false,
          activeTurns: 0,
        },
      ]);

      // bot_delegate still returns structured error when control plane env is missing
      const delRes = await conn.client.callTool({
        name: 'bot_delegate',
        arguments: { targetBotId: 'coder', task: 'Run tests' },
      });
      expect(delRes.isError).toBe(true);
      const delData = JSON.parse(((delRes.content as Array<{ text?: string }>)[0]?.text) ?? '{}');
      expect(delData.ok).toBe(false);
      expect(delData.status).toBe(503);
    } finally {
      await conn.close();
    }
  });

  it('bridges bot_list, bot_delegate, bot_task_status, bot_task_cancel over HTTP Bearer auth and blocks disallowed targets locally', async () => {
    const mock = await startMockControlPlane((req) => {
      if (req.method === 'GET' && req.url.startsWith('/api/v1/internal/delegations/targets')) {
        return {
          status: 200,
          body: {
            targets: [{ id: 'coder', name: 'Coder', description: 'Code', running: true, activeTurns: 1 }],
          },
        };
      }
      if (req.method === 'POST' && req.url === '/api/v1/internal/delegations/run') {
        return {
          status: 200,
          body: {
            ok: true,
            result: {
              taskId: 'del-123',
              sessionId: 'sess-coder-1',
              targetBotId: 'coder',
              status: 'succeeded',
              response: 'All checks pass',
              durationMs: 2400,
            },
          },
        };
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v1/internal/delegations/tasks/del-123')) {
        return {
          status: 200,
          body: { ok: true, task: { taskId: 'del-123', status: 'running' } },
        };
      }
      if (req.method === 'POST' && req.url === '/api/v1/internal/delegations/tasks/del-123/cancel') {
        return { status: 200, body: { ok: true, cancelled: true } };
      }
      return { status: 404, body: { error: 'Not found' } };
    });

    setEnv('AGY_BOT_CONTROL_URL', mock.url);
    setEnv('AGY_BOT_CONTROL_TOKEN', 'secret-token-123456');
    setEnv('AGY_BOT_CALL_CHAIN', JSON.stringify(['chief', 'planner']));
    setEnv('AGY_BOT_PARENT_TASK_ID', 'parent-task-01');
    setEnv('AGY_BOT_CHAT_KEY', 'feishu:ch-1:chat-9');
    setEnv('AGY_BOT_ORIGIN_CHANNEL_ID', 'ch-1');
    setEnv('AGY_BOT_ORIGIN_CHAT_ID', 'chat-9');
    setEnv('AGY_BOT_ORIGIN_CHAT_TYPE', 'group');
    setEnv('AGY_BOT_ORIGIN_USER_ID', 'ou_alice');

    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.createBot({ id: 'coder', name: 'Coder' });
    registry.updateBot('chief', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: true, allowedTargets: ['coder'] },
    }));

    const conn = await connectInMemoryMcp('chief', home);
    try {
      // Disallowed target blocked locally without making any HTTP call
      const denied = await conn.client.callTool({
        name: 'bot_delegate',
        arguments: { targetBotId: 'ops', task: 'Restart prod' },
      });
      expect(denied.isError).toBe(true);
      expect(mock.requests.length).toBe(0);

      // bot_list
      const listRes = await conn.client.callTool({ name: 'bot_list', arguments: {} });
      const listData = JSON.parse(((listRes.content as Array<{ text?: string }>)[0]?.text) ?? '{}');
      expect(listData.targets[0].running).toBe(true);

      // bot_delegate
      const runRes = await conn.client.callTool({
        name: 'bot_delegate',
        arguments: {
          targetBotId: 'coder',
          task: 'Fix bug',
          mode: 'sync',
          continueLatest: true,
          timeoutSec: 120,
        },
      });
      const runData = JSON.parse(((runRes.content as Array<{ text?: string }>)[0]?.text) ?? '{}');
      expect(runData.ok).toBe(true);
      expect(runData.result.taskId).toBe('del-123');

      // bot_task_status
      const statusRes = await conn.client.callTool({
        name: 'bot_task_status',
        arguments: { taskId: 'del-123' },
      });
      expect(JSON.parse(((statusRes.content as Array<{ text?: string }>)[0]?.text) ?? '{}').ok).toBe(
        true,
      );

      // bot_task_cancel
      const cancelRes = await conn.client.callTool({
        name: 'bot_task_cancel',
        arguments: { taskId: 'del-123' },
      });
      expect(
        JSON.parse(((cancelRes.content as Array<{ text?: string }>)[0]?.text) ?? '{}').cancelled,
      ).toBe(true);

      // Verify Bearer auth & exact request payloads
      expect(mock.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        'GET /api/v1/internal/delegations/targets?botId=chief',
        'POST /api/v1/internal/delegations/run',
        'GET /api/v1/internal/delegations/tasks/del-123?botId=chief',
        'POST /api/v1/internal/delegations/tasks/del-123/cancel',
      ]);
      for (const req of mock.requests) {
        expect(req.auth).toBe('Bearer secret-token-123456');
      }
      expect(mock.requests[1].body).toEqual({
        sourceBotId: 'chief',
        targetBotId: 'coder',
        task: 'Fix bug',
        mode: 'sync',
        continueLatest: true,
        timeoutSec: 120,
        callChain: ['chief', 'planner'],
        parentTaskId: 'parent-task-01',
        sourceChatKey: 'feishu:ch-1:chat-9',
        originChannelId: 'ch-1',
        originChatId: 'chat-9',
        originChatType: 'group',
        originUserId: 'ou_alice',
      });
      expect(mock.requests[3].body).toEqual({ botId: 'chief' });
    } finally {
      await conn.close();
    }
  });

  it('parses AGY_BOT_CALL_CHAIN from JSON array or CSV', () => {
    expect(parseCallChainEnv('["a", "b"]')).toEqual(['a', 'b']);
    expect(parseCallChainEnv('a, b , c')).toEqual(['a', 'b', 'c']);
    expect(parseCallChainEnv('')).toEqual([]);
    expect(parseCallChainEnv('[invalid')).toEqual(['[invalid']);
  });
});

describe('v0.4 MCP delegation context env & prompt composition', () => {
  it('passes optional delegationContext env vars cleanly while staying backward-compatible', () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    const bot = registry.getBot('chief');
    const ws = new WorkspaceSync(home);

    // Without delegationContext
    const plain = ws.buildAcpMcpServers(bot, { activeTurnChatKey: 'chat-key-1' });
    const plainEnv = new Map(plain[0].env!.map((e) => [e.name, e.value]));
    expect(plainEnv.get('AGY_BOT_CHAT_KEY')).toBe('chat-key-1');
    expect(plainEnv.has('AGY_BOT_CALL_CHAIN')).toBe(false);
    expect(plainEnv.has('AGY_BOT_ORIGIN_USER_ID')).toBe(false);

    // With delegationContext through BotRuntimePool.buildMcpServers
    const pool = new BotRuntimePool({
      customHome: home,
      controlUrl: 'http://127.0.0.1:18790',
      controlToken: 'tok-1234567890123456',
    });
    const servers = pool.buildMcpServers('chief', 'chat-key-2', {
      callChain: ['chief'],
      parentTaskId: 'task-p1',
      originChannelId: 'feishu-main',
      originChatId: 'oc_123',
      originChatType: 'p2p',
      originUserId: 'ou_bob',
    });
    const env = new Map(servers[0].env!.map((e) => [e.name, e.value]));
    expect(env.get('AGY_BOT_CALL_CHAIN')).toBe('["chief"]');
    expect(env.get('AGY_BOT_PARENT_TASK_ID')).toBe('task-p1');
    expect(env.get('AGY_BOT_ORIGIN_CHANNEL_ID')).toBe('feishu-main');
    expect(env.get('AGY_BOT_ORIGIN_CHAT_ID')).toBe('oc_123');
    expect(env.get('AGY_BOT_ORIGIN_CHAT_TYPE')).toBe('p2p');
    expect(env.get('AGY_BOT_ORIGIN_USER_ID')).toBe('ou_bob');
  });

  it('appends Multi-Bot delegation protocol section only when enabled with allowedTargets', () => {
    const home = makeTempHome();
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.createBot({ id: 'coder', name: 'Coder', description: 'Handles coding & tests' });

    const before = composeSystemPromptAppend('chief', { customHome: home });
    expect(before).not.toContain('Multi-Bot Collaboration & Delegation Protocol');
    expect(before).not.toContain('bot_delegate');

    registry.updateBot('chief', (b) => ({
      ...b,
      delegation: { ...b.delegation, enabled: true, allowedTargets: ['coder'] },
    }));

    const after = composeSystemPromptAppend('chief', { customHome: home });
    expect(after).toContain('Multi-Bot Collaboration & Delegation Protocol');
    expect(after).toContain('`coder` (Coder) — Handles coding & tests');
    expect(after).toContain('`bot_list`');
    expect(after).toContain('`bot_delegate`');
    expect(after).toContain('`bot_task_status`');
    expect(after).toContain('`bot_task_cancel`');
    expect(after).toContain('mode="sync"');
    expect(after).toContain('mode="async"');
  });
});

describe('v0.4 modular CommandRouter: /ask, /tasks hierarchy & /help', () => {
  it('marks /ask as a bypass command and parses flags accurately', () => {
    expect(isBypassCommand('/ask coder run tests')).toBe(true);
    expect(isBypassCommand('/ask coder --async --continue run tests')).toBe(true);
    expect(parseAskArgs('')).toBeNull();
    expect(parseAskArgs('coder')).toBeNull();
    expect(parseAskArgs('--async task only')).toBeNull();
    expect(parseAskArgs('coder fix login bug')).toEqual({
      targetBotId: 'coder',
      mode: 'sync',
      continueLatest: false,
      task: 'fix login bug',
    });
    expect(parseAskArgs('coder --async --continue check CI logs')).toEqual({
      targetBotId: 'coder',
      mode: 'async',
      continueLatest: true,
      task: 'check CI logs',
    });
    expect(parseAskArgs('researcher -c summarize PR')).toEqual({
      targetBotId: 'researcher',
      mode: 'sync',
      continueLatest: true,
      task: 'summarize PR',
    });
  });

  it('handles /ask usage, unavailable handler, sync success, async dispatch, and errors', async () => {
    const home = makeTempHome();
    new BotRegistry(home).createBot({ id: 'chief', name: 'Chief' });
    const sessionStore = new SessionStore(home);
    const pool = new BotRuntimePool({ customHome: home });
    const dispatcher = new BusyTurnDispatcher();

    // Without onDelegate
    const routerNoDelegate = new CommandRouter({
      customHome: home,
      runtimePool: pool,
      sessionStore,
      dispatcher,
    });
    const m1 = makeMockAdapter('chief');
    expect(
      await routerNoDelegate.handleTextCommand(m1.adapter, makeInbound('/ask'), noopEnsureSession),
    ).toBe(true);
    expect(m1.texts[0]).toContain('/ask <botId>');

    expect(
      await routerNoDelegate.handleTextCommand(
        m1.adapter,
        makeInbound('/ask coder run build'),
        noopEnsureSession,
      ),
    ).toBe(true);
    expect(m1.texts[1]).toContain('未启用多 Bot 协作委派引擎');

    // With onDelegate
    const calls: CommandDelegationRequest[] = [];
    const onDelegate = vi.fn(
      async (req: CommandDelegationRequest): Promise<CommandDelegationResult> => {
        calls.push(req);
        if (req.task === 'boom') throw new Error('Target not allowed');
        if (req.mode === 'async') {
          return {
            taskId: 'task-async-0001',
            sessionId: 'sess-async-01',
            targetBotId: req.targetBotId,
            status: 'running',
            actualModel: 'gemini-helium',
          };
        }
        return {
          taskId: 'task-sync-0002',
          sessionId: 'sess-sync-02',
          targetBotId: req.targetBotId,
          status: 'succeeded',
          actualModel: 'gemini-helium',
          fallbackReason: 'quota_low',
          durationMs: 3200,
          response: 'Build succeeded with 0 errors.',
        };
      },
    );
    const router = new CommandRouter({
      customHome: home,
      runtimePool: pool,
      sessionStore,
      dispatcher,
      onDelegate,
    });

    const m2 = makeMockAdapter('chief');
    await router.handleTextCommand(
      m2.adapter,
      makeInbound('/ask coder --continue fix types'),
      noopEnsureSession,
    );
    expect(calls[0]).toMatchObject({
      sourceBotId: 'chief',
      targetBotId: 'coder',
      task: 'fix types',
      mode: 'sync',
      continueLatest: true,
      originUserId: 'user-1',
    });
    expect(m2.cards[0].title).toContain('chief → coder');
    expect(m2.cards[0].markdown).toContain('task-sync-00');
    expect(m2.cards[0].markdown).toContain('gemini-helium');
    expect(m2.cards[0].markdown).toContain('quota_low');
    expect(m2.cards[0].markdown).toContain('Build succeeded with 0 errors.');

    await router.handleTextCommand(
      m2.adapter,
      makeInbound('/ask researcher --async gather docs'),
      noopEnsureSession,
    );
    expect(calls[1].mode).toBe('async');
    expect(m2.cards[1].title).toContain('后台运行中');
    expect(m2.cards[1].markdown).toContain('/tasks cancel task-async-0');

    await router.handleTextCommand(m2.adapter, makeInbound('/ask ops boom'), noopEnsureSession);
    expect(m2.texts[0]).toContain('Target not allowed');

    // /help includes /ask for both Feishu and Weixin
    await router.handleTextCommand(m2.adapter, makeInbound('/help'), noopEnsureSession);
    expect(m2.cards[2].markdown).toContain('/ask <botId>');

    const wx = makeMockAdapter('chief', 'weixin');
    await router.handleTextCommand(wx.adapter, makeInbound('/help'), noopEnsureSession);
    expect(wx.cards[0].markdown).toContain('/ask <botId>');
  });

  it('renders parent-child delegation hierarchy in /tasks with └─ indentation and → targetBotId', async () => {
    const home = makeTempHome();
    new BotRegistry(home).createBot({ id: 'chief', name: 'Chief' });
    const sessionStore = new SessionStore(home);
    const store = sessionStore.getStore('chief');
    const now = Date.now();

    store.createTaskRun({
      taskId: 'root-task-1000',
      botId: 'chief',
      kind: 'im_turn',
      status: 'running',
      title: 'Handle user request',
      startedAt: now - 5000,
    });
    store.createTaskRun({
      taskId: 'child-task-2000',
      botId: 'chief',
      kind: 'delegation',
      status: 'running',
      parentTaskId: 'root-task-1000',
      targetBotId: 'coder',
      title: 'Patch auth bug',
      startedAt: now - 3000,
    });
    store.createTaskRun({
      taskId: 'grand-task-3000',
      botId: 'chief',
      kind: 'delegation',
      status: 'succeeded',
      parentTaskId: 'child-task-2000',
      targetBotId: 'reviewer',
      title: 'Review diff',
      startedAt: now - 1000,
    });

    const router = new CommandRouter({
      customHome: home,
      runtimePool: new BotRuntimePool({ customHome: home }),
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
    });
    const mock = makeMockAdapter('chief');
    await router.handleTextCommand(mock.adapter, makeInbound('/tasks recent'), noopEnsureSession);

    const md = mock.cards[0].markdown;
    const lines = md.split('\n');
    expect(lines[0]).toContain('root-task-10');
    expect(lines[0]).not.toContain('└─');
    expect(lines[1]).toMatch(/^└─ .*child-task-2.*→ `coder`/);
    expect(lines[2]).toMatch(/^  └─ .*grand-task-3.*→ `reviewer`/);

    // Cycle safety check
    const cyclic = buildTaskHierarchyLines([
      {
        taskId: 'cyc-a',
        botId: 'chief',
        kind: 'delegation',
        status: 'running',
        parentTaskId: 'cyc-b',
        targetBotId: 'b',
        toolCallsCount: 0,
        startedAt: now,
        createdAt: now,
      },
      {
        taskId: 'cyc-b',
        botId: 'chief',
        kind: 'delegation',
        status: 'running',
        parentTaskId: 'cyc-a',
        targetBotId: 'a',
        toolCallsCount: 0,
        startedAt: now,
        createdAt: now,
      },
    ]);
    expect(cyclic).toHaveLength(2);
  });
});
