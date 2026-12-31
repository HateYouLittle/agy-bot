import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as lark from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlPlaneServer } from '../../src/api/control-server.js';
import { renderDashboardHtml } from '../../src/api/dashboard-html.js';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { FeishuStreamSession } from '../../src/channels/feishu/feishu-stream-card.js';
import { TtlDeduplicator } from '../../src/channels/feishu/feishu-transport.js';
import { TelegramApiClient } from '../../src/channels/telegram/telegram-api.js';
import { renderCronListMessage, TelegramCallbackRegistry } from '../../src/channels/telegram/telegram-render.js';
import { TelegramStreamHandle } from '../../src/channels/telegram/telegram-stream.js';
import { encryptWeixinAesEcb, extractWeixinFiles } from '../../src/channels/weixin/weixin-api.js';
import { WeixinChannelStateStore } from '../../src/channels/weixin/weixin-state.js';
import { initHomeStorage, saveGlobalConfig } from '../../src/config/store.js';
import { BotSqliteStore } from '../../src/memory/sqlite-store.js';
import { parseCronExpression, validateCronExpression } from '../../src/scheduler/cron-expr.js';
import { SchedulerService } from '../../src/scheduler/cron-service.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import type { DeliveryTarget, InboundMessage } from '../../src/semantic/types.js';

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

describe('Deep Audit — Concurrency, Leaks, Channels & Storage Hardening', () => {
  it('C-5: FeishuStreamSession.abort() still updates card and closes streaming_mode even when signal is already aborted', async () => {
    const ops: Array<{ op: string; content?: string; streamingMode?: unknown }> = [];
    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => ({ code: 0, data: { card_id: 'card_abort_1' } }),
            settings: async (req: { data: { settings: string } }) => {
              const parsed = JSON.parse(req.data.settings) as { config?: { streaming_mode?: unknown } };
              ops.push({ op: 'settings', streamingMode: parsed.config?.streaming_mode });
              return { code: 0 };
            },
          },
          cardElement: {
            content: async (req: { data: { content: string } }) => {
              ops.push({ op: 'content', content: req.data.content });
              return { code: 0 };
            },
            delete: async () => {
              ops.push({ op: 'delete_stop_btn' });
              return { code: 0 };
            },
          },
        },
      },
      im: {
        v1: {
          message: {
            create: async () => ({ code: 0, data: { message_id: 'msg_abort_1' } }),
            reply: async () => ({ code: 0, data: { message_id: 'msg_abort_1' } }),
          },
        },
      },
    } as unknown as lark.Client;

    const ac = new AbortController();
    const stream = await FeishuStreamSession.create({
      client: mockClient,
      minUpdateIntervalMs: 0,
      signal: ac.signal,
      target: {
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        chatKey: 'fs-1:p2p:oc_1',
      },
    });

    await stream.setContent('Partial output');
    // Simulate user clicking /stop or Stop button BEFORE stream.abort() runs
    ac.abort(new Error('Cancelled by user (/stop)'));
    await stream.abort('已由用户中止');

    expect(ops.some((o) => o.op === 'content' && o.content?.includes('⚠️ 任务已中止'))).toBe(true);
    expect(ops.some((o) => o.op === 'delete_stop_btn')).toBe(true);
    expect(ops.some((o) => o.op === 'settings' && o.streamingMode === false)).toBe(true);
  });

  it('H-5: BusyTurnDispatcher drains queued turns in FIFO order even when an executor throws', async () => {
    const errors: string[] = [];
    const dispatcher = new BusyTurnDispatcher({
      maxQueuePerChat: 5,
      onError: (err, msg) => errors.push(`${msg.messageId}:${(err as Error).message}`),
    });

    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const makeMsg = (id: string): InboundMessage => ({
      eventId: id,
      messageId: id,
      channelId: 'ch-1',
      channelType: 'feishu',
      chatId: 'oc_1',
      chatType: 'p2p',
      senderId: 'u1',
      text: id,
      mentionsBot: true,
      attachments: [],
      receivedAt: Date.now(),
      target: {
        channelId: 'ch-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        chatKey: 'ch-1:p2p:oc_1',
      },
    });

    const executed: string[] = [];
    const first = dispatcher.dispatch(makeMsg('m1'), async (msg) => {
      executed.push(msg.messageId);
      await gate;
      throw new Error('boom-1');
    });
    dispatcher.dispatch(makeMsg('m2'), async (msg) => {
      executed.push(msg.messageId);
    });
    dispatcher.dispatch(makeMsg('m3'), async (msg) => {
      executed.push(msg.messageId);
    });

    releaseFirst();
    await first.done;

    expect(executed).toEqual(['m1', 'm2', 'm3']);
    expect(errors).toEqual(['m1:boom-1']);
    expect(dispatcher.isBusy('ch-1:p2p:oc_1')).toBe(false);
    expect(dispatcher.queueDepth('ch-1:p2p:oc_1')).toBe(0);
  });

  it('H-6: SessionStore.closeBot and closeAll block post-close ghost reopens', () => {
    const home = createTempDir('agy-conc-h6-');
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'ss-bot', name: 'SS Bot' });
    const sessionStore = new SessionStore(home);
    const store = sessionStore.getStore('ss-bot');
    expect(store).toBeTruthy();

    sessionStore.closeBot('ss-bot');
    // Reopening before closeAll works cleanly for live bot
    expect(sessionStore.getStore('ss-bot')).toBeTruthy();

    sessionStore.closeAll();
    expect(() => sessionStore.getStore('ss-bot')).toThrow(/closed/i);
  });

  it('H-8 & M-6: cron-expr fixes 7-7 range, rejects unreachable dates & hex steps; tick survives sibling errors', async () => {
    const sunOnly = parseCronExpression('0 9 * * 7-7');
    expect(Array.from(sunOnly.daysOfWeek)).toEqual([0]);
    const sunStep = parseCronExpression('0 9 * * 7/2');
    expect(Array.from(sunStep.daysOfWeek)).toEqual([0]);

    expect(() => validateCronExpression('0 0 31 2 *')).toThrow();
    expect(() => parseCronExpression('*/0x2 * * * *')).toThrow();

    const home = createTempDir('agy-conc-h8-');
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'tick-bot', name: 'Tick Bot' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const sent: string[] = [];
    channelManager.register({
      botId: 'tick-bot',
      channelId: 'fs-tick',
      type: 'feishu',
      getStatus: () => ({ connected: true, state: 'connected' }),
      sendStatusCard: vi.fn(async (_t: DeliveryTarget, _title: string, body: string) => {
        sent.push(body);
        return 'm1';
      }),
    } as unknown as ChannelAdapter);

    const nowMs = Date.UTC(2026, 5, 1, 9, 0, 0);
    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      now: () => nowMs,
      runPrompt: async ({ prompt }) => {
        if (prompt.includes('FAIL')) throw new Error('simulated prompt failure');
        return 'OK_SIBLING';
      },
    });
    try {
      const j1 = scheduler.createJob('tick-bot', {
        name: 'Failing Job',
        schedule: '0 9 * * *',
        jobType: 'prompt',
        prompt: 'FAIL_ME',
        channelId: 'fs-tick',
        chatType: 'p2p',
        chatId: 'oc_1',
      });
      const j2 = scheduler.createJob('tick-bot', {
        name: 'Healthy Job',
        schedule: '0 9 * * *',
        jobType: 'prompt',
        prompt: 'HEALTHY',
        channelId: 'fs-tick',
        chatType: 'p2p',
        chatId: 'oc_1',
      });
      const store = sessionStore.getStore('tick-bot');
      store.updateCronJob(j1.id, { nextRunAt: nowMs - 1000 });
      store.updateCronJob(j2.id, { nextRunAt: nowMs - 1000 });

      const tickRes = await scheduler.tick();
      expect(tickRes.jobsTriggered).toBe(2);
      expect(sent.some((s) => s.includes('OK_SIBLING'))).toBe(true);
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });

  it('H-10 & M-11: Weixin extractWeixinFiles enforces streaming maxBytes and state store isolates per-chat typingTicket + blocks __proto__', async () => {
    const key = Buffer.alloc(16, 0x22);
    const bigPlain = Buffer.alloc(2048, 0x61);
    const cipher = encryptWeixinAesEcb(bigPlain, key);

    let readerCancelled = false;
    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(), // no Content-Length (chunked simulation)
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(cipher.subarray(0, 512));
            controller.enqueue(cipher.subarray(512, 1024));
            controller.enqueue(cipher.subarray(1024));
            controller.close();
          },
          cancel() {
            readerCancelled = true;
          },
        }),
      }) as unknown as Response) as typeof fetch;

    const files = extractWeixinFiles(
      {
        item_list: [
          {
            file_item: {
              file_name: 'huge.bin',
              aeskey: key.toString('hex'),
              media: { encrypt_query_param: 'enc_1' },
            },
          },
        ],
      },
      { fetchImpl: fakeFetch },
    );

    await expect(files[0].load({ maxBytes: 256 })).rejects.toThrow(/大小限制|too-large/i);
    expect(readerCancelled).toBe(true);

    // State store: per-chat typingTicket isolation & prototype key guard
    const dir = createTempDir('agy-wx-state-');
    const stateStore = new WeixinChannelStateStore(join(dir, 'state.json'));
    stateStore.setTypingTicket('tk_user_a', 'user_a');
    stateStore.setTypingTicket('tk_user_b', 'user_b');
    expect(stateStore.getTypingTicket('user_a')).toBe('tk_user_a');
    expect(stateStore.getTypingTicket('user_b')).toBe('tk_user_b');

    stateStore.markTypingFailure('user_a');
    expect(stateStore.isTypingOnCooldown('user_a')).toBe(true);
    expect(stateStore.isTypingOnCooldown('user_b')).toBe(false);

    await stateStore.recordContextToken('__proto__', 'evil', 1, Date.now());
    expect(stateStore.getContextToken('__proto__')).toBeUndefined();
    expect(({} as Record<string, unknown>).evil).toBeUndefined();
  });

  it('H-10 & M-10: Telegram stream cleans timers on open failure, downloadFile rejects traversal & over-limit, Cron buttons match CommandRouter', async () => {
    const api = new TelegramApiClient({
      botToken: '123:SECRET_TOKEN_XYZ',
      fetchImpl: (async () =>
        new Response(Buffer.alloc(4096, 0x42), {
          status: 200,
          headers: { 'content-length': '4096' },
        })) as typeof fetch,
    });

    await expect(api.downloadFile('../etc/passwd')).rejects.toThrow();
    await expect(api.downloadFile('photos/a.jpg', undefined, 512)).rejects.toThrow(/413|limit|large|上限/i);

    // Cron list buttons use cron_pause / cron_resume (matching CommandRouter)
    const cbRegistry = new TelegramCallbackRegistry();
    const rendered = renderCronListMessage(
      cbRegistry,
      [
        {
          id: 'job_1',
          name: 'Morning Check',
          schedule: '0 8 * * *',
          timezone: 'Asia/Shanghai',
          jobType: 'prompt',
          prompt: 'hi',
          model: null,
          silentToken: null,
          preflightCmd: null,
          channelId: 'tg-1',
          chatType: 'p2p',
          chatId: '123',
          threadId: null,
          enabled: true,
          nextRunAt: Date.now() + 60_000,
          lastRunAt: null,
          lastStatus: null,
          lastError: null,
          lastSummary: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      'Test Bot',
    );
    const actions = rendered.replyMarkup.inline_keyboard
      .flat()
      .map((btn) => cbRegistry.resolve(btn.callback_data)?.value.action);
    expect(actions).toContain('cron_pause');
    expect(actions).not.toContain('cron_toggle');
    expect(actions).not.toContain('cron_delete');

    // TelegramStreamHandle cleans up typingTimer when open() fails
    let chatActionCalls = 0;
    const failingApi = {
      sendChatAction: vi.fn(async () => {
        chatActionCalls += 1;
        return true;
      }),
      sendMessage: vi.fn(async () => {
        throw new Error('placeholder failed');
      }),
    } as unknown as TelegramApiClient;

    const stream = new TelegramStreamHandle({
      api: failingApi,
      target: {
        channelId: 'tg-1',
        channelType: 'telegram',
        chatId: '123',
        chatType: 'p2p',
        chatKey: 'tg-1:p2p:123',
      },
      initialText: '⏳ 思考中…',
      editIntervalMs: 100,
      maxChars: 3800,
      showProgress: true,
    });
    await expect(stream.open()).rejects.toThrow('placeholder failed');
    expect((stream as unknown as { typingTimer: unknown }).typingTimer).toBeNull();
    expect(chatActionCalls).toBe(1);
  });

  it('M-5, M-12 & M-14: TtlDeduplicator LRU order, ControlPlane webhook .env safety & dashboard HTML, SQLite LIKE escaping & multi-word search', async () => {
    // TtlDeduplicator refreshes insertion order on re-insert after expiry
    const dedup = new TtlDeduplicator(10, 2);
    expect(dedup.isDuplicate('k1')).toBe(false);
    expect(dedup.isDuplicate('k2')).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    // Re-insert k1 after expiry, then insert k3 -> k2 should be evicted, k1 must remain duplicate!
    expect(dedup.isDuplicate('k1')).toBe(false);
    expect(dedup.isDuplicate('k3')).toBe(false);
    expect(dedup.isDuplicate('k1')).toBe(true);

    // Dashboard HTML has valid cfg-mode options and g.name
    const html = renderDashboardHtml();
    expect(html).toContain('value="accept-edits"');
    expect(html).not.toContain('value="code"');
    expect(html).toContain('g.name');

    // ControlPlaneServer does not pollute .env when POST /hooks fails schema validation, and rejects bad rollback ref
    const home = createTempDir('agy-conc-m12-');
    const cfg = initHomeStorage(home);
    saveGlobalConfig({ ...cfg, controlPlane: { ...cfg.controlPlane, port: 0 } }, home);
    new BotRegistry(home).createBot({ id: 'api-bot', name: 'API Bot' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const server = new ControlPlaneServer({ customHome: home, sessionStore, channelManager });
    await server.start();
    try {
      const headers = {
        authorization: `Bearer ${cfg.controlPlane.token}`,
        'content-type': 'application/json',
      };
      const badHook = await fetch(`${server.baseUrl}/api/v1/bots/api-bot/hooks`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: 'INVALID ID!!', secret: 'leaked_if_written_early' }),
      });
      expect(badHook.status).toBe(400);
      const envPath = join(home, '.env');
      const envContent = (() => {
        try {
          return readFileSync(envPath, 'utf8');
        } catch {
          return '';
        }
      })();
      expect(envContent).not.toContain('leaked_if_written_early');

      const badRollback = await fetch(`${server.baseUrl}/api/v1/bots/api-bot/rollback`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ref: '--all' }),
      });
      expect(badRollback.status).toBe(400);

      const badBody = await fetch(`${server.baseUrl}/api/v1/bots/api-bot/rollback`, {
        method: 'POST',
        headers,
        body: JSON.stringify(['not', 'an', 'object']),
      });
      expect(badBody.status).toBe(400);
    } finally {
      await server.stop();
      sessionStore.closeAll();
    }

    // SQLite LIKE escaping (%) & (_) + multi-word search
    const dbDir = createTempDir('agy-conc-m14-');
    const db = new BotSqliteStore(join(dbDir, 'state.db'));
    try {
      db.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'percent_note',
        content: 'Discount is 100% off for kubernetes payments',
        salience: 0.9,
      });
      db.upsertMemoryNote({
        scope: 'memory',
        category: 'project',
        key: 'plain_note',
        content: 'Discount is 1000 off for plain billing',
        salience: 0.9,
      });

      const pctHits = db.searchMemoryNotes('100%');
      expect(pctHits.map((n) => n.key)).toEqual(['percent_note']);

      const multiWord = db.searchMemoryNotes('kubernetes payments');
      expect(multiWord.map((n) => n.key)).toEqual(['percent_note']);

      expect(db.searchMemoryNotes('   ')).toEqual([]);
    } finally {
      db.close();
    }
  });
});
