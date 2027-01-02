import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { assertValidBotId, getBotPaths } from '../../src/config/paths.js';
import { initHomeStorage, saveGlobalConfig } from '../../src/config/store.js';
import { WebhookHttpError, WebhookService } from '../../src/hooks/webhook-service.js';
import { TaskLedgerStore } from '../../src/memory/task-ledger-store.js';
import { AcpClient } from '../../src/runtime/acp-client.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { runEphemeralAcpPrompt } from '../../src/runtime/ephemeral-acp-runner.js';
import { runHeadlessStructured } from '../../src/runtime/headless-runner.js';
import type { ModelRouter } from '../../src/runtime/model-router.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import type { DeliveryTarget, OutboundArtifact } from '../../src/semantic/types.js';
import { EventEmitter } from 'node:events';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Minimal valid 1x1 PNG header bytes (magic bytes 89 50 4E 47 0D 0A 1A 0A)
const VALID_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('P0-1: botId path traversal guards', () => {
  it('rejects traversal and malformed botIds in assertValidBotId and getBotPaths', () => {
    const home = makeTempDir('agy-paths-');
    const badIds = [
      '',
      '.',
      '..',
      '../escape',
      '../../tmp/pwn',
      'bot/sub',
      'bot\\sub',
      'bot\0null',
      'bot..name',
      'UPPER',
      '-leading-dash',
      'has space',
      'a'.repeat(65),
    ];

    for (const bad of badIds) {
      expect(() => assertValidBotId(bad), `expected assertValidBotId(${JSON.stringify(bad)}) to throw`).toThrow();
      expect(() => getBotPaths(bad, home), `expected getBotPaths(${JSON.stringify(bad)}) to throw`).toThrow();
    }

    expect(assertValidBotId('alpha')).toBe('alpha');
    expect(assertValidBotId('worker-1_a')).toBe('worker-1_a');
    const valid = getBotPaths('worker-1_a', home);
    expect(valid.rootDir).toBe(join(home, 'bots', 'worker-1_a'));
  });

  it('SessionStore.getStore throws before creating directories or sqlite files outside botsDir', () => {
    const home = makeTempDir('agy-sess-guard-');
    const escapedTarget = join(home, 'pwn');
    const sessionStore = new SessionStore(home);

    try {
      expect(() => sessionStore.getStore('../pwn')).toThrow(/Invalid botId/);
      expect(() => sessionStore.getStore('../../tmp/escape')).toThrow(/Invalid botId/);
      expect(() => sessionStore.getStore('bad/id')).toThrow(/Invalid botId/);
      expect(existsSync(escapedTarget)).toBe(false);
      expect(existsSync(join(escapedTarget, 'state.db'))).toBe(false);
    } finally {
      sessionStore.closeAll();
    }
  });
});

describe('P2-2: TaskLedger terminal state guard and leading bot_id indexes', () => {
  it('never overwrites terminal statuses in finishTask', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const ledger = new TaskLedgerStore(db, 'bot-a');

      for (const terminal of ['interrupted', 'cancelled', 'succeeded'] as const) {
        const task = ledger.createTask({ kind: 'im_turn', status: 'running', title: `t-${terminal}` });
        const finished = ledger.finishTask(task.taskId, {
          status: terminal,
          summary: `done-${terminal}`,
          finishedAt: 2000,
        });
        expect(finished?.status).toBe(terminal);

        const overwritten = ledger.finishTask(task.taskId, {
          status: 'failed',
          errorMessage: 'late shutdown error',
          finishedAt: 3000,
        });
        expect(overwritten?.status).toBe(terminal);
        expect(overwritten?.errorMessage ?? null).toBeNull();
        expect(overwritten?.summary).toBe(`done-${terminal}`);
        expect(overwritten?.finishedAt).toBe(2000);
      }

      const queued = ledger.createTask({ kind: 'delegation', status: 'queued' });
      expect(ledger.finishTask(queued.taskId, { status: 'succeeded' })?.status).toBe('succeeded');
    } finally {
      db.close();
    }
  });

  it('creates composite indexes with bot_id leading', () => {
    const db = new DatabaseSync(':memory:');
    try {
      new TaskLedgerStore(db, 'bot-a');
      const statusIdx = db.prepare("PRAGMA index_info('idx_task_runs_status_started')").all() as Array<{ name: string }>;
      const kindIdx = db.prepare("PRAGMA index_info('idx_task_runs_kind_started')").all() as Array<{ name: string }>;
      expect(statusIdx.map((c) => c.name)).toEqual(['bot_id', 'status', 'started_at']);
      expect(kindIdx.map((c) => c.name)).toEqual(['bot_id', 'kind', 'started_at']);
    } finally {
      db.close();
    }
  });
});

describe('P2-2: AcpClient startup cleanup & stale exit guard', () => {
  it('kills the spawned child and clears proc when initialize() fails', async () => {
    const dir = makeTempDir('agy-acp-init-fail-');
    const pidFile = join(dir, 'child.pid');
    const binPath = join(dir, 'agy');
    writeFileSync(
      binPath,
      `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString('utf8');
  let i = buf.indexOf('\\n');
  while (i !== -1) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'init boom' } }) + '\\n');
    }
    i = buf.indexOf('\\n');
  }
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    chmodSync(binPath, 0o755);

    const client = new AcpClient({ agyBinary: binPath, cwd: dir });
    await expect(client.start()).rejects.toThrow(/init boom/);
    expect(client.isRunning).toBe(false);

    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(await waitForPidExit(pid)).toBe(true);
  });

  it('ignores exit events from a stale previous child after restart', async () => {
    const dir = makeTempDir('agy-acp-stale-exit-');
    const pidsFile = join(dir, 'pids.log');
    const binPath = join(dir, 'agy');
    writeFileSync(
      binPath,
      `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(pidsFile)}, process.pid + '\\n');
process.on('SIGTERM', () => {
  // Delay actual exit slightly to simulate stale child exiting after restart
  setTimeout(() => process.exit(0), 250);
});
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString('utf8');
  let i = buf.indexOf('\\n');
  while (i !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-' + process.pid } }) + '\\n');
      }
    }
    i = buf.indexOf('\\n');
  }
});
`,
      'utf8',
    );
    chmodSync(binPath, 0o755);

    const client = new AcpClient({ agyBinary: binPath, cwd: dir });
    await client.start();
    const exits: unknown[] = [];
    client.on('exit', (e) => exits.push(e));

    // Manually clear proc reference before calling stop to mimic a stale proc still exiting
    const oldProc = (client as unknown as { proc: { kill: (sig: string) => void; pid: number } }).proc;
    (client as unknown as { proc: null; initialized: boolean }).proc = null;
    (client as unknown as { initialized: boolean }).initialized = false;

    await client.start();
    const newSess = await client.newSession({ cwd: dir, mcpServers: [] });
    expect(client.isRunning).toBe(true);

    // Trigger stale child exit while new child is live
    oldProc.kill('SIGTERM');
    await waitForPidExit(oldProc.pid);

    expect(client.isRunning).toBe(true);
    expect(exits).toHaveLength(0);
    const secondSess = await client.newSession({ cwd: dir, mcpServers: [] });
    expect(secondSess.sessionId).toBe(newSess.sessionId);

    await client.stop();
  });
});

describe('P1-10 + P2-3: BotRuntimePool dynamic controlUrl, reaper & stop races', () => {
  function createFakeAcpClient(overrides?: {
    startImpl?: () => Promise<void>;
    stopImpl?: () => Promise<void>;
  }): {
    client: AcpClient;
    emitter: EventEmitter;
    started: () => number;
    stopped: () => number;
    setRunning: (val: boolean) => void;
  } {
    let running = true;
    let startedCount = 0;
    let stoppedCount = 0;
    class FakeAcpClient extends EventEmitter {
      get isRunning() {
        return running;
      }
      async start() {
        startedCount += 1;
        await overrides?.startImpl?.();
      }
      async stop() {
        stoppedCount += 1;
        running = false;
        await overrides?.stopImpl?.();
      }
    }
    const emitter = new FakeAcpClient();
    return {
      client: emitter as unknown as AcpClient,
      emitter,
      started: () => startedCount,
      stopped: () => stoppedCount,
      setRunning: (v: boolean) => {
        running = v;
      },
    };
  }

  it('evaluates controlUrl dynamically in buildMcpServers()', () => {
    const home = makeTempDir('agy-pool-url-');
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'dyn', name: 'Dynamic' });

    let boundUrl: string | undefined;
    const pool = new BotRuntimePool({
      customHome: home,
      controlUrl: () => boundUrl,
      controlToken: 'tok-123',
    });

    const before = pool.buildMcpServers('dyn');
    const hermesBefore = before.find((s) => s.name === 'hermes-memory');
    expect(hermesBefore?.env.find((e) => e.name === 'AGY_BOT_CONTROL_URL')).toBeUndefined();

    boundUrl = 'http://127.0.0.1:45678';
    const after = pool.buildMcpServers('dyn');
    const hermesAfter = after.find((s) => s.name === 'hermes-memory');
    expect(hermesAfter?.env.find((e) => e.name === 'AGY_BOT_CONTROL_URL')?.value).toBe(
      'http://127.0.0.1:45678',
    );
  });

  it('reapIdleClients does not evict a newly restarted client', async () => {
    let now = 1_000;
    let releaseFirstStop!: () => void;
    const firstStopGate = new Promise<void>((resolve) => {
      releaseFirstStop = resolve;
    });

    const botA1 = createFakeAcpClient({ stopImpl: () => firstStopGate });
    const botB1 = createFakeAcpClient();
    const botB2 = createFakeAcpClient();
    let botBCreates = 0;

    const pool = new BotRuntimePool({
      now: () => now,
      clientFactory: async (botId) => {
        if (botId === 'bot-a') return { client: botA1.client, idleTimeoutMs: 500 };
        botBCreates += 1;
        return { client: botBCreates === 1 ? botB1.client : botB2.client, idleTimeoutMs: 500 };
      },
    });

    await pool.getClient('bot-a');
    await pool.getClient('bot-b');

    // Advance past idle threshold so both are initially stale
    now = 2_000;
    const reapPromise = pool.reapIdleClients();

    // Yield until reap is awaiting bot-a stop
    await new Promise((r) => setTimeout(r, 10));
    expect(botA1.stopped()).toBe(1);

    // Meanwhile bot-b restarts with a fresh live client and recent activity
    now = 2_100;
    botB1.setRunning(false);
    const restartedB = await pool.getClient('bot-b');
    expect(restartedB).toBe(botB2.client);

    releaseFirstStop();
    const reaped = await reapPromise;
    expect(reaped).toEqual(['bot-a']);
    expect(pool.getRunningClient('bot-b')).toBe(botB2.client);
    expect(botB2.stopped()).toBe(0);
  });

  it('stopBot awaits and stops an in-flight cold start without leaking into clients', async () => {
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const slow = createFakeAcpClient({ startImpl: () => startGate });
    const fresh = createFakeAcpClient();
    let calls = 0;

    const pool = new BotRuntimePool({
      clientFactory: async () => {
        calls += 1;
        return { client: calls === 1 ? slow.client : fresh.client, idleTimeoutMs: 60_000 };
      },
    });

    const coldStart = pool.getClient('cold-bot');
    await new Promise((r) => setTimeout(r, 10));

    const stopPromise = pool.stopBot('cold-bot');
    // A new getClient after stopBot begins should start a fresh client instead of joining the aborted one
    const freshPromise = pool.getClient('cold-bot');

    releaseStart();
    await expect(coldStart).rejects.toThrow(/aborted by stop/);
    await stopPromise;
    const gotFresh = await freshPromise;

    expect(slow.stopped()).toBe(1);
    expect(gotFresh).toBe(fresh.client);
    expect(pool.getRunningClient('cold-bot')).toBe(fresh.client);

    await pool.stopAll();
    expect(fresh.stopped()).toBe(1);
  });

  it('stopAll awaits and stops all in-flight cold starts', async () => {
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const slow = createFakeAcpClient({ startImpl: () => startGate });

    const pool = new BotRuntimePool({
      clientFactory: async () => ({ client: slow.client, idleTimeoutMs: 60_000 }),
    });

    const coldStart = pool.getClient('slow-bot');
    await new Promise((r) => setTimeout(r, 10));

    const stopAllPromise = pool.stopAll();
    releaseStart();

    await expect(coldStart).rejects.toThrow(/aborted by stop/);
    await stopAllPromise;
    expect(slow.stopped()).toBe(1);
    expect(pool.getRunningClient('slow-bot')).toBeUndefined();
  });
});

describe('P1-8: EphemeralAcpRunner timeout/abort & tool_call_update guards', () => {
  function makeStubPool(client: AcpClient): BotRuntimePool {
    return {
      acquireTurn: () => () => {},
      getClient: async () => client,
      buildMcpServers: () => [],
      touch: () => {},
    } as unknown as BotRuntimePool;
  }

  function makeBot() {
    return {
      id: 'runner-bot',
      name: 'Runner Bot',
      runtime: {
        defaultModel: 'model-a',
        defaultMode: 'default',
        approvalPolicy: 'strict',
        entrypointModels: {},
      },
    } as unknown as Parameters<ModelRouter['resolveInitialModel']>[0];
  }

  it('does not retry fallback models after overall timeoutMs expires', async () => {
    const emitter = new EventEmitter();
    let newSessionCalls = 0;
    const client = Object.assign(emitter, {
      newSession: async () => {
        newSessionCalls += 1;
        return { sessionId: `s-${newSessionCalls}`, configOptions: [] };
      },
      setConfigOption: async () => ({ configOptions: [] }),
      prompt: async () => await new Promise(() => {}),
      cancel: async () => {},
      registerSessionHandlers: () => () => {},
    }) as unknown as AcpClient;

    const selectNextFallback = vi.fn(() => ({
      nextModel: 'model-b',
      reason: 'timeout fallback',
    }));
    const modelRouter = {
      resolveInitialModel: async () => ({
        model: 'model-a',
        requestedModel: 'model-a',
        fallbackUsed: false,
        candidates: ['model-a', 'model-b'],
      }),
      selectNextFallback,
    } as unknown as ModelRouter;

    await expect(
      runEphemeralAcpPrompt({
        botId: 'runner-bot',
        prompt: 'hang',
        pool: makeStubPool(client),
        modelRouter,
        timeoutMs: 60,
        loadBot: () => makeBot(),
        getCwd: () => '/tmp',
        composeSystemPrompt: () => 'sys',
      }),
    ).rejects.toThrow(/timed out/);

    expect(newSessionCalls).toBe(1);
    expect(selectNextFallback).not.toHaveBeenCalled();
  });

  it('races newSession against AbortSignal and never invokes client.prompt when aborted', async () => {
    const emitter = new EventEmitter();
    const promptSpy = vi.fn(async () => ({ stopReason: 'end_turn' }));
    let resolveNewSession!: (v: { sessionId: string; configOptions: [] }) => void;
    const client = Object.assign(emitter, {
      newSession: () =>
        new Promise<{ sessionId: string; configOptions: [] }>((resolve) => {
          resolveNewSession = resolve;
        }),
      setConfigOption: async () => ({ configOptions: [] }),
      prompt: promptSpy,
      cancel: async () => {},
      registerSessionHandlers: () => () => {},
    }) as unknown as AcpClient;

    const ac = new AbortController();
    const runPromise = runEphemeralAcpPrompt({
      botId: 'runner-bot',
      prompt: 'hi',
      pool: makeStubPool(client),
      signal: ac.signal,
      timeoutMs: 5_000,
      loadBot: () => makeBot(),
      getCwd: () => '/tmp',
      composeSystemPrompt: () => 'sys',
    });

    await new Promise((r) => setTimeout(r, 10));
    ac.abort(new Error('cancelled during newSession'));
    resolveNewSession({ sessionId: 'late-sess', configOptions: [] });

    await expect(runPromise).rejects.toThrow(/cancelled during newSession/);
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it('treats tool_call_update as side effect and skips fallback retry', async () => {
    const emitter = new EventEmitter();
    let newSessionCalls = 0;
    const client = Object.assign(emitter, {
      newSession: async () => {
        newSessionCalls += 1;
        return { sessionId: 'sess-update', configOptions: [] };
      },
      setConfigOption: async () => ({ configOptions: [] }),
      prompt: async (sessionId: string) => {
        emitter.emit('session_update', {
          type: 'tool_call_update',
          sessionId,
          toolCallId: 'tc-1',
          status: 'completed',
        });
        throw new Error('rate limit after tool_call_update');
      },
      cancel: async () => {},
      registerSessionHandlers: () => () => {},
    }) as unknown as AcpClient;

    const selectNextFallback = vi.fn(() => ({
      nextModel: 'model-b',
      reason: 'retryable',
    }));
    const modelRouter = {
      resolveInitialModel: async () => ({
        model: 'model-a',
        requestedModel: 'model-a',
        fallbackUsed: false,
        candidates: ['model-a', 'model-b'],
      }),
      selectNextFallback,
    } as unknown as ModelRouter;

    await expect(
      runEphemeralAcpPrompt({
        botId: 'runner-bot',
        prompt: 'do tool',
        pool: makeStubPool(client),
        modelRouter,
        timeoutMs: 5_000,
        loadBot: () => makeBot(),
        getCwd: () => '/tmp',
        composeSystemPrompt: () => 'sys',
      }),
    ).rejects.toThrow(/rate limit after tool_call_update/);

    expect(newSessionCalls).toBe(1);
    expect(selectNextFallback).not.toHaveBeenCalled();
  });
});

describe('P2-6c: HeadlessRunner AbortSignal support', () => {
  it('rejects immediately without spawning when signal is already aborted', async () => {
    const home = makeTempDir('agy-headless-preabort-');
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'hbot', name: 'Headless' });

    const ac = new AbortController();
    ac.abort();
    await expect(
      runHeadlessStructured({ botId: 'hbot', prompt: 'hi', customHome: home, signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('kills the spawned headless child and rejects with AbortError on abort', async () => {
    const home = makeTempDir('agy-headless-abort-');
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'hbot', name: 'Headless' });

    const pidFile = join(home, 'headless.pid');
    const stubBin = join(home, 'fake-agy');
    writeFileSync(
      stubBin,
      `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    chmodSync(stubBin, 0o755);
    saveGlobalConfig({ agyBinary: stubBin }, home);

    const ac = new AbortController();
    const runPromise = runHeadlessStructured({
      botId: 'hbot',
      prompt: 'sleep forever',
      customHome: home,
      timeoutMs: 30_000,
      signal: ac.signal,
    });

    const deadline = Date.now() + 3000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());

    ac.abort();
    await expect(runPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(await waitForPidExit(pid)).toBe(true);
  });
});

describe('P1-7 + P2-6c: WebhookService artifact delivery, secret redaction & headless cancel', () => {
  function setupWebhookHarness(executionMode: 'acp' | 'headless' = 'acp', secret = 'hook-secret') {
    const home = makeTempDir('agy-wh-fix-');
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'wbot', name: 'Webhook Bot' });
    registry.updateBot('wbot', (current) => ({
      ...current,
      webhooks: [
        {
          id: 'wh1',
          name: 'Hook 1',
          enabled: true,
          authMode: 'bearer',
          secret,
          action: 'prompt',
          executionMode,
          promptTemplate: '{{payload}}',
          targetChannelId: 'ch-feishu',
          targetChatId: 'oc_123',
          targetChatType: 'group',
          silentToken: '[NO_ALERT]',
          maxPayloadChars: 4000,
        },
      ],
    }));

    const sentCards: Array<{ target: DeliveryTarget; title: string; body: string }> = [];
    const sentArtifacts: Array<{ target: DeliveryTarget; artifact: OutboundArtifact }> = [];
    const logs: string[] = [];

    const adapter = {
      channelId: 'ch-feishu',
      botId: 'wbot',
      type: 'feishu',
      getStatus: () => ({ connected: true }),
      sendStatusCard: async (target: DeliveryTarget, title: string, body: string) => {
        sentCards.push({ target, title, body });
        return 'om_card_1';
      },
      sendArtifact: async (target: DeliveryTarget, artifact: OutboundArtifact) => {
        sentArtifacts.push({ target, artifact });
      },
    } as unknown as ChannelAdapter;

    const channelManager = new ChannelManager();
    channelManager.register(adapter);
    const sessionStore = new SessionStore(home);

    return { home, registry, channelManager, sessionStore, sentCards, sentArtifacts, logs };
  }

  it('redacts missing env var names on resolveSecretValue failure', async () => {
    const envName = 'SUPER_SECRET_WEBHOOK_ENV_XYZ_999';
    delete process.env[envName];
    const h = setupWebhookHarness('acp', `env:${envName}`);
    try {
      const svc = new WebhookService({
        customHome: h.home,
        sessionStore: h.sessionStore,
        channelManager: h.channelManager,
        onLog: (m) => h.logs.push(m),
      });

      let caught: unknown;
      try {
        await svc.trigger('wbot', 'wh1', Buffer.from('{}'), {});
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(WebhookHttpError);
      const httpErr = caught as WebhookHttpError;
      expect(httpErr.statusCode).toBe(500);
      expect(httpErr.message).toBe('Webhook secret configuration error');
      expect(httpErr.message).not.toContain(envName);
      expect(h.logs.some((l) => l.includes(envName))).toBe(true);
    } finally {
      h.sessionStore.closeAll();
    }
  });

  it('delivers queued outbound artifacts with magic-byte MIME sniffing, including when text is suppressed via [NO_ALERT]', async () => {
    const h = setupWebhookHarness('acp');
    const pngPath = join(h.home, 'real-image.bin');
    const fakePngPath = join(h.home, 'not-a-png.png');
    writeFileSync(pngPath, VALID_PNG_BYTES);
    writeFileSync(fakePngPath, Buffer.from('plain text masquerading as png'));

    try {
      const svc = new WebhookService({
        customHome: h.home,
        sessionStore: h.sessionStore,
        channelManager: h.channelManager,
        runEphemeralAcp: async (opts) => {
          const store = h.sessionStore.getStore('wbot');
          store.enqueueOutboundArtifact(opts.activeTurnChatKey!, pngPath, 'Chart image');
          store.enqueueOutboundArtifact(opts.activeTurnChatKey!, fakePngPath, 'Actually text');
          return {
            text: '[NO_ALERT]',
            toolCallsCount: 1,
            durationMs: 12,
            fallbackUsed: false,
            sessionId: 'sess-1',
            conversationId: 'sess-1',
          };
        },
        onLog: (m) => h.logs.push(m),
      });

      const res = await svc.trigger('wbot', 'wh1', Buffer.from('ping'), {
        authorization: 'Bearer hook-secret',
      });

      expect(res.ok).toBe(true);
      expect(res.status).toBe('suppressed');
      expect(res.delivered).toBe(true);
      expect(res.channelId).toBe('ch-feishu');
      expect(h.sentCards).toHaveLength(0);
      expect(h.sentArtifacts).toHaveLength(2);
      expect(h.sentArtifacts[0].artifact.kind).toBe('image');
      expect(h.sentArtifacts[0].artifact.fileName).toBe('real-image.bin');
      expect(h.sentArtifacts[0].artifact.caption).toBe('Chart image');
      expect(h.sentArtifacts[1].artifact.kind).toBe('file');
      expect(h.sentArtifacts[1].artifact.fileName).toBe('not-a-png.png');
      expect(h.sentArtifacts[1].artifact.caption).toBe('Actually text');
    } finally {
      h.sessionStore.closeAll();
    }
  });

  it('does not deliver queued artifacts when an ACP webhook is cancelled', async () => {
    const h = setupWebhookHarness('acp');
    const pngPath = join(h.home, 'cancel-image.png');
    writeFileSync(pngPath, VALID_PNG_BYTES);
    let releaseRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    try {
      const svc = new WebhookService({
        customHome: h.home,
        sessionStore: h.sessionStore,
        channelManager: h.channelManager,
        runEphemeralAcp: async (opts) => {
          h.sessionStore.getStore('wbot').enqueueOutboundArtifact(opts.activeTurnChatKey!, pngPath, 'Should not send');
          await gate;
          return {
            text: 'late result',
            toolCallsCount: 1,
            durationMs: 12,
            fallbackUsed: false,
            sessionId: 'sess-cancel',
            conversationId: 'sess-cancel',
          };
        },
        onLog: (m) => h.logs.push(m),
      });

      const triggerPromise = svc.trigger('wbot', 'wh1', Buffer.from('ping'), {
        authorization: 'Bearer hook-secret',
      });
      await new Promise((r) => setTimeout(r, 15));

      const active = h.sessionStore.getStore('wbot').listTaskRuns({ activeOnly: true, kind: 'webhook' });
      expect(active).toHaveLength(1);
      expect(svc.cancelTask('wbot', active[0].taskId)).toBe(true);
      releaseRun();

      const res = await triggerPromise;
      expect(res.delivered).toBe(false);
      expect(h.sentCards).toHaveLength(0);
      expect(h.sentArtifacts).toHaveLength(0);
      expect(h.sessionStore.getStore('wbot').getTaskRun(active[0].taskId)?.status).toBe('cancelled');
    } finally {
      h.sessionStore.closeAll();
    }
  });

  it('cancels headless webhook runs by propagating AbortSignal to runHeadlessStructured', async () => {
    const h = setupWebhookHarness('headless');
    const pidFile = join(h.home, 'wh-headless.pid');
    const stubBin = join(h.home, 'fake-wh-agy');
    writeFileSync(
      stubBin,
      `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    chmodSync(stubBin, 0o755);
    saveGlobalConfig({ agyBinary: stubBin }, h.home);

    try {
      const svc = new WebhookService({
        customHome: h.home,
        sessionStore: h.sessionStore,
        channelManager: h.channelManager,
        onLog: (m) => h.logs.push(m),
      });

      const triggerPromise = svc.trigger('wbot', 'wh1', Buffer.from('slow'), {
        authorization: 'Bearer hook-secret',
      });

      const deadline = Date.now() + 3000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, 'utf8').trim());

      const active = h.sessionStore.getStore('wbot').listTaskRuns({ activeOnly: true, kind: 'webhook' });
      expect(active).toHaveLength(1);
      expect(svc.cancelTask('wbot', active[0].taskId)).toBe(true);

      const res = await triggerPromise;
      expect(res.ok).toBe(false);
      expect(res.delivered).toBe(false);
      expect(h.sessionStore.getStore('wbot').getTaskRun(active[0].taskId)?.status).toBe('cancelled');
      expect(await waitForPidExit(pid)).toBe(true);
    } finally {
      h.sessionStore.closeAll();
    }
  });
});
